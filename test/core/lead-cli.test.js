import './isolation-test-root.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const root = path.resolve('.scratch/lead/cli');
fs.mkdirSync(root, { recursive: true });

function cli(t, args, { scenario = 'happy', env = {}, isolation = 'worktree' } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ execution: { isolation, maxParallel: 1, sandbox: { mode: 'host' } } }));
  const hive = path.join(dir, 'hive'), workspace = path.join(dir, 'ws');
  const result = spawnSync(process.execPath, ['bin/scranton.js', ...args, '--trusted-host', '--config', config, '--hive', hive, '--workspace', workspace, '--on-breaker', 'abort', '--ascii'], {
    env: { ...process.env, SCRANTON_DATA: '', SCRANTON_LEAD: '', SCRANTON_ISOLATION_ROOT: path.join(dir, 'iso'), SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: scenario, SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_DETERMINISTIC: '1', ...env },
    encoding: 'utf8', timeout: 120000
  });
  assert.equal(result.error, undefined, result.stderr);
  const file = path.join(hive, 'events.jsonl');
  const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { result, events, workspace };
}

test('run --lead: the scripted lead steers a child-process run to success in worktree mode', (t) => {
  const run = cli(t, ['run', 'Build a tiny todo CLI', '--lead', '--conversation']);
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.equal(run.events[0].execution.lead, true);
  assert.equal(run.events.at(-1).status, 'success');
  assert.equal(run.events.at(-1).summary, 'All 3 milestones passed');
  const leads = run.events.filter((e) => e.type === 'instance_started' && e.instanceId === 'michael');
  assert.deepEqual(leads.map((e) => e.invocationKey), ['run/cycle-0/michael/lead/attempt-1']);
  assert.deepEqual([run.events.at(-2).type, run.events.at(-2).kind], ['run_reply', 'report']);
  assert.equal(run.events.filter((e) => e.type === 'milestone_integrated').length, 3);
  assert.ok(fs.existsSync(path.join(run.workspace, 'cli.js')));
});

test('SCRANTON_LEAD=1 enables lead mode and --no-lead overrides it', (t) => {
  const flaky = cli(t, ['run', 'Build a tiny todo CLI'], { scenario: 'flaky', env: { SCRANTON_LEAD: '1' }, isolation: 'shared' });
  assert.equal(flaky.result.status, 0, flaky.result.stderr);
  assert.equal(flaky.events[0].execution.lead, true);
  assert.deepEqual(flaky.events.filter((e) => e.type === 'cycle_result' && e.milestoneId === 'm2').map((e) => e.result), ['failed', 'passed']);
  const classic = cli(t, ['run', 'Build a tiny todo CLI', '--no-lead'], { env: { SCRANTON_LEAD: '1' }, isolation: 'shared' });
  assert.equal(classic.result.status, 0, classic.result.stderr);
  assert.equal(Object.hasOwn(classic.events[0].execution, 'lead'), false);
  assert.equal(classic.events.find((e) => e.type === 'agent_finished' && e.agent === 'michael').keyword, 'PLAN_READY');
});

test('lead mode is a usage error with --no-plan and with the agent command', (t) => {
  const noPlan = cli(t, ['run', 'Build a tiny todo CLI', '--lead', '--no-plan']);
  assert.equal(noPlan.result.status, 2);
  assert.match(noPlan.result.stderr, /Lead mode needs the Planner: --lead .* cannot be combined with --no-plan/);
  assert.equal(noPlan.events.length, 0, 'nothing ran');
  const fromEnv = cli(t, ['run', 'Build a tiny todo CLI', '--no-plan'], { env: { SCRANTON_LEAD: '1' } });
  assert.equal(fromEnv.result.status, 2);
  const agent = cli(t, ['agent', 'dwight', 'say hi', '--lead']);
  assert.equal(agent.result.status, 2);
  assert.match(agent.result.stderr, /--lead applies to run and demo/);
});

test('help lists --lead for run', () => {
  const result = spawnSync(process.execPath, ['bin/scranton.js', 'help', 'run'], { encoding: 'utf8', env: { ...process.env, SCRANTON_DATA: '' } });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--lead {15}run\/demo: the Planner leads the whole run/);
});
