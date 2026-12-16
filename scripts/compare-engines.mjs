// Offline comparison only. Both engines get the same task, visible test and scripted edit.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nodeTestResults } from '../src/core/agent/suite-results.js';

const root = path.resolve(import.meta.dirname, '..');
const scratch = path.join(root, '.scratch', 'pipeline');
const python = path.join(scratch, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

const csv = {
  id: 'csv', file: 'field.mjs', task: 'Escape a CSV field containing a comma, a quote or a line break. Double embedded quotes.',
  before: 'value => value',
  edit: String.raw`value => /[,"\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value`,
  visible: [['a,b'], '"a,b"'],
  hidden: [[['plain'], 'plain'], [['"x"'], '"""x"""'], [['a\nb'], '"a\nb"'], [['a,\rb"'], '"a,\rb"""']],
};

export const fixtures = [
  csv,
  {
    id: 'duration', file: 'duration.mjs', task: 'Format nonnegative whole seconds as mm:ss with unbounded minutes.',
    before: 'seconds => String(seconds)',
    edit: "seconds => [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')",
    visible: [[90], '01:30'],
    hidden: [[[0], '00:00'], [[59], '00:59'], [[60], '01:00'], [[7205], '120:05']],
  },
  {
    id: 'stock', file: 'reserve.mjs', task: 'Subtract a positive integer order from stock. Reject shortfalls or invalid quantities with null.',
    before: '(stock, count) => stock',
    edit: '(stock, count) => Number.isInteger(count) && count > 0 && count <= stock ? stock - count : null',
    visible: [[5, 2], 3],
    hidden: [[[5, 5], 0], [[5, 6], null], [[5, -1], null], [[5, 1.5], null]],
  },
  // A deliberately incomplete edit must get through the public gate and fail hidden checks.
  { ...csv, id: 'csv-control', control: true, edit: `value => value.includes(',') ? '"' + value + '"' : value` },
];

export function score(fixture, delivered) {
  const passed = fixture.hidden.filter(([args, expected]) => isDeepStrictEqual(delivered(...args), expected)).length;
  return { passed, total: fixture.hidden.length };
}

const source = expression => 'export default ' + expression + ';\n';
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

function command(program, args, cwd, env = process.env) {
  const result = spawnSync(program, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, program + ' was interrupted');
  return result;
}

function check(workspace, expectedExit) {
  const result = command(process.execPath, ['--test'], workspace);
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  const counts = nodeTestResults(result.stdout)?.tests;
  assert.ok(counts && counts.total === 1 && counts.failed === expectedExit && counts.passed === 1 - expectedExit, result.stdout);
}

function prepare(dir, fixture) {
  const workspace = path.join(dir, 'source');
  fs.mkdirSync(workspace, { recursive: true });
  const init = command('git', ['init', '-q'], workspace);
  assert.equal(init.status, 0, init.stderr);
  const [args, expected] = fixture.visible;
  const test = [
    "import assert from 'node:assert/strict';", "import test from 'node:test';",
    "import feature from './" + fixture.file + "';",
    "test('example', () => assert.deepEqual(feature(..." + JSON.stringify(args) + '), ' + JSON.stringify(expected) + '));\n'
  ].join('\n');
  fs.writeFileSync(path.join(workspace, fixture.file), source(fixture.before));
  fs.writeFileSync(path.join(workspace, 'example.test.mjs'), test);
  check(workspace, 1);
  return { workspace, test };
}

async function team(dir, workspace, { file, edit, task }) {
  const { loadConfig } = await import('../src/core/config.js');
  const { Orchestrator } = await import('../src/core/orchestrator.js');
  const { startAgent } = await import('../src/core/agent/index.js');
  const { createScriptedProvider, getModel } = await import('../src/core/llm/index.js');
  const config = loadConfig({ cwd: dir, env: {}, fileConfig: {
    workspace, hiveDir: path.join(dir, 'hive'), workflow: { gates: [['angela']] },
    execution: { maxParallel: 1, isolation: 'worktree', sandbox: { mode: 'host' } }
  } });
  const plan = { milestones: [{ id: 'm1', title: 'Fix ' + file, description: task, acceptanceCriteria: [task] }] };
  const tool = (name, args) => ({ toolCalls: [{ name, arguments: args }] });
  const read = tool('read', { path: file });
  const test = tool('bash', { command: 'node --test' });
  const scripts = {
    michael: [read, { text: '```json\n' + JSON.stringify(plan) + '\n```\n[PLAN_READY]' }],
    dwight: [read, tool('write', { path: file, content: source(edit) }), test, { text: 'Updated ' + file + '.\n[TASK_COMPLETE]' }],
    angela: [read, test, { text: 'The example passed.\n[TEST_PASSED]' }],
  };
  const models = [], tests = [];
  const runner = new Orchestrator({
    config, onBreaker: 'abort', stdin: { isTTY: false }, stdout: { isTTY: false, write() {} },
    startRunner(options) {
      const llm = createScriptedProvider(scripts[options.agentId]);
      models.push(llm);
      return startAgent({ ...options, model: getModel('openai', 'gpt-4o'), llm,
        onToolEnd(meta) {
          if (meta.tool === 'bash' && meta.exitCode === 0 && meta.tests?.passed === 1) tests.push(options.agentId);
          return options.onToolEnd?.(meta);
        } });
    }
  });
  const start = performance.now();
  const result = await runner.run(task);
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(result.status, 'success', result.summary);
  assert.deepEqual(tests, ['dwight', 'angela']);
  return { elapsedMs, calls: models.reduce((n, model) => n + model.calls.length, 0) };
}

function pipeline(dir, workspace, { file, edit, task }) {
  const scripts = {
    planner: [
      { kind: 'need_context', context_requests: [{ kind: 'read', path: file }] },
      { kind: 'plan', plan: { summary: task,
        acceptance_criteria: [{ id: 'example', text: task, verified_by: 'checks', checks: ['unit'] }],
        steps: [{ id: 'fix', title: 'Fix ' + file, description: task, criteria: ['example'], files: [{ path: file, action: 'modify' }] }]
      } },
    ],
    implementer: [{ kind: 'edits', edits: [{ path: file, action: 'modify', content: source(edit) }] }],
    reviewer: [{ verdict: 'approve', summary: 'The example passed.', criteria: [], findings: [] }],
  };
  const models = {};
  for (const [role, turns] of Object.entries(scripts)) {
    const script = path.join(dir, role + '.json');
    json(script, turns);
    models[role] = { provider: 'scripted', model: 'fixture', script_path: script };
  }
  const config = path.join(dir, 'pipeline.json'), runs = path.join(dir, 'runs');
  json(config, { models, sandbox: { mode: 'host' }, approvals: { plan: 'always' },
    checks: [{ id: 'unit', kind: 'test', argv: [process.execPath, '--test'], timeout_s: 30 }] });
  function invoke(expected, ...args) {
    const child = command(python, ['-m', 'scranton_pipeline', ...args, '--trust-host'], dir, {
      ...process.env, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy'
    });
    assert.equal(child.status, expected, child.stdout || child.stderr);
    return JSON.parse(child.stdout);
  }
  const start = performance.now();
  const runId = 'comparison';
  let status = invoke(3, 'run', '--config', config, '--source', workspace, '--task', task,
    '--delivery', 'apply', '--run-root', runs, '--run-id', runId);
  for (const gate of ['plan', 'delivery']) {
    assert.equal(status.status, 'awaiting_approval');
    assert.equal(status.pending.gate, gate);
    assert.equal(status.run_id, runId);
    if (gate === 'delivery') {
      assert.deepEqual(status.pending.files.map(item => [item.path, item.action]), [[file, 'modify']]);
      assert.ok(status.checks.some(check => check.id === 'unit' && check.status === 'passed'));
    }
    status = invoke(gate === 'plan' ? 3 : 0, 'resume', '--run-dir', path.join(runs, runId),
      '--gate', gate, '--decision', 'approve', '--digest', status.pending.digest);
  }
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(status.status, 'succeeded');
  assert.equal(status.delivery.applied, true);
  return { elapsedMs, calls: status.usage.calls };
}

export function summarize(rows, samples) {
  const summary = [];
  for (const fixture of fixtures) for (const engine of ['team', 'pipeline']) {
    const runs = rows.filter(r => r.fixture === fixture.id && r.engine === engine);
    assert.deepEqual(runs.map(r => r.sample), Array.from({ length: samples }, (_, i) => i + 1));
    for (const run of runs) {
      assert.ok(Number.isSafeInteger(run.calls) && run.calls > 0 && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0);
      assert.equal(run.total, fixture.hidden.length);
      assert.equal(run.passed, fixture.control ? 1 : run.total, fixture.id + ' hidden checks');
    }
    const times = runs.map(run => run.elapsedMs).sort((a, b) => a - b);
    summary.push({ fixture: fixture.id, engine, samples, minMs: times[0], maxMs: times.at(-1),
      medianMs: (times[Math.floor((samples - 1) / 2)] + times[Math.floor(samples / 2)]) / 2,
      calls: runs.reduce((n, r) => n + r.calls, 0), passed: runs.reduce((n, r) => n + r.passed, 0),
      total: runs.reduce((n, r) => n + r.total, 0), control: !!fixture.control });
  }
  assert.equal(rows.length, summary.length * samples);
  return summary;
}

async function main(args) {
  const usage = 'Usage: node scripts/compare-engines.mjs [--samples 1-10]';
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  if (args.length && (args.length !== 2 || args[0] !== '--samples' || !/^([1-9]|10)$/.test(args[1]))) {
    throw new Error(usage);
  }
  if (!fs.existsSync(python)) throw new Error('The prepared Pipeline venv is required at ' + python);
  const samples = Number(args[1] || 1);
  const base = fs.mkdtempSync(path.join(scratch, 'compare-'));
  const temp = path.join(scratch, 'tmp');
  for (const name of Object.keys(process.env)) {
    if (!/^(PATH|SystemRoot|ComSpec|PATHEXT|WINDIR|LANG|LC_ALL)$/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
    HOME: base, USERPROFILE: base, LOCALAPPDATA: base, TMPDIR: temp, TMP: temp, TEMP: temp,
    GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    SCRANTON_CREDENTIALS_DIR: path.join(base, 'credentials'), PI_CODING_AGENT_DIR: path.join(base, 'import'),
    PYTHONNOUSERSITE: '1', PYTHONPATH: path.join(root, 'engine', 'src'), PYTHONPYCACHEPREFIX: path.join(scratch, 'bytecode')
  });
  fs.mkdirSync(temp, { recursive: true });
  const rows = [];
  console.error('Scripted fixtures only. Data in ' + base);
  for (let sample = 1; sample <= samples; sample++) {
    for (const [index, fixture] of fixtures.entries()) {
      const order = (index + sample) % 2 ? ['team', 'pipeline'] : ['pipeline', 'team'];
      for (const engine of order) {
        const dir = path.join(base, sample + '-' + fixture.id + '-' + engine);
        const { workspace, test } = prepare(dir, fixture);
        const metrics = await (engine === 'team' ? team : pipeline)(dir, workspace, fixture);
        assert.deepEqual(fs.readdirSync(workspace).sort(), ['.git', 'example.test.mjs', fixture.file].sort());
        const file = path.join(workspace, fixture.file);
        assert.ok(fs.lstatSync(file).isFile());
        assert.equal(fs.readFileSync(file, 'utf8'), source(fixture.edit));
        assert.equal(fs.readFileSync(path.join(workspace, 'example.test.mjs'), 'utf8'), test);
        check(workspace, 0);
        const hidden = score(fixture, (await import(pathToFileURL(file))).default);
        rows.push({ sample, fixture: fixture.id, engine, ...metrics, ...hidden });
        json(path.join(base, 'samples.json'), rows);
      }
    }
  }
  const result = { mode: 'scripted', node: process.version, platform: process.platform, arch: process.arch, summary: summarize(rows, samples) };
  json(path.join(base, 'summary.json'), result);
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await main(process.argv.slice(2));
