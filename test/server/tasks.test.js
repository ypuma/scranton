import { isolationTestEnv } from '../core/isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { releaseRunLease } from '../../src/core/run-lease.js';
import { createProjectRegistry, TASKS } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const SCRATCH = path.resolve('.scratch/tasks-backend/server');
function fixture(t) {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const client = (server) => async (url, body, method = body === undefined ? 'GET' : 'POST') => {
  const res = await fetch(server.url + url, { method, headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, value: await res.json() };
};

async function fakeServer(t) {
  const dir = fixture(t), dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Project', workspace });
  const children = [];
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, maxConcurrentRuns: 4, control: { auth: { close() {}, listModels: async () => ({ providers: [] }) }, runner(_exe, args, opts) {
    const hive = args[args.indexOf('--hive') + 1];
    const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, args, hive, opts });
    child.finish = () => { releaseRunLease(hive, opts.env.SCRANTON_RUN_LEASE); child.emit('close', 0); };
    children.push(child); return child;
  } } });
  t.after(async () => { for (const c of children) c.finish(); await server.close(); });
  return { dir, registry, project, children, server, req: client(server) };
}

test('task chats: create, list beside projects, rename and remove through the chat routes', async (t) => {
  const { registry, project, req } = await fakeServer(t);
  const created = await req(`/api/projects/${TASKS}/chats`, { title: 'Check the audio' });
  assert.equal(created.status, 201);
  const chat = created.value.chat;
  assert.deepEqual([chat.projectId, chat.engine, chat.title], [TASKS, 'task', 'Check the audio']);
  assert.ok(fs.statSync(registry.taskWorkspace(chat.id)).isDirectory());
  assert.equal((await req(`/api/projects/${TASKS}/chats`, { engine: 'pipeline' })).status, 400);
  assert.equal((await req(`/api/projects/${project.id}/chats`, { engine: 'task' })).status, 400);
  assert.equal((await req(`/api/projects/${TASKS}/chats`, { hiveDir: '/tmp/x' })).status, 400);

  const listed = (await req('/api/projects')).value;
  assert.deepEqual(listed.projects.map((p) => p.id), [project.id]);
  assert.deepEqual(Object.keys(listed.tasks), ['id', 'chats']);
  assert.equal(listed.tasks.id, TASKS);
  assert.deepEqual(listed.tasks.chats, [{ id: chat.id, title: 'Check the audio', engine: 'task', status: 'idle', updatedAt: chat.updatedAt, runs: 0 }]);

  assert.equal((await req(`/api/projects/${TASKS}/chats/rename`, { id: chat.id, title: 'Audio' })).value.chat.title, 'Audio');
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/runs`)).status, 200);
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/state`)).status, 200);
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/control`)).value.enabled, true);
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/restore-points`)).value.points.length, 0);
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/undo`, {})).status, 404);
  const context = await req(`/api/projects/${TASKS}/chats/${chat.id}/context`);
  assert.equal(context.status, 200, JSON.stringify(context.value));
  assert.deepEqual([context.value.engine, context.value.instructions, context.value.settings.crossChat], ['team', null, false]);
  assert.equal((await req(`/api/projects/${TASKS}/chats/${chat.id}/context/reset`, {})).status, 200);
  assert.equal((await req(`/api/projects/${TASKS}/chats/remove`, { id: chat.id })).status, 200);
  assert.equal(fs.existsSync(registry.taskWorkspace(chat.id)), false);
  assert.deepEqual((await req('/api/projects')).value.tasks.chats, []);
});

test('task chats: project-level routes refuse the task scope with a clear 400', async (t) => {
  const { req } = await fakeServer(t);
  const refusals = await Promise.all([
    req('/api/projects/rename', { id: TASKS, name: 'Tasks' }),
    req('/api/projects/remove', { id: TASKS }),
    req(`/api/projects/${TASKS}/skills`),
    req(`/api/projects/${TASKS}/dreaming`),
    req(`/api/projects/${TASKS}/dreaming/sweep`, {}),
    req(`/api/projects/${TASKS}/context`),
    req(`/api/projects/${TASKS}/pipeline/detect`, {})
  ]);
  for (const r of refusals) {
    assert.equal(r.status, 400);
    assert.match(r.value.error, /Task chats belong to no project/);
  }
});

test('task runs: the Assistant alone, sandboxed by default, host only with the acknowledgement', async (t) => {
  const { registry, children, req } = await fakeServer(t);
  const chat = (await req(`/api/projects/${TASKS}/chats`, {})).value.chat;
  const runs = `/api/projects/${TASKS}/chats/${chat.id}/runs`;
  for (const body of [{ request: 'x', noPlan: true }, { request: 'x', workflow: { gates: [['angela']] } }, { request: 'x', lead: true }, { demo: { scenario: 'happy' } }, { request: 'x', models: { dwight: { provider: 'openai', model: 'm' } } }]) {
    const refused = await req(runs, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  assert.match((await req(runs, { request: 'x', sandbox: 'host' })).value.error, /trustedHost/);
  assert.equal(children.length, 0);

  assert.equal((await req(runs, { request: 'Inspect the audio setup' })).status, 202);
  const args = children[0].args;
  assert.deepEqual(args.slice(1, 2), ['agent']);
  assert.ok(args.includes('pam'));
  assert.ok(args.includes('--conversation'));
  assert.equal(args[args.indexOf('--workspace') + 1], registry.taskWorkspace(chat.id));
  assert.equal(args[args.indexOf('--hive') + 1], chat.hiveDir);
  assert.ok(!args.includes('--trusted-host') && !args.includes('--sandbox') && !args.includes('--gates'));
  assert.equal(JSON.parse(fs.readFileSync(args[args.indexOf('--thread-context') + 1], 'utf8')).v, 3);
  assert.deepEqual(args.slice(-2), ['--', 'Inspect the audio setup']);
  const projects = (await req('/api/projects')).value;
  assert.equal(projects.running, 1);
  assert.equal(projects.tasks.chats[0].status, 'running');
  assert.equal(projects.tasks.chats[0].title, 'Inspect the audio setup');
  assert.equal((await req('/api/control')).value.chats[0].projectId, TASKS);
  assert.equal((await req(`/api/projects/${TASKS}/chats/remove`, { id: chat.id })).status, 409);
  children[0].finish();

  assert.equal((await req(runs, { request: 'Restart it', sandbox: 'host', trustedHost: true })).status, 202);
  const host = children[1].args;
  assert.ok(host.includes('--trusted-host'));
  assert.equal(host[host.indexOf('--sandbox') + 1], 'host');
});

async function waitFor(check, ms = 60000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw Error('timed out');
    await sleep(100);
  }
}
function realEnv(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, isolationTestEnv(values));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('task runs end to end: a final report, then a follow-up that sees the earlier turn', async (t) => {
  const dir = fixture(t), dataDir = path.join(dir, 'data'), log = path.join(dir, 'scripted.jsonl');
  fs.mkdirSync(path.join(dir, 'home'));
  realEnv(t, { HOME: path.join(dir, 'home'), SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy', SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_LOG: log });
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth: { close() {} } } });
  t.after(() => server.close());
  const req = client(server);
  const chat = (await req(`/api/projects/${TASKS}/chats`, {})).value.chat;
  const base = `/api/projects/${TASKS}/chats/${chat.id}`;
  const finished = (count) => waitFor(async () => {
    const { value } = await req(`${base}/runs`);
    return value.runs.length === count && value.runs.every((r) => r.status === 'success') && !(await req(`${base}/control`)).value.run ? value.runs : null;
  });
  assert.equal((await req(`${base}/runs`, { request: 'Inspect the audio setup', sandbox: 'host', trustedHost: true })).status, 202);
  const [first] = await finished(1);
  assert.deepEqual([first.reply.kind, first.reply.text.split('\n')[0]], ['report', 'Implemented the task (cycle 1).']);
  assert.equal((await req('/api/projects')).value.tasks.chats[0].status, 'done');

  assert.equal((await req(`${base}/runs`, { request: 'Now write the drop-in', sandbox: 'host', trustedHost: true })).status, 202);
  await finished(2);
  const messages = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.role === 'pam').map((e) => e.message);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Earlier turns of this chat[\s\S]*Inspect the audio setup[\s\S]*Implemented the task[\s\S]*Now write the drop-in/);
});

test('task runs end to end: a ~/.config access request still waits for a human, even in bypass', async (t) => {
  const dir = fixture(t), dataDir = path.join(dir, 'data'), home = path.join(dir, 'home');
  const target = path.join(home, '.config', 'pipewire');
  fs.mkdirSync(target, { recursive: true });
  realEnv(t, { HOME: home, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'access', SCRANTON_FAKE_DELAY_MS: '0', SCRANTON_FAKE_ACCESS_PATH: target });
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth: { close() {} } } });
  t.after(() => server.close());
  const req = client(server);
  const chat = (await req(`/api/projects/${TASKS}/chats`, {})).value.chat;
  const base = `/api/projects/${TASKS}/chats/${chat.id}`;
  assert.equal((await req(`${base}/runs`, { request: 'Read my PipeWire config', sandbox: 'host', trustedHost: true, permissions: 'bypass' })).status, 202);
  const pending = await waitFor(async () => (await req(`${base}/approvals`)).value.approvals?.find((a) => a.tool === 'request_access'));
  assert.deepEqual([pending.agent, pending.args.path, pending.protected], ['pam', target, 'credentials']);
  assert.equal((await req(`${base}/approvals`, { workflowId: pending.workflowId, callId: pending.callId, approved: false })).status, 202);
  await waitFor(async () => !(await req(`${base}/control`)).value.run);
  const events = fs.readFileSync(path.join(chat.hiveDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(events.filter((e) => e.type === 'access_decision').map((e) => [e.decision, e.by]), [['denied', 'human']]);
});
