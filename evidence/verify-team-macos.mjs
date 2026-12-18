// Real Team runner, SQLite journal, approvals, Seatbelt, integration and undo.
// Only model turns and the reviewer are scripted. Never open a user project.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { desktopEnv } from './mac-bundle.mjs';

assert.equal(process.platform, 'darwin');
const repo = path.resolve(import.meta.dirname, '..');
const bundle = process.argv[2] && fs.realpathSync(process.argv[2]);
if (bundle) assert.equal(fs.realpathSync(process.execPath), path.join(bundle, 'Contents/MacOS/scranton-node'));
const root = bundle ? path.join(bundle, 'Contents/Resources/app') : repo;
const parent = path.join(repo, '.scratch/team-verify');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(path.join(parent, 'run-'));
for (const name of Object.keys(process.env)) delete process.env[name];
for (const key of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR', 'SCRANTON_ISOLATION_ROOT']) {
  fs.mkdirSync(process.env[key] = path.join(folder, key), { mode: 0o700 });
}
Object.assign(process.env, {
  TMP: process.env.TMPDIR, TEMP: process.env.TMPDIR, ...desktopEnv(bundle || repo, process.env.HOME),
  LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
if (!bundle) delete process.env.SCRANTON_SANDBOX_HELPER;
const core = file => import(pathToFileURL(path.join(root, 'src/core', file + '.js')));
const { loadConfig } = await core('config');
const { Orchestrator } = await core('orchestrator');
const { startAgent, approveToolCall, shutdownAgentRuntimes } = await core('agent/index');
const { createScriptedProvider, getModel } = await core('llm/index');
const { undoRun } = await core('restore-points');
const workspace = path.join(folder, 'Sample project'), hiveDir = path.join(folder, 'state');
const file = name => path.join(workspace, name);
const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], { cwd: workspace, encoding: 'utf8' });
const outside = path.join(folder, 'private');
const initial = 'module.exports = (a, b) => a - b;\n', expected = initial.replace('a - b', 'a + b');
const test = "require('node:test')('adds two numbers', () => require('node:assert/strict').equal(require('./sum.cjs')(2, 3), 5));\n";
const note = 'Changed subtraction to addition.\n';
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const call = (id, name, args) => ({ id, name, arguments: args });
const tools = (...toolCalls) => ({ toolCalls });
const check = { command: 'command -v node && node -v && command -v git && node --test sum.test.cjs', timeout: 10 };
const refused = call('reused', 'write', { path: 'refused.txt', content: 'must not land' });
const change = call('reused', 'edit', { path: 'sum.cjs', edits: [{ oldText: 'a - b', newText: 'a + b' }] });
const write = call('note', 'write', { path: 'CHANGELOG.md', content: note });
const roles = {
  dwight: [
    tools(call('list', 'find', { pattern: '*.cjs' }), call('search', 'grep', { pattern: 'module.exports', literal: true }), call('read', 'read', { path: 'sum.cjs' })),
    tools(call('red', 'bash', check)),
    tools(call('incomplete', 'write', { path: 'missing.txt' })),
    tools(refused),
    tools(change),
    tools(write),
    tools(call('green', 'bash', check)),
    tools(call('outside', 'bash', { command: 'cat ' + quote(outside) + ' ; echo overwritten > ' + quote(outside) })),
    { text: 'Corrected addition and checked the result.\n[TASK_COMPLETE]' },
  ],
  angela: [
    tools(call('qa-read', 'read', { path: 'sum.cjs' }), call('qa-test', 'bash', check)),
    tools(call('qa-write', 'write', { path: 'gate.txt', content: 'must not land' })),
    { text: 'Verified in the independent QA checkout.\n[TEST_PASSED]' },
  ],
};
const decisions = [[refused, false], [change, true], [write, true]];
const providers = new Map(), answered = [], reviews = [], errors = [];
async function monitor({ runtime, agentId }, runner) {
  let finished = false;
  const done = () => { finished = true; };
  runner.done.then(done, done);
  const end = performance.now() + 30000;
  while (!finished) {
    await delay(6);
    if (finished) break;
    assert.ok(performance.now() < end, 'script took too long');
    const { workflowId } = runner;
    const event = await runtime.getEvent(workflowId, 'agent_state', { timeoutSeconds: 0 });
    if (event?.phase !== 'waiting_approval') continue;
    const d = event.detail;
    if (answered.some(entry => entry.step === d.step)) continue;
    const [target, approve] = decisions[answered.length] ?? [];
    assert.equal(agentId, 'dwight');
    assert.equal(d.workflowId, workflowId);
    assert.deepEqual({ id: d.callId, name: d.tool, arguments: d.args }, target);
    assert.equal(Boolean(d.repeated), target === change);
    await approveToolCall(runtime, workflowId, d, approve, 'scripted local verification');
    answered.push({ step: d.step, tool: target.name, approve, repeated: Boolean(d.repeated) });
  }
}
function startRunner(options) {
  assert.ok(Object.hasOwn(roles, options.agentId), 'unexpected agent');
  assert.equal(providers.has(options.agentId), false, 'unexpected retry');
  assert.notEqual(options.cwd, workspace);
  assert.ok(options.sandbox);
  const llm = createScriptedProvider(roles[options.agentId]);
  providers.set(options.agentId, llm);
  const runner = startAgent({ ...options, llm, model: getModel('openai', 'gpt-4o') });
  reviews.push(monitor(options, runner).catch(async error => {
    errors.push(error);
    await runner.abort().catch(() => {});
  }));
  return runner;
}
function results(agent) {
  const calls = providers.get(agent).calls;
  assert.equal(calls.length, roles[agent].length);
  return calls.at(-1).context.messages.filter(m => m.role === 'toolResult').map(m => ({
    id: m.toolCallId, tool: m.toolName, failed: m.isError,
    text: typeof m.content === 'string' ? m.content : m.content.map(block => block.text ?? '').join('\n'),
  }));
}
function verify(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (const [i, [id, failed, pattern]] of expected.entries()) {
    const value = actual[i];
    assert.equal(value.id, id);
    assert.equal(value.failed, failed, id + ' returned ' + value.text);
    assert.match(value.text, pattern);
    assert.doesNotMatch(value.text, /PRIVATE_FIXTURE/);
  }
}

try {
  fs.mkdirSync(workspace);
  fs.writeFileSync(outside, 'PRIVATE_FIXTURE');
  fs.writeFileSync(file('sum.cjs'), initial);
  fs.writeFileSync(file('sum.test.cjs'), test);
  git('init', '--quiet');
  git('add', '--', 'sum.cjs', 'sum.test.cjs');
  git('-c', 'user.name=Scranton Verifier', '-c', 'user.email=scranton@example.invalid', 'commit', '--quiet', '-m', 'Initial state');
  const config = loadConfig({ cwd: folder, env: {}, fileConfig: {
    workspace, hiveDir, execution: { sandbox: { mode: 'scranton', network: 'none' } },
    approvals: { tools: ['write', 'edit'], timeoutSeconds: 10 }, agentTimeoutMinutes: 1,
  } });
  assert.equal(config.execution.isolation, 'worktree');
  const runner = new Orchestrator({ config, noPlan: true, onBreaker: 'abort', startRunner });
  const start = performance.now();
  const result = await runner.run('Fix addition. Execute the local test and write a change note.');
  await Promise.all(reviews);
  if (errors.length) throw errors[0];
  const runMs = Math.round(performance.now() - start);
  assert.equal(result.status, 'success', result.summary);
  assert.equal(result.cleanupComplete, true);
  assert.equal(answered.length, decisions.length);
  const dev = results('dwight'), qa = results('angela');
  verify(dev, [
    ['list', false, /sum\.cjs[\s\S]*sum\.test\.cjs/], ['search', false, /sum\.cjs.*module\.exports/],
    ['read', false, /a - b/], ['red', true, /fail 1/], ['incomplete', true, /required.*content/],
    ['reused', true, /approval denied/i], ['reused', false, /sum\.cjs/], ['note', false, /CHANGELOG\.md/],
    ['green', false, /pass 1/], ['outside', true, /Operation not permitted|Permission denied/],
  ]);
  const projectTools = dev[3].text.match(/(\/[^\n]+\/node)\n(v[0-9.]+)\n(\/[^\n]+\/git)\n/)?.slice(1);
  assert.ok(projectTools, dev[3].text);
  for (const other of [dev[8], qa[1]]) assert.ok(other.text.includes(projectTools.join('\n')));
  assert.equal(dev[5].tool, 'write');
  assert.equal(dev[6].tool, 'edit');
  verify(qa, [['qa-read', false, /a \+ b/], ['qa-test', false, /pass 1/], ['qa-write', true, /not allowed/]]);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'PRIVATE_FIXTURE');
  assert.deepEqual(fs.readdirSync(workspace).sort(), ['.git', 'CHANGELOG.md', 'sum.cjs', 'sum.test.cjs']);
  assert.equal(fs.readFileSync(file('sum.cjs'), 'utf8'), expected);
  assert.equal(fs.readFileSync(file('sum.test.cjs'), 'utf8'), test);
  assert.equal(fs.readFileSync(file('CHANGELOG.md'), 'utf8'), note);
  // Only run the independently checked, byte-exact arithmetic function.
  const sum = (await import(pathToFileURL(file('sum.cjs')))).default;
  for (const [a, b] of [[-10, 4], [3, -2], [0, 0], [1.5, 0.125]]) assert.equal(sum(a, b), a + b);
  const restored = await undoRun({ hiveDir, runId: result.runId });
  assert.deepEqual(restored.conflicts, []);
  assert.deepEqual(restored.restored, ['sum.cjs']);
  assert.deepEqual(restored.removed, ['CHANGELOG.md']);
  assert.equal(fs.readFileSync(file('sum.cjs'), 'utf8'), initial);
  assert.equal(git('status', '--porcelain'), '');
  console.log(JSON.stringify({ runner: bundle ? 'installed' : 'dev', node: process.version, projectTools, runMs, status: result.status,
    cleanup: result.cleanupComplete, approved: answered, tools: { dev: dev.length, qa: qa.length },
    additionalChecks: 4, undo: 'verified', elapsedMs: Math.round(performance.now() - start) }));
} finally {
  await shutdownAgentRuntimes();
  fs.rmSync(folder, { recursive: true, force: true });
}
