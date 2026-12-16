import { isolationTestEnv } from './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir, readLog } from './helpers.js';
import { createProjectRegistry, forbiddenWorkspace, TASKS } from '../../src/core/projects.js';
import { createContext } from '../../src/core/context/index.js';
import { createAccess, canWriteOutside } from '../../src/core/access.js';
import { runCli } from '../../src/core/cli.js';
import { createSession } from '../../src/core/session.js';
import { loadConfig } from '../../src/core/config.js';
import { BUILTIN_ROLES } from '../../src/core/agents-config.js';
import { resolvePrompt } from '../../src/core/prompts.js';

const SCRATCH = '.scratch/tasks-backend/core';
const fixture = (t) => tempDir(t, 'tasks-', SCRATCH);
const capture = () => { const out = { text: '' }; return { out, stream: { isTTY: false, write: (s) => { out.text += s; } } }; };
const events = (hive) => fs.readFileSync(path.join(hive, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

test('registry: the task scope is never a project and project rules are unchanged', (t) => {
  const dir = fixture(t), data = path.join(dir, 'data'), ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const registry = createProjectRegistry({ dataDir: data });
  const project = registry.addProject({ name: 'App', workspace: ws });
  assert.notEqual(project.id, TASKS);
  const chat = registry.createChat(TASKS, { title: 'Check audio' });
  assert.deepEqual(registry.listProjects().map((p) => p.id), [project.id]);
  for (const call of [() => registry.getProject(TASKS), () => registry.renameProject(TASKS, 'X'), () => registry.removeProject(TASKS), () => registry.dreaming(TASKS)]) {
    assert.throws(call, (err) => err.status === 400 && /Task chats belong to no project/.test(err.message));
  }
  // A hand-written entry cannot register over the scope.
  const file = path.join(data, 'projects.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.projects.push({ id: TASKS, name: 'Tasks', workspace: path.join(dir, 'other'), createdAt: new Date().toISOString() });
  fs.writeFileSync(file, JSON.stringify(record));
  assert.deepEqual(registry.listProjects().map((p) => p.id), [project.id]);
  assert.throws(() => registry.getProject(TASKS), { status: 400 });
  assert.equal(registry.getChat(TASKS, chat.id).title, 'Check audio');
  // The private folder lives in the data directory, so it can never become a workspace.
  assert.throws(() => registry.addProject({ name: 'Work', workspace: registry.taskWorkspace(chat.id) }), /Forbidden workspace/);
  assert.throws(() => registry.addProject({ name: 'Nested', workspace: path.join(ws, 'sub'), create: true }), /already registered or nested/);
  assert.ok(forbiddenWorkspace(path.parse(dir).root, data));
  assert.equal(forbiddenWorkspace(ws, data), null);
});

test('registry: task chats are created, listed, renamed and removed with their private folder', (t) => {
  const dir = fixture(t), data = path.join(dir, 'data'), ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const registry = createProjectRegistry({ dataDir: data });
  const project = registry.addProject({ name: 'App', workspace: ws });
  const chat = registry.createChat(TASKS);
  assert.equal(chat.engine, 'task');
  assert.equal(chat.projectId, TASKS);
  assert.equal(chat.hiveDir, path.join(registry.dataDir, 'projects', TASKS, 'chats', chat.id, 'hive'));
  const work = registry.taskWorkspace(chat.id);
  assert.equal(work, path.join(registry.dataDir, 'projects', TASKS, 'chats', chat.id, 'work'));
  assert.deepEqual(fs.readdirSync(work), []);
  assert.throws(() => registry.createChat(TASKS, { engine: 'pipeline' }), { status: 400 });
  assert.throws(() => registry.createChat(TASKS, { hiveDir: path.join(dir, 'elsewhere') }), { status: 400 });
  assert.throws(() => registry.createChat(project.id, { engine: 'task' }), { status: 400 });
  assert.equal(registry.createChat(project.id).engine, undefined);
  assert.deepEqual(registry.listChats(TASKS).map((c) => c.id), [chat.id]);
  assert.equal(registry.updateChat(TASKS, chat.id, { title: 'Renamed' }).title, 'Renamed');
  fs.writeFileSync(path.join(work, 'note.txt'), 'x');
  registry.removeChat(TASKS, chat.id);
  assert.deepEqual(registry.listChats(TASKS), []);
  assert.equal(fs.existsSync(work), false);
  assert.equal(registry.listChats(project.id).length, 1, 'project chats are untouched');
});

test('context: a task chat sees its own turns, no notes, no other task chats', (t) => {
  const dir = fixture(t), data = path.join(dir, 'data');
  const registry = createProjectRegistry({ dataDir: data });
  const [a, b] = [registry.createChat(TASKS), registry.createChat(TASKS)];
  const turn = (chat, request) => {
    fs.mkdirSync(chat.hiveDir, { recursive: true });
    fs.writeFileSync(path.join(chat.hiveDir, 'events.jsonl'), [
      { v: 1, seq: 1, ts: '2026-11-01T10:00:00.000Z', runId: `r-${request}`, type: 'run_started', request },
      { v: 1, seq: 2, ts: '2026-11-01T10:01:00.000Z', runId: `r-${request}`, type: 'run_reply', from: 'pam', kind: 'report', text: `report for ${request}` },
      { v: 1, seq: 3, ts: '2026-11-01T10:01:00.000Z', runId: `r-${request}`, type: 'run_finished', status: 'success', summary: 'Task finished [TASK_COMPLETE]' }
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  };
  turn(a, 'inspect audio'); turn(b, 'unrelated printer');
  const pack = createContext({ dataDir: data, registry }).forTeam(TASKS, a.id, {});
  assert.match(pack.text, /inspect audio/);
  assert.match(pack.text, /report for inspect audio/);
  assert.doesNotMatch(pack.text, /printer/);
});

test('the Assistant role: registered, writable outside with approval, prompt names both keywords', () => {
  const role = BUILTIN_ROLES.find((r) => r.id === 'pam');
  assert.deepEqual([role.name, role.kind, role.keywords], ['Assistant', 'assistant', ['TASK_COMPLETE', 'BLOCKED']]);
  const config = loadConfig({ cwd: path.resolve(SCRATCH), env: {}, hasBash: true, platform: 'linux', fileConfig: {}, validateWorkflow: false });
  assert.deepEqual(config.agents.pam.tools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
  assert.equal(canWriteOutside({ kind: 'assistant', tools: config.agents.pam.tools }), true);
  assert.deepEqual(resolvePrompt(config, 'pam').missingKeywords, []);
  assert.ok(!config.roles.filter((r) => r.kind === 'gate').some((r) => r.id === 'pam'), 'never offered as a gate');
});

test('access: a ~/.config path asks a human in every mode, also for the Assistant', (t) => {
  const home = path.join(fixture(t), 'home');
  fs.mkdirSync(path.join(home, '.config', 'pipewire'), { recursive: true });
  for (const permissions of ['ask', 'auto', 'bypass']) {
    const access = createAccess({ permissions, home, env: {}, humanTexts: [`write a drop-in under ${home}/.config/pipewire`] });
    for (const mode of ['read', 'write']) {
      const request = access.prepare({ path: '~/.config/pipewire/pipewire.conf.d/dac.conf', mode, reason: 'drop-in' }, { root: path.join(home, 'work'), writable: true, instanceId: 'pam', agent: 'pam' });
      assert.equal(request.protected, 'credentials', `${permissions}/${mode}`);
      assert.equal(request.ask, true, `${permissions}/${mode}`);
      assert.equal(request.refused, false);
    }
  }
});

function cliEnv(dir, extra = {}) {
  return isolationTestEnv({ HOME: path.join(dir, 'home'), SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_LOG: path.join(dir, 'scripted.jsonl'), SCRANTON_DATA: '', ...extra });
}
async function task(dir, args, env) {
  const o = capture(), e = capture();
  const code = await runCli(['task', ...args, '--data', path.join(dir, 'data'), '--trusted-host'], { stdout: o.stream, stderr: e.stream, cwd: dir, env });
  return { code, stdout: o.out.text, stderr: e.out.text };
}

test('cli: scranton task runs the Assistant alone, publishes its report and continues with --chat', async (t) => {
  const dir = fixture(t);
  fs.mkdirSync(path.join(dir, 'home'));
  const env = cliEnv(dir);
  const first = await task(dir, ['Inspect the audio setup with wpctl'], env);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const registry = createProjectRegistry({ dataDir: path.join(dir, 'data') });
  const [chat] = registry.listChats(TASKS);
  assert.equal(chat.engine, 'task');
  assert.match(first.stderr, new RegExp(`continue: scranton task "<instruction>" --chat ${chat.id}`));
  assert.doesNotMatch(first.stderr + first.stdout, /--project/);
  const one = events(chat.hiveDir);
  assert.deepEqual([...new Set(one.filter(e => e.type === 'agent_status').map(e => e.agent))], ['pam']);
  assert.equal(one.findLast(e => e.type === 'agent_status').status, 'done');
  const started = one.find((e) => e.type === 'run_started');
  assert.deepEqual(started.roles.map((r) => r.id), ['pam']);
  assert.equal(started.workspace, registry.taskWorkspace(chat.id));
  assert.equal(started.execution.conversation, true);
  assert.equal(one.find((e) => e.type === 'agent_finished').keyword, 'TASK_COMPLETE');
  const reply = one.find((e) => e.type === 'run_reply');
  assert.deepEqual([reply.from, reply.kind], ['pam', 'report']);
  assert.doesNotMatch(reply.text, /\[TASK_COMPLETE\]/);
  assert.deepEqual(one.at(-1), { ...one.at(-1), type: 'run_finished', status: 'success', summary: 'Task finished [TASK_COMPLETE]' });

  const second = await task(dir, ['Now write the drop-in', '--chat', chat.id], env);
  assert.equal(second.code, 0, second.stderr + second.stdout);
  assert.deepEqual(registry.listChats(TASKS).map((c) => c.id), [chat.id]);
  const messages = readLog(path.join(dir, 'scripted.jsonl')).filter((entry) => entry.role === 'pam').map((entry) => entry.message);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(messages[0], /Earlier turns/);
  assert.match(messages[1], /Earlier turns of this chat/);
  assert.match(messages[1], /Inspect the audio setup with wpctl/);
  assert.match(messages[1], /Implemented the task/, 'the earlier report is part of the context');
  assert.ok(messages[1].indexOf('Inspect the audio setup') < messages[1].indexOf('Now write the drop-in'));

  const list = capture();
  assert.equal(await runCli(['task', '--list', '--json', '--data', path.join(dir, 'data')], { stdout: list.stream, stderr: list.stream, cwd: dir, env }), 0);
  assert.deepEqual(JSON.parse(list.out.text).chats.map((c) => c.id), [chat.id]);
  const refused = await task(dir, ['x', '--project', 'whatever'], env);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /--project is not used by task chats/);
});

for (const keyword of ['BLOCKED', null]) {
  test(`CLI keeps the report and exits unsuccessfully with verdict ${keyword}`, async (t) => {
    const dir = fixture(t);
    const env = cliEnv(dir, keyword ? { SCRANTON_FAKE_KEYWORD_ROLE: 'pam', SCRANTON_FAKE_KEYWORD: keyword }
      : { SCRANTON_FAKE_MISSING_KEYWORD_ROLE: 'pam' });
    const run = await task(dir, ['Inspect audio'], env);
    assert.equal(run.code, 1, run.stderr);
    const [chat] = createProjectRegistry({ dataDir: path.join(dir, 'data') }).listChats(TASKS);
    const journal = events(chat.hiveDir);
    assert.equal(journal.find(e => e.type === 'agent_finished').keyword, keyword);
    assert.equal(journal.at(-1).status, 'failed');
    const reply = journal.at(-2);
    assert.deepEqual([reply.type, reply.from, reply.kind], ['run_reply', 'pam', 'report']);
    assert.match(reply.text, /Implemented the task/);
    assert.doesNotMatch(reply.text, /\[BLOCKED\]/);
  });
}

test('session: a folder that cannot be a project starts a task chat; a project folder is unchanged', async (t) => {
  const dir = fixture(t), home = path.join(dir, 'home'), data = path.join(dir, 'data'), ws = path.join(dir, 'ws');
  fs.mkdirSync(home); fs.mkdirSync(ws);
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const runs = [], notices = [];
  const ui = { notice: (text) => notices.push(text), run: async (argv) => { runs.push(argv); return 0; }, interactive: async () => 0, clear() {} };
  const session = createSession({ values: { data }, env: {}, cwd: home, pipelineCheck: () => null, listModels: async () => ({ providers: [], automatic: null }) });
  assert.equal(session.state.task, true);
  assert.equal(session.state.engine, 'task');
  assert.equal(fs.existsSync(data), false, 'opening the session creates nothing');
  await session.submit('Inspect the audio setup', ui);
  const registry = createProjectRegistry({ dataDir: data });
  const [chat] = registry.listChats(TASKS);
  assert.deepEqual(runs[0], ['task', '--data', data, '--chat', chat.id, '--', 'Inspect the audio setup']);
  assert.deepEqual(registry.listProjects(), [], 'the home folder was not registered');
  await session.submit('/team', ui);
  assert.match(notices.at(-1), /Task chats belong to no project/);
  assert.match(session.resumeLine(), new RegExp(`scranton task "<instruction>" --chat ${chat.id}`));
  // The argv the session ran works end to end.
  const o = capture();
  assert.equal(await runCli([...runs[0].slice(0, -2), '--trusted-host', ...runs[0].slice(-2)], { stdout: o.stream, stderr: o.stream, cwd: home, env: cliEnv(dir, { SCRANTON_SESSION: '1' }) }), 0, o.out.text);
  assert.equal(events(chat.hiveDir).at(-1).status, 'success');

  const normal = createSession({ values: { data, workspace: ws }, env: {}, cwd: dir, pipelineCheck: () => null, listModels: async () => ({ providers: [], automatic: null }) });
  assert.equal(normal.state.task, false);
  await normal.submit('Build it', ui);
  assert.equal(runs.at(-1)[0], 'pipeline');
  assert.deepEqual(registry.listProjects().map((p) => p.workspace), [fs.realpathSync(ws)]);
});
