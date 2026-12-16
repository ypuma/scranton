import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { tempDir } from './helpers.js';
import { cmdPipeline, explicitChecks, pipelineModels, PipelineUsageError } from '../../src/core/pipeline-cli.js';
import { createProjectRegistry, defaultDataDir } from '../../src/core/projects.js';
import { runCli } from '../../src/core/cli.js';

const digest = (c) => c.repeat(64);
const plan = { summary: 'Fix add', steps: [{ title: 'Correct add', files: [{ action: 'modify', path: 'calc.py' }] }], acceptance_criteria: [{ text: 'add(2, 3) is 5', checks: ['unit'] }] };

// A supervisor double that walks plan gate -> delivery gate -> terminal, like the engine does.
function fakeSupervisor(log, { finalStatus = 'succeeded' } = {}) {
  let phase = 'starting', polls = 0;
  const status = () => phase === 'plan' ? { status: 'awaiting_approval', pending: { gate: 'plan', digest: digest('a') } }
    : phase === 'delivery' ? { status: 'awaiting_approval', pending: { gate: 'delivery', digest: digest('b') } }
    : { status: phase, artifacts: {}, failure: phase === 'rejected' ? { message: 'Delivery rejected by the human' } : null };
  return () => ({
    async detect() { log.push('detect'); return { checks: [{ id: 'unit', kind: 'test', command: 'python -m unittest' }], setup: [] }; },
    async start(project, chat, body) { log.push({ start: body }); return { ok: true, runId: 'abcdef123456' }; },
    async inspect() {
      if (phase === 'starting' && polls++ === 0) throw Object.assign(new Error('Pipeline status not found'), { status: 404 });
      if (phase === 'starting') phase = 'plan';
      const events = phase === 'plan' ? [{ seq: 1, type: 'llm_call', data: { role: 'planner', model: 'm', input_tokens: 10, output_tokens: 2, ok: true } }] : [];
      return { status: status(), live: false, events, lastSeq: events.length, plan, usage: { calls: 3, input: 30, output: 6, cost: null } };
    },
    artifact(chat, id, name) {
      if (name === 'diff') return { content: 'diff --git a/calc.py b/calc.py\n--- a/calc.py\n+++ b/calc.py\n-  return a - b\n+  return a + b\n' };
      return { content: JSON.stringify({ changed_files: ['calc.py'] }) };
    },
    async action(chat, id, action, body) {
      log.push({ action, ...body });
      if (body.gate === 'plan') phase = body.decision === 'approve' ? 'delivery' : 'rejected';
      else phase = body.decision === 'approve' ? finalStatus : 'rejected';
      return { ok: true };
    },
    async close() { log.push('close'); }
  });
}

function setup(t) {
  const dir = tempDir(t, 'pipeline-cli-'), ws = path.join(dir, 'ws'), data = path.join(dir, 'data');
  fs.mkdirSync(ws);
  const registry = createProjectRegistry({ dataDir: data });
  const project = registry.addProject({ name: 'calc', workspace: ws });
  const io = { out: '', err: '' };
  io.stdout = { write: (s) => { io.out += s; } };
  io.stderr = { write: (s) => { io.err += s; } };
  return { dir, ws, data, registry, project, io, config: { dataDir: data, agents: {} } };
}

function terminal(...answers) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.write(answers.join('\n') + '\n');
  return stdin;
}

test('a terminal run shows the plan and the diff, sends both decisions with their digests, and reports the outcome', async (t) => {
  const f = setup(t), log = [];
  const code = await cmdPipeline('Fix add', { project: f.project.id, model: 'openai/gpt-6-luna' }, f.config,
    { ...f.io, stdin: terminal('y', 'yes'), env: {}, supervisorFactory: fakeSupervisor(log), pollMs: 1 });
  assert.equal(code, 0, f.io.err);
  assert.match(f.io.out, /Checks: unit \(python -m unittest\)/);
  assert.match(f.io.out, /planner +call m 10\+2 tokens/);
  assert.match(f.io.out, /Plan: Fix add\n  1\. Correct add \(modify calc\.py\)\n  - add\(2, 3\) is 5 \[unit\]/);
  assert.match(f.io.out, /Delivery \(applies to the workspace\):\n  calc\.py \+1 -1/);
  assert.match(f.io.out, /Outcome: succeeded\nWorkspace changes: 1 file\n  calc\.py/);
  assert.match(f.io.out, /Usage: 30 input \+ 6 output tokens in 3 model calls; cost not reported/);
  const actions = log.filter((e) => e.action);
  assert.deepEqual(actions.map(({ gate, decision, digest: d }) => [gate, decision, d]), [['plan', 'approve', digest('a')], ['delivery', 'approve', digest('b')]]);
  const { start } = log.find((e) => e.start);
  assert.equal(start.delivery, 'apply');
  assert.deepEqual(start.models.reviewer, { provider: 'openai', model: 'gpt-6-luna' });
  assert.equal(log.at(-1), 'close');
  const [chat] = f.registry.listChats(f.project.id);
  assert.equal(chat.engine, 'pipeline');
});

test('a session question can launch through the supervisor with detected checks and setup', async (t) => {
  const f = setup(t);
  const env = { ...process.env, SCRANTON_SESSION: '1', SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy',
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]),
    SCRANTON_PIPELINE_WORKSPACE_ROOT: path.join(f.dir, 'workspaces') };
  const auth = { listAccounts: async () => [{ id: 'openai', kind: 'api_key', status: 'signed_in' }], resolveAuth: async () => ({ type: 'api_key', key: 'test-only' }) };
  const code = await cmdPipeline('What is 1+1', { project: f.project.id, model: 'openai/gpt-6.2-sol', yes: true }, f.config,
    { ...f.io, stdin: terminal(), env, auth, pollMs: 5 });
  assert.equal(code, 0, f.io.err);
  const [chat] = f.registry.listChats(f.project.id);
  const runs = path.join(f.data, 'projects', f.project.id, 'chats', chat.id, 'pipeline', 'runs');
  const [id] = fs.readdirSync(runs);
  const config = JSON.parse(fs.readFileSync(path.join(runs, id, 'config.json')));
  assert.deepEqual(config.checks[0].argv, ['node', '--test', 'a b.js']);
  assert.deepEqual(config.setup[0].argv, ['npm', 'ci']);
  assert.equal(config.setup[0].network, true);
  assert.equal(config.conversation, true);
});

test('session and auto prompts accept a direct reply without requesting an approval', async (t) => {
  for (const inSession of [true, false]) {
    const f = setup(t);
    const supervisorFactory = () => ({
      async detect() { return { checks: [], setup: [] }; },
      async start(_project, _chat, body) {
        assert.equal(body.conversation, true);
        return { runId: 'abcdef123456' };
      },
      async inspect() {
        return { status: { status: 'succeeded', reply: { kind: 'answer', text: '2' } }, live: false, lastSeq: 1,
          events: [{ type: 'llm_call', data: { role: 'planner', ok: true } }] };
      },
      async close() {}
    });
    const code = await cmdPipeline('What is 1+1', { project: f.project.id, model: 'openai/test', yes: true }, f.config,
      { ...f.io, stdin: terminal(), env: inSession ? { SCRANTON_SESSION: '1' } : {},
        continueCommand: inSession ? 'pipeline' : 'auto', supervisorFactory });
    assert.equal(code, 0, f.io.err);
    assert.match(f.io.out, /^2$/m);
    if (inSession) assert.equal(f.io.out.trim(), '2');
    else assert.match(f.io.out, /Continue: scranton auto/);
  }
});

test('typed feedback rejects the gate with that comment and the run fails', async (t) => {
  const f = setup(t), log = [];
  const code = await cmdPipeline('Fix add', { project: f.project.id, model: 'openai/gpt-6-luna', check: ['unit=node --test'] }, f.config,
    { ...f.io, stdin: terminal('y', 'also update the README'), env: {}, supervisorFactory: fakeSupervisor(log), pollMs: 1 });
  assert.equal(code, 1);
  assert.ok(!log.includes('detect'), 'explicit checks replace detection');
  assert.deepEqual(log.find((e) => e.start).start.checks, [{ id: 'unit', kind: 'test', command: 'node --test' }]);
  assert.deepEqual(log.filter((e) => e.action).at(-1), { action: 'decision', gate: 'delivery', decision: 'reject', digest: digest('b'), comment: 'also update the README' });
  assert.match(f.io.out, /Outcome: rejected - Delivery rejected by the human/);
});

test('--yes approves without a terminal; without it a non-terminal run is refused before anything starts', async (t) => {
  const f = setup(t), log = [];
  const quiet = new PassThrough();
  assert.equal(await cmdPipeline('Fix add', { project: f.project.id, model: 'openai/gpt-6-luna', yes: true, patch: true }, f.config,
    { ...f.io, stdin: quiet, env: {}, supervisorFactory: fakeSupervisor(log), pollMs: 1 }), 0, f.io.err);
  assert.match(f.io.out, /Plan approved \(--yes\)[\s\S]*Delivery \(patch only\)[\s\S]*Delivery approved \(--yes\)/);
  assert.equal(log.find((e) => e.start).start.delivery, 'patch');
  const before = f.registry.listChats(f.project.id).length;
  await assert.rejects(cmdPipeline('Fix add', { project: f.project.id, model: 'openai/gpt-6-luna' }, f.config, { ...f.io, stdin: quiet, env: {}, supervisorFactory: fakeSupervisor([]) }), /pass --yes/);
  assert.equal(f.registry.listChats(f.project.id).length, before, 'no chat is created for a refused run');
});

test('usage errors: scope, host trust, checks and model syntax', async (t) => {
  const f = setup(t), tty = terminal();
  const run = (values, config = f.config) => cmdPipeline('Fix add', { model: 'openai/m', ...values }, config, { ...f.io, stdin: tty, env: {}, supervisorFactory: fakeSupervisor([]) });
  await assert.rejects(run({}, { agents: {} }), /--data DIR --project ID/);
  await assert.rejects(run({ project: f.project.id, workspace: f.ws }), /Use --project ID or --workspace DIR, not both/);
  await assert.rejects(run({ project: f.project.id, hive: f.dir }), /--hive is not valid/);
  await assert.rejects(run({ project: f.project.id, sandbox: 'host' }), /--sandbox host requires --trusted-host/);
  await assert.rejects(pipelineModels({ config: f.config, env: {}, model: 'gpt-6' }), PipelineUsageError);
  assert.throws(() => explicitChecks(['a=x', 'a=y']), /used twice/);
  assert.deepEqual(explicitChecks(['npm test']), [{ id: 'check1', kind: 'test', command: 'npm test' }]);
  assert.equal(await runCli(['run', 'x', '--patch'], { ...f.io, cwd: f.dir, env: { PATH: process.env.PATH } }), 2);
  assert.match(f.io.err, /--patch and --check are only valid for pipeline/);
});

test('without --model each Pipeline role takes its Team role model, pinned or Automatic', async () => {
  const auth = { listAccounts: async () => [{ id: 'openai', status: 'signed_in', kind: 'oauth' }], close: async () => {} };
  const models = await pipelineModels({ config: { agents: { dwight: { provider: 'anthropic', model: 'claude-x', thinking: 'medium' }, angela: { thinking: null } } }, env: {}, auth });
  assert.deepEqual(models.implementer, { provider: 'anthropic', model: 'claude-x', thinking: 'medium' });
  assert.equal(models.reviewer.thinking, undefined);
  const forced = await pipelineModels({ config: { agents: {} }, env: {}, model: 'openai/m', thinking: 'high' });
  assert.deepEqual(forced.planner, { provider: 'openai', model: 'm', thinking: 'high' });
  assert.equal(models.planner.provider, 'openai');
  assert.deepEqual(models.planner, models.reviewer);
  await assert.rejects(pipelineModels({ config: { agents: {} }, env: {}, auth: { listAccounts: async () => [], close: async () => {} } }), /No account is signed in/);
});

test('without --project the run uses the project holding the folder, registering a new folder once', async (t) => {
  const f = setup(t), log = [];
  const other = path.join(f.dir, 'other'), deep = path.join(f.ws, 'src', 'deep');
  fs.mkdirSync(other); fs.mkdirSync(deep, { recursive: true });
  const go = (values, cwd) => cmdPipeline('Fix add', { model: 'openai/m', yes: true, ...values }, f.config,
    { ...f.io, stdin: new PassThrough(), env: {}, cwd, supervisorFactory: fakeSupervisor(log), pollMs: 1 });
  assert.equal(await go({}, deep), 0, f.io.err);
  assert.equal(f.registry.listProjects().length, 1, 'a subfolder of a project runs in that project');
  assert.equal(f.registry.listChats(f.project.id).length, 1);
  assert.equal(await go({ workspace: 'other' }, f.dir), 0, f.io.err);
  const added = f.registry.listProjects().find((p) => p.id !== f.project.id);
  assert.equal(added.workspace, fs.realpathSync(other)); assert.equal(added.name, 'other');
  assert.match(f.io.out, new RegExp(`Registered .*other as project ${added.id}`));
  assert.equal(await go({ workspace: other }, f.dir), 0, f.io.err);
  assert.equal(f.registry.listProjects().length, 2, 'the second run reuses the registered folder');
  const outer = path.join(f.dir, 'outer'), inner = path.join(outer, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  f.registry.addProject({ name: 'inner', workspace: inner });
  await assert.rejects(go({}, outer), /contains registered projects/);
  await assert.rejects(go({ workspace: 'missing' }, f.dir), /Workspace not found/);
});

test('the default data folder is the desktop app folder on every OS, and the CLI uses it for pipeline', async (t) => {
  assert.equal(defaultDataDir({}, 'linux', '/home/u'), '/home/u/.local/share/dev.scranton.desktop');
  assert.equal(defaultDataDir({ XDG_DATA_HOME: '/x' }, 'linux', '/home/u'), '/x/dev.scranton.desktop');
  assert.equal(defaultDataDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/dev.scranton.desktop');
  assert.equal(defaultDataDir({ APPDATA: 'C:/R' }, 'win32', 'C:/U'), path.join('C:/R', 'dev.scranton.desktop'));
  const f = setup(t), xdg = path.join(f.dir, 'xdg');
  const env = { PATH: process.env.PATH, XDG_DATA_HOME: xdg, APPDATA: xdg, SCRANTON_CREDENTIALS_DIR: path.join(f.dir, 'cred'), PI_CODING_AGENT_DIR: path.join(f.dir, 'pi') };
  const code = await runCli(['pipeline', 'Fix add', '--model', 'openai/m', '--yes', '--workspace', path.join(f.dir, 'missing')], { ...f.io, cwd: f.dir, env, stdin: new PassThrough() });
  assert.equal(code, 2);
  assert.match(f.io.err, /Workspace not found/, 'pipeline got a data folder without --data');
});
