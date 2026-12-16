import { isolationTestEnv } from './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const bin = fileURLToPath(new URL('../../bin/scranton.js', import.meta.url));

function setup(t) {
  const dir = tempDir(t, 'child-', '.scratch/goal-mode');
  const workspace = path.join(dir, 'work');
  const data = path.join(dir, 'data');
  const log = path.join(dir, 'agents.jsonl');
  fs.mkdirSync(workspace);
  // Exercise the CLI's interrupt handler without terminating the process on Windows.
  const interrupt = 'data:text/javascript,' + encodeURIComponent(`
    process.on('message', data => { if (data === 'interrupt') process.emit('SIGINT'); });
    process.channel.unref();
    if (process.env.GOAL_TEST_INTERRUPT_SHELL) {
      const { EventRecorder } = await import(${JSON.stringify(new URL('../../src/core/events.js', import.meta.url).href)});
      const emit = EventRecorder.prototype.emit;
      EventRecorder.prototype.emit = function (type, fields) {
        const event = emit.call(this, type, fields);
        if (type === 'agent_status' && fields.instanceId === 'dwight-m2' && fields.status === 'working' && fields.activity.includes('node --test')) {
          process.emit('SIGINT');
        }
        return event;
      };
    }
  `);
  const env = isolationTestEnv({
    SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_FAKE_DELAY_MS: '0',
    SCRANTON_FAKE_DETERMINISTIC: '1', SCRANTON_FAKE_LOG: log, SCRANTON_DATA: '',
    SCRANTON_CREDENTIALS_DIR: path.join(dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(dir, 'import'),
  });
  function run(args, extra = {}) {
    const child = spawn(process.execPath, ['--import', interrupt, bin, ...args, '--data', data],
      { cwd: dir, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const pending = Promise.withResolvers();
    const done = Promise.withResolvers();
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('Human needed:')) pending.resolve(true);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', done.reject);
    child.once('close', (code, signal) => {
      pending.resolve(false);
      done.resolve({ code, signal, stdout, stderr });
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done.promise;
    });
    return { child, done: done.promise, pending: pending.promise };
  }
  const start = (args, extra) => run(['goal', '--workspace', workspace, ...args], extra);
  const cli = (args, extra) => start(args, extra).done;
  const status = async () => {
    const result = await cli(['status', '--json']);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const invocations = runId => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.runId === runId);
  const recover = goal => run(['recover', '--project', goal.projectId, '--chat', goal.chatId, '--confirm-stopped']).done;
  return { workspace, data, start, cli, status, invocations, recover };
}

async function compareDashboard(dataDir, expected) {
  const control = { auth: { listAccounts: () => [], close() {} }, modelWindows: { warm() {} } };
  const server = await startVisualizerServer({ dataDir, publicDir: path.join(dataDir, 'public'), port: 0, control });
  try {
    const res = await fetch(server.url + '/api/projects/' + expected.projectId + '/goal', { headers: { 'x-scranton-client': '1' } });
    assert.equal(res.status, 200);
    const { goal } = await res.json();
    for (const key of ['objective', 'status', 'attempts', 'history', 'historyMissing', 'budget', 'lastProgress', 'pause', 'recoverCommand', 'continueCommand']) {
      assert.deepEqual(goal[key], expected[key], key);
    }
    const summary = ({ id, title, status, openChecks }) => ({ id, title, status, openChecks });
    assert.deepEqual(goal.milestones, expected.milestones.map(summary));
    assert.equal(Object.hasOwn(goal, 'feedback'), false);
    assert.equal(goal.finalQA?.keyword, expected.finalQA?.keyword);
  } finally { await server.close(); }
}

const team = ['--trusted-host', '--parallel', '1'];
const stall = ['--max-stalled', '1'];
const breaker = { SCRANTON_FAKE_SCENARIO: 'breaker' };

test('a live goal has one owner and a fresh process resumes after an interrupt without repeating passed work', { timeout: 30_000 }, async t => {
  const { workspace, start, cli, status, invocations } = setup(t);
  const active = start(['Build a todo CLI', ...team, ...stall, '--on-breaker', 'hive'], breaker);
  assert.equal(await active.pending, true);
  const started = await status();
  assert.equal(started.status, 'running');
  assert.equal(started.attempts, 1);
  const deliveries = invocations(started.runId).filter(row => row.role === 'dwight');
  assert.deepEqual(deliveries.map(row => row.milestone), ['m1', 'm2']);
  const checkoutFile = path.join(deliveries[1].cwd, 'cli.js');
  const savedEdit = fs.readFileSync(checkoutFile, 'utf8') + '\n// Preserve this unfinished change on Ctrl+C.\n';
  fs.writeFileSync(checkoutFile, savedEdit);
  const competing = await cli(['resume', ...team]);
  assert.notEqual(competing.code, 0);
  assert.equal((await status()).runId, started.runId);
  active.child.send('interrupt');
  const interrupted = await active.done;
  assert.equal(interrupted.code, 130, interrupted.stderr);
  const paused = await status();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.chatId, started.chatId);
  const checkpoint = paused.milestones?.find(m => m.id === 'm1');
  assert.equal(checkpoint?.status, 'passed');
  assert.ok(checkpoint.evidence);
  const resumed = await cli(['resume', ...team]);
  assert.equal(resumed.code, 0, resumed.stderr);
  const complete = await status();
  assert.equal(complete.status, 'complete');
  assert.equal(complete.chatId, paused.chatId);
  assert.equal(complete.attempts, 2);
  const calls = invocations(complete.runId);
  assert.ok(!calls.some(row => row.kind === 'plan_request'));
  assert.deepEqual(calls.filter(row => row.milestone === 'm2').map(row => row.role), ['angela']);
  assert.equal(fs.readFileSync(path.join(workspace, 'cli.js'), 'utf8'), savedEdit);
  assert.ok(calls.some(row => row.milestone === '' && row.role === 'angela'));
  assert.ok(!calls.some(row => row.milestone === 'm1'), 'a valid checkpoint avoids both development and gates for m1');
  assert.deepEqual(complete.milestones.find(m => m.id === 'm1')?.evidence, checkpoint.evidence);
});

test('a fresh process recovers a killed goal and uses the completed checkpoint and retained checkout', { timeout: 30_000 }, async t => {
  const { workspace, data, start, cli, status, invocations, recover } = setup(t);
  const active = start(['Build a todo CLI', ...team, ...stall, '--on-breaker', 'hive'], breaker);
  assert.equal(await active.pending, true);
  const started = await status();
  const delivery = invocations(started.runId).find(row => row.role === 'dwight' && row.milestone === 'm2');
  const checkoutFile = path.join(delivery.cwd, 'cli.js');
  const savedEdit = fs.readFileSync(checkoutFile, 'utf8') + '\n// Preserve this unfinished change after a process failure.\n';
  fs.writeFileSync(checkoutFile, savedEdit);
  assert.equal(active.child.kill('SIGKILL'), true);
  assert.equal((await active.done).signal, 'SIGKILL');
  assert.equal((await status()).status, 'owned');
  const recovered = await recover(started);
  assert.equal(recovered.code, 0, recovered.stderr);
  const paused = await status();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.runId, started.runId);
  await compareDashboard(data, paused);
  const resumed = await cli(['resume', ...team]);
  assert.equal(resumed.code, 0, resumed.stderr);
  const complete = await status();
  assert.equal(complete.status, 'complete');
  assert.equal(complete.chatId, started.chatId);
  assert.deepEqual(complete.history.map(a => [a.number, a.runId, a.status]),
    [[1, started.runId, 'aborted'], [2, complete.runId, 'success']]);
  assert.equal(complete.history.reduce((total, a) => total + a.tokens, 0), complete.budget.used);
  await compareDashboard(data, complete);
  const calls = invocations(complete.runId);
  assert.ok(!calls.some(row => row.milestone === 'm1'));
  assert.deepEqual(calls.filter(row => row.milestone === 'm2').map(row => row.role), ['angela']);
  assert.equal(fs.readFileSync(path.join(workspace, 'cli.js'), 'utf8'), savedEdit);
});

test('a relevant workspace edit reruns the milestone gates and keeps the edit on a passing recheck', { timeout: 30_000 }, async t => {
  const { workspace, cli, status, invocations } = setup(t);
  const initial = await cli(['Build a todo CLI', ...team, ...stall, '--on-breaker', 'abort'], breaker);
  assert.equal(initial.code, 1, initial.stderr);
  const file = path.join(workspace, 'todo.js');
  const edited = fs.readFileSync(file, 'utf8') + '\n// Edited by the project owner between invocations.\n';
  fs.writeFileSync(file, edited);
  const resumed = await cli(['resume', ...team]);
  assert.equal(resumed.code, 0, resumed.stderr);
  const { runId } = await status();
  const calls = invocations(runId).filter(row => row.milestone === 'm1');
  assert.deepEqual(calls.map(row => row.role), ['angela']);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

test('resume requires inspection of a command interrupted at the tool boundary', { timeout: 30_000 }, async t => {
  const { cli, invocations, status } = setup(t);
  const interrupted = await cli(['Build a todo CLI', ...team], { GOAL_TEST_INTERRUPT_SHELL: '1' });
  assert.equal(interrupted.code, 130, interrupted.stderr);
  const inspection = await status();
  assert.equal(inspection.pause.kind, 'uncertain_tool');
  assert.match(inspection.pause.reason, /dwight-m2 bash node --test/);
  assert.match(inspection.pause.needed, /Inspect/);
  const refused = await cli(['resume']);
  assert.equal(refused.code, 1, refused.stderr);
  const paused = await status();
  assert.equal(paused.pause.kind, 'uncertain_tool');
  assert.match(paused.pause.reason, /dwight-m2 bash node --test/);
  assert.match(paused.continueCommand, /--acknowledge-uncertain$/);
  assert.deepEqual(invocations(paused.runId), []);
  const resumed = await cli(['resume', '--acknowledge-uncertain', '--feedback', 'Inspected the checkout. Verify the retained CLI.']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(invocations((await status()).runId).filter(row => row.milestone === 'm2').map(row => row.role), ['angela']);
});

test('a resumed goal spends from its original token budget and an explicit extension unlocks continuation', { timeout: 30_000 }, async t => {
  const { cli, status, invocations } = setup(t);
  const limit = 22_000;
  const first = await cli(['Build a todo CLI', ...team, ...stall, '--on-breaker', 'abort', '--goal-tokens', String(limit)], breaker);
  assert.equal(first.code, 1, first.stderr);
  const initial = await status();
  assert.equal(initial.budget.limit, limit);
  assert.ok(initial.budget.used > 0 && initial.budget.used < limit);
  const second = await cli(['resume', ...team]);
  assert.equal(second.code, 1, second.stderr);
  const exhausted = await status();
  assert.equal(exhausted.budget.limit, limit);
  assert.ok(exhausted.budget.used > initial.budget.used);
  assert.equal(exhausted.budget.remaining, 0);
  assert.equal(exhausted.pause.kind, 'budget');
  assert.match(exhausted.continueCommand, /--extend-tokens \d+$/);
  assert.ok(!invocations(exhausted.runId).some(row => row.role === 'angela' && row.milestone === ''));
  const refused = await cli(['resume', ...team]);
  assert.notEqual(refused.code, 0);
  assert.equal((await status()).runId, exhausted.runId);
  const extended = await cli(['resume', ...team, '--extend-tokens', '50000']);
  assert.equal(extended.code, 0, extended.stderr);
  const complete = await status();
  assert.equal(complete.status, 'complete');
  assert.equal(complete.budget.limit, limit + 50_000);
  assert.ok(complete.budget.used > exhausted.budget.used);
});

test('a provider turn that crosses the token ceiling cannot run its requested write or another turn', { timeout: 30_000 }, async t => {
  const { workspace, cli, status, invocations } = setup(t);
  const result = await cli(['Build a todo CLI', ...team, '--goal-tokens', '3500']);
  assert.equal(result.code, 1, result.stderr);
  const goal = await status();
  assert.equal(goal.status, 'paused');
  // Two Planner responses, followed by Developer's list and write requests.
  assert.equal(goal.budget.used, 4 * (800 + 120));
  assert.equal(goal.budget.remaining, 0);
  assert.match(result.stdout, /Developer\s+ls \./);
  assert.doesNotMatch(result.stdout, /Developer\s+write todo\.js/);
  assert.equal(fs.existsSync(path.join(workspace, 'todo.js')), false);
  const delivery = invocations(goal.runId).find(row => row.role === 'dwight');
  assert.equal(fs.existsSync(path.join(delivery.cwd, 'todo.js')), false);
  const smallExtension = await cli(['resume', '--extend-tokens', '100']);
  assert.equal(smallExtension.code, 1, smallExtension.stderr);
  const extended = await status();
  assert.equal(extended.budget.limit, 3600);
  assert.match(extended.pause.needed, /at least 81 tokens/);
  assert.equal(extended.budget.used, goal.budget.used);
  assert.deepEqual(invocations(extended.runId), []);
});

test('missing provider usage remains visible when a later invocation records usage', { timeout: 30_000 }, async t => {
  const { cli, status } = setup(t);
  const first = await cli(['Build a todo CLI', ...team, ...stall, '--on-breaker', 'abort'],
    { ...breaker, SCRANTON_FAKE_NO_USAGE_ROLE: 'angela' });
  assert.equal(first.code, 1, first.stderr);
  const paused = await status();
  assert.ok(paused.budget.used > 0);
  assert.ok(paused.budget.missing > 0);
  const second = await cli(['resume', ...team]);
  assert.equal(second.code, 0, second.stderr);
  const complete = await status();
  assert.equal(complete.status, 'complete');
  assert.ok(complete.budget.used > paused.budget.used);
  assert.equal(complete.budget.missing, paused.budget.missing);
});

test('rewording the same failed QA check across invocations does not consume another automatic repair', { timeout: 30_000 }, async t => {
  const { cli, status, invocations } = setup(t);
  const report = evidence => ({
    SCRANTON_FAKE_GOAL_VERIFICATION: 'Acceptance checks\n\n```json\n'
      + JSON.stringify({ checks: [{ id: 'empty-list', status: 'failed', evidence }] })
      + '\n```\n\n[TEST_FAILED]',
  });
  const capped = await cli(['Fix the todo CLI', ...team, '--attempts', '1'], report('Listing no items crashes.'));
  assert.equal(capped.code, 1, capped.stderr);
  const first = await status();
  assert.equal(first.status, 'paused');
  assert.equal(first.attempts, 1);
  assert.equal(first.pause.kind, 'attempt_limit');
  assert.match(first.feedback, /Listing no items crashes/);
  const retried = await cli(['resume', ...team, '--attempts', '3'], report('The list command raises an error on an empty store.'));
  assert.equal(retried.code, 1, retried.stderr);
  const stalled = await status();
  assert.equal(stalled.status, 'paused');
  assert.equal(stalled.attempts, 2);
  assert.notEqual(stalled.runId, first.runId);
  assert.equal(stalled.pause.kind, 'stalled');
  assert.match(stalled.feedback, /empty store/);
  assert.ok(invocations(stalled.runId).some(row => row.role === 'angela' && row.milestone === ''));
});
