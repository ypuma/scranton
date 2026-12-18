// Task chats in the browser (docs/CONTROL.md "Task chats", docs/guide/tasks.md): chats that belong to no project.
// The projects document's tasks object, the sidebar's Tasks section and its row actions, the hash of a task chat, the
// New task drawer (create the chat, then start its run, with and without running on this computer), the follow-up of
// a task chat with its per-chat host choice, an access request from the Assistant, and the Assistant kept out of the
// Team's role lists. Logic only, through the stores; tasks-island.test.js draws the views, tasks-page.test.js the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseProjects, sidebarModel, parseHash, hashFor, scopedUrl, pickScope, scopeGone, findChat, findProject, buildTaskRun, isTaskScope,
  TASKS_ID, TASKS_EMPTY, HOST_ACK_ERROR,
} from '../../visualizer/public/js/scope.js';
import { createNav } from '../../visualizer/public/js/nav.js';
import { createTaskHost, TASK_HOST_KEY } from '../../visualizer/public/js/task-host.js';
import { createThread } from '../../visualizer/public/js/thread.js';
import { createApprovals } from '../../visualizer/public/js/approval-panel.js';
import { createModelPickerStore } from '../../visualizer/public/js/model-picker-store.js';
import { parseControl, gateCatalog, customNames } from '../../visualizer/public/js/control.js';
import { parseAgents, roleView } from '../../visualizer/public/js/agents.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { reduceAll, displayName, isGate } from '../../visualizer/public/js/state.js';
import { createScope } from '../../visualizer/public/js/scope.js';
import { installDom } from './fixtures/fake-dom.js';
import { harness, fakeStorage, CATALOG } from './fixtures/run-drawer.js';

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const TASK = { id: 't1', title: 'Check the audio', engine: 'task', status: 'done', updatedAt: '2026-11-30T12:00:00Z', runs: 1 };
const DOC = {
  mode: 'registry', maxConcurrentRuns: 4, running: 0,
  projects: [{ id: 'core', name: 'Core', workspace: '/work/core', chats: [{ id: 'a', title: 'Alpha', status: 'idle', updatedAt: '2026-11-30T10:00:00Z', runs: 1 }] }],
  tasks: { id: 'tasks', chats: [TASK, { ...TASK, id: 't2', title: 'Printer', status: 'running', updatedAt: '2026-11-30T09:00:00Z' }] },
};
const json = (status, data) => ({ ok: status < 400, status, json: async () => structuredClone(data) });

// ------------------------------------------------------------ the projects document and the routes

test('parseProjects: task chats come from the tasks object, never from the projects, and only in Registry mode', () => {
  const d = parseProjects({ ...DOC, projects: [...DOC.projects, { id: 'tasks', name: 'Tasks', chats: [] }] });
  assert.deepEqual(d.projects.map((p) => p.id), ['core'], 'a project called tasks is not listed among the projects');
  assert.deepEqual(d.tasks.chats.map((c) => [c.id, c.title, c.status, c.engine]), [['t1', 'Check the audio', 'done', 'task'], ['t2', 'Printer', 'running', 'task']]);
  assert.equal(parseProjects({ ...DOC, mode: 'single' }).tasks, null, 'Single mode draws nothing new');
  assert.equal(parseProjects({ ...DOC, tasks: undefined }).tasks, null, 'a server from before task chats');
  assert.equal(findProject(d, TASKS_ID), null, 'the task scope is no project');
  assert.equal(findChat(d, { project: TASKS_ID, chat: 't1' }).title, 'Check the audio');
  assert.equal(findChat(d, { project: 'core', chat: 't1' }), null);
});

test('a task chat has its own hash and the unchanged chat routes under /api/projects/tasks/chats', () => {
  const s = { project: TASKS_ID, chat: 't1' };
  assert.equal(hashFor(s), '#/t/t1');
  assert.deepEqual(parseHash('#/t/t1'), s);
  assert.deepEqual(parseHash(hashFor({ project: TASKS_ID, chat: '6dc83616-4d3c-4721-8f1f-4152cd776ec2' })), { project: TASKS_ID, chat: '6dc83616-4d3c-4721-8f1f-4152cd776ec2' });
  assert.equal(parseHash('#/t/../x'), null);
  assert.equal(isTaskScope(s), true);
  for (const suffix of ['events', 'runs', 'control', 'approvals', 'stop', 'chat']) assert.equal(scopedUrl(s, suffix), `/api/projects/tasks/chats/t1/${suffix}`);
});

test('pickScope and scopeGone know task chats: the newest chat anywhere, a removed task chat moves the page', () => {
  const d = parseProjects(DOC);
  assert.deepEqual(pickScope(d, { project: TASKS_ID, chat: 't2' }), { project: TASKS_ID, chat: 't2' });
  assert.deepEqual(pickScope(d, null), { project: TASKS_ID, chat: 't1' }, 't1 is the newest chat of all');
  assert.deepEqual(pickScope(d, { project: TASKS_ID, chat: 'gone' }), { project: TASKS_ID, chat: 't1' });
  const onlyTasks = parseProjects({ ...DOC, projects: [] });
  assert.deepEqual(pickScope(onlyTasks, null), { project: TASKS_ID, chat: 't1' }, 'no project needed');
  assert.equal(pickScope(parseProjects({ ...DOC, projects: [], tasks: { id: 'tasks', chats: [] } }), null), null);
  assert.equal(scopeGone(d, { project: TASKS_ID, chat: 't1' }), false);
  assert.equal(scopeGone(d, { project: TASKS_ID, chat: 'gone' }), true);
  assert.equal(scopeGone(onlyTasks, null), true, 'nothing on screen while a task chat exists');
});

test('sidebarModel: the task chats apart from the projects, the one on screen, its badge and its remove block', () => {
  const d = parseProjects({ ...DOC, tasks: { id: 'tasks', chats: [TASK, { ...TASK, id: 't2', status: 'needs_human' }] } });
  const m = sidebarModel(d, { project: TASKS_ID, chat: 't1' });
  assert.deepEqual(m.projects.map((p) => p.id), ['core']);
  assert.deepEqual(m.tasks.map((c) => [c.id, c.current, c.attention, c.label, c.removeBlock]), [['t1', true, false, 'done', ''], ['t2', false, true, 'needs you', 'Stop the run first.']]);
  assert.equal(m.attention, 1, 'a task chat that needs you counts for the toggle badge');
  assert.equal(sidebarModel(parseProjects({ ...DOC, mode: 'single' }), null).tasks, null);
});

test('buildTaskRun: only the fields a task run takes; host only with the acknowledgement', () => {
  assert.deepEqual(buildTaskRun({ request: '  Check the audio  ', permissions: 'ask' }).body, { request: 'Check the audio', permissions: 'ask' });
  assert.deepEqual(buildTaskRun({ request: 'x', model: { provider: 'openai', model: 'gpt-a' }, permissions: 'bypass', host: true, trusted: true }).body,
    { request: 'x', models: { pam: { provider: 'openai', model: 'gpt-a' } }, permissions: 'bypass', sandbox: 'host', trustedHost: true });
  assert.deepEqual(buildTaskRun({ request: 'x', host: true }), { error: HOST_ACK_ERROR, field: 'trustedHost' });
  assert.deepEqual(buildTaskRun({ request: '   ' }), { error: 'Write the instruction for the Assistant.', field: 'request' });
  assert.equal(buildTaskRun({ request: 'x', permissions: 'yolo' }).field, 'permissions');
});

// ------------------------------------------------------------ the sidebar

function navHarness(doc, { scope = null, openRun = () => {}, routes = {} } = {}) {
  installDom();
  Object.assign(globalThis.document, { querySelector: () => null, addEventListener() {} });
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  const storage = fakeStorage();
  globalThis.localStorage = storage;
  const posts = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      posts.push({ url, body });
      const answer = routes[url];
      return answer ? answer(body) : json(200, { ok: true });
    }
    return json(200, doc);
  };
  const moved = [];
  const taskHost = createTaskHost({ get: (k) => storage.getItem(k), set: (k, v) => storage.setItem(k, v) });
  const nav = createNav({ getScope: () => scope, navigate: (s) => moved.push(s), openRun, announce() {}, openDreams() {}, openSkills() {}, taskHost });
  return { nav, posts, moved, taskHost, storage };
}

test('the sidebar: a Tasks section from the projects document, newest first, with its empty line; none in Single mode', async () => {
  const { nav } = navHarness(DOC, { scope: { project: TASKS_ID, chat: 't2' } });
  await nav.refresh();
  const v = nav.view.snapshot();
  assert.deepEqual(v.tasks.chats.map((c) => [c.id, c.current]), [['t1', false], ['t2', true]]);
  assert.equal(v.tasks.empty, TASKS_EMPTY);
  assert.equal(TASKS_EMPTY, 'One instruction for this computer: troubleshooting, setup, a thorough check. No project needed.');
  assert.deepEqual(v.projects.map((p) => p.id), ['core'], 'no task chat among the projects');
  assert.equal(nav.hasTasks(), true);

  const single = navHarness({ mode: 'single', projects: [{ id: 'default', name: 'Default', chats: [] }], tasks: { id: 'tasks', chats: [TASK] } });
  await single.nav.refresh();
  assert.equal(single.nav.view.snapshot().tasks, null, 'Single mode has no task chats');
  assert.equal(single.nav.hasTasks(), false);
});

test('a task chat row: Rename and Remove go to the task scope and speak of a task, never of a project', async () => {
  const { nav, posts } = navHarness(DOC);
  await nav.refresh();
  nav.view.act.row('rename', 'chat', { project: TASKS_ID, chat: 't1' });
  let d = nav.dialog.snapshot();
  assert.deepEqual([d.open, d.title, d.fields.value], [true, 'Rename task', 'Check the audio']);
  nav.dialog.setField('value', 'Audio');
  await nav.dialog.submit();
  assert.deepEqual(posts.at(-1), { url: '/api/projects/tasks/chats/rename', body: { id: 't1', title: 'Audio' } });

  nav.view.act.row('remove', 'chat', { project: TASKS_ID, chat: 't1' });
  d = nav.dialog.snapshot();
  assert.equal(d.title, 'Remove task Check the audio?');
  assert.doesNotMatch(`${d.title} ${d.detail} ${d.submitLabel}`, /project/i);
  await nav.dialog.submit();
  assert.deepEqual(posts.at(-1), { url: '/api/projects/tasks/chats/remove', body: { id: 't1' } });

  // a running task chat is not removed: its block is said, nothing is posted
  const before = posts.length;
  nav.view.act.row('remove', 'chat', { project: TASKS_ID, chat: 't2' }, 'Stop the run first.');
  assert.equal(nav.view.snapshot().status.text, 'Stop the run first.');
  assert.equal(posts.length, before);
});

// ------------------------------------------------------------ New task

// The real run drawer (control panel, run form, model picker) with the real nav, on one fake server.
async function newTaskHarness({ runAnswer = () => json(202, { ok: true, pid: 9 }), doc = DOC } = {}) {
  const h = harness({ limits: () => nav.doc() });
  const posts = [];
  const requests = [];
  globalThis.fetch = async (url, opts = {}) => {
    requests.push(`${opts.method ?? 'GET'} ${url}`);
    if (opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      posts.push({ url, body });
      if (url === '/api/projects/tasks/chats') return json(201, { chat: { id: 'n1', projectId: 'tasks', engine: 'task', title: body.title } });
      if (url === '/api/projects/tasks/chats/n1/runs') return runAnswer(body);
      return json(200, { ok: true });
    }
    if (url === '/api/models') return json(200, CATALOG);
    if (url === '/api/projects') return json(200, doc);
    return json(200, h.server.control);
  };
  Object.assign(globalThis.document, { querySelector: () => null, addEventListener() {} });
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  const moved = [];
  const taskHost = createTaskHost({ get: (k) => h.storage.getItem(k), set: (k, v) => h.storage.setItem(k, v) });
  const nav = createNav({ getScope: () => null, navigate: (s) => moved.push(s), openRun: (o) => h.panel.openRun(o), announce() {}, taskHost });
  h.panel.setMode('live');
  await nav.refresh();
  await tick();
  return { ...h, nav, posts, requests, moved, taskHost, form: h.panel.runForm };
}

test('New task: the task form only, then the chat is created and its run started with exactly the task fields', async (t) => {
  const h = await newTaskHarness();
  t.after(() => h.panel.setMode('demo'));
  h.nav.newTask();
  await tick();
  const s = h.form.snapshot();
  assert.deepEqual([s.open, s.title, Boolean(s.task), s.task.host, s.task.ack], [true, 'New task', true, false, null]);
  assert.deepEqual(h.models.snapshot().rows.map((r) => [r.role, r.label]), [['pam', 'Assistant']], 'one model: the Assistant\'s');
  h.form.set('request', 'Check the audio setup');
  h.models.pick('pam', h.models.snapshot().rows[0].options[1].options[0].value);
  await h.panel.submitRun();
  await tick();
  assert.deepEqual(h.posts, [
    { url: '/api/projects/tasks/chats', body: { title: 'Check the audio setup' } },
    { url: '/api/projects/tasks/chats/n1/runs', body: { request: 'Check the audio setup', models: { pam: { provider: 'openai', model: 'gpt-a' } }, permissions: 'ask' } },
  ]);
  assert.deepEqual(h.moved, [{ project: 'tasks', chat: 'n1' }], 'the new task chat is shown');
  assert.equal(h.form.snapshot().open, false);
  assert.equal(h.taskHost.get('tasks/n1'), false, 'a sandboxed task stays sandboxed');
});

test('New task on this computer: the switch asks for the acknowledgement, and the chat keeps running on this computer', async (t) => {
  const h = await newTaskHarness();
  t.after(() => h.panel.setMode('demo'));
  h.nav.newTask();
  await tick();
  h.form.set('request', 'Restart PipeWire');
  h.form.set('host', true);
  assert.deepEqual(h.form.snapshot().task.ack, { kept: false }, 'the acknowledgement is asked');
  assert.equal(h.form.snapshot().focus.to, 'f-trusted');
  await h.panel.submitRun();
  await tick();
  assert.deepEqual(h.posts, [], 'nothing is created without the acknowledgement');
  assert.equal(h.form.snapshot().error, HOST_ACK_ERROR);
  assert.deepEqual(h.form.snapshot().invalid, ['trustedHost']);

  h.form.set('trusted', true);
  await h.panel.submitRun();
  await tick();
  assert.deepEqual(h.posts.map((p) => p.body), [{ title: 'Restart PipeWire' }, { request: 'Restart PipeWire', permissions: 'ask', sandbox: 'host', trustedHost: true }]);
  assert.equal(h.taskHost.get('tasks/n1'), true, 'the chat runs on this computer from now on');

  // switched off and on again, it asks again
  h.nav.newTask();
  await tick();
  h.form.set('host', true);
  h.form.set('trusted', true);
  h.form.set('host', false);
  h.form.set('host', true);
  assert.equal(h.form.values().trusted, false, 'an acknowledgement is not carried over a switch that went off');
});

test('New task: no instruction is refused before anything is sent', async (t) => {
  const h = await newTaskHarness();
  t.after(() => h.panel.setMode('demo'));
  h.nav.newTask();
  await tick();
  h.form.set('request', '   ');
  await h.panel.submitRun();
  await tick();
  assert.deepEqual(h.posts, []);
  assert.deepEqual([h.form.snapshot().error, h.form.snapshot().invalid], ['Write the instruction for the Assistant.', ['request']]);
});

for (const [status, data, want] of [
  [400, { error: 'Task chats do not take workflow; allowed: request, models' }, /Task chats do not take workflow/],
  [409, { error: 'A run is already alive or the server is closing' }, /A run is already alive/],
  [429, { error: 'too_many_runs' }, /^Too many runs in parallel \(0 of 4 running\)\./],
]) {
  test(`New task: HTTP ${status} on the run is shown in the drawer, and the empty chat goes when it closes`, async (t) => {
    const h = await newTaskHarness({ runAnswer: () => json(status, data) });
    t.after(() => h.panel.setMode('demo'));
    h.nav.newTask();
    await tick();
    h.form.set('request', 'Check the audio');
    await h.panel.submitRun();
    await tick();
    assert.match(h.form.snapshot().error, want);
    assert.equal(h.form.snapshot().open, true);
    assert.deepEqual(h.moved, []);
    // the refused chat has no run: closing the drawer removes it again
    h.posts.length = 0;
    h.server.control = h.server.control;
    globalThis.fetch = ((inner) => async (url, opts) => (url === '/api/projects' && !opts?.method
      ? json(200, { ...DOC, tasks: { id: 'tasks', chats: [{ id: 'n1', title: 'Check the audio', status: 'idle', runs: 0 }] } }) : inner(url, opts)))(globalThis.fetch);
    h.panel.closeRun();
    await tick(40);
    assert.deepEqual(h.posts.filter((p) => p.url.endsWith('/remove')), [{ url: '/api/projects/tasks/chats/remove', body: { id: 'n1' } }]);
  });
}

// ------------------------------------------------------------ a task chat on screen

const TASK_RUN = [
  { v: 1, seq: 1, ts: '2026-11-30T12:00:00Z', runId: 'r1', type: 'run_started', request: 'Check the audio', workspace: '/data/projects/tasks/chats/t1/work',
    roles: [{ id: 'pam', name: 'Assistant', title: 'Carries out one instruction', kind: 'assistant', builtin: true }] },
  { v: 1, seq: 2, ts: '2026-11-30T12:00:01Z', runId: 'r1', type: 'instance_started', id: 'pam', agent: 'pam', milestoneId: null },
  { v: 1, seq: 3, ts: '2026-11-30T12:00:02Z', runId: 'r1', type: 'run_reply', from: 'pam', kind: 'report', text: 'The DAC is muted in WirePlumber.' },
  { v: 1, seq: 4, ts: '2026-11-30T12:00:03Z', runId: 'r1', type: 'run_finished', status: 'success', summary: 'Task finished [TASK_COMPLETE]' },
];

test('the Assistant\'s report is the reply of a task chat, live and from the run list, and the Assistant is no gate', () => {
  const state = reduceAll(TASK_RUN);
  assert.equal(displayName('pam', state), 'Assistant');
  assert.equal(isGate(state, 'pam'), false, 'the run\'s role of kind assistant is not read as a gate');
  const live = teamChatAdapter({ events: TASK_RUN, state, runs: [] }).find((e) => e.kind === 'reply');
  assert.deepEqual([live.who.name, live.text, live.replyKind], ['Assistant', 'The DAC is muted in WirePlumber.', 'report']);
  const listed = teamChatAdapter({ runs: [{ runId: 'r0', goal: 'Earlier', status: 'success', reply: { kind: 'report', text: 'Done before.' } }], replyFrom: 'pam' })
    .find((e) => e.kind === 'reply');
  assert.deepEqual([listed.who.name, listed.text], ['Assistant', 'Done before.'], 'an earlier run read from the run list is the Assistant\'s too');
});

// a thread on a task chat, with the control panel's follow-up recorded
function taskThread({ confirm = null, storage = fakeStorage() } = {}) {
  installDom();
  globalThis.fetch = async (url) => (String(url).endsWith('/runs') ? json(200, { runs: [] }) : json(404, null));
  const doc = parseProjects(DOC);
  const calls = [];
  const opened = [];
  const taskHost = createTaskHost({ get: (k) => storage.getItem(k), set: (k, v) => storage.setItem(k, v) });
  const thread = createThread({
    scope: createScope({ project: TASKS_ID, chat: 't1' }),
    nav: { doc: () => doc, refresh() {}, newChat() {}, newProject() {}, newTask() {}, rename() {}, openTask: (s, o) => opened.push([s, o.request]) },
    control: {
      snapshot: () => ({ control: { enabled: true }, mode: 'live', gates: { alive: false, recovery: false } }),
      openRun() { throw new Error('a task chat never opens the Team drawer'); },
      startFollowUp() { throw new Error('a task chat never starts a Team run'); },
      startTaskFollowUp: async (goal, opts) => { calls.push([goal, opts]); return { ok: true }; },
    },
    onReplay() {}, view: () => 'chat', taskHost, confirm,
  });
  thread.activate();
  return { thread, calls, opened, taskHost, storage };
}

test('a task chat\'s header names it as a task, with no project name or folder', () => {
  const { thread } = taskThread();
  const name = thread.head.snapshot().name;
  assert.deepEqual([name.task, name.project, name.projectTitle, name.title, name.host], [true, '', '', 'Check the audio', '']);
  assert.match(thread.composer.snapshot().hint, /^Earlier turns of this chat are given to the Assistant as context\./);
});

test('follow-up: a task run with the chat\'s host choice; switching it on asks every time, off at once', async () => {
  const asked = [];
  let answer = null;
  const { thread, calls, opened, storage } = taskThread({ confirm: (q) => { asked.push(q.title); answer = q.action; } });
  thread.composer.setText('Now write the drop-in');
  await thread.composer.submit();
  assert.deepEqual(calls, [['Now write the drop-in', { host: false }]]);

  thread.composer.setHost(true);
  assert.deepEqual(asked, ['Run this task on this computer?']);
  assert.equal(thread.composer.snapshot().host.on, false, 'not on before the acknowledgement');
  answer();
  assert.deepEqual(thread.composer.snapshot().host, { shown: true, on: true, text: 'Runs on this computer, no sandbox' });
  assert.equal(thread.head.snapshot().name.host, 'Runs on this computer, no sandbox', 'said in the chat while it is on');
  assert.deepEqual(JSON.parse(storage.getItem(TASK_HOST_KEY)), ['tasks/t1'], 'remembered for this chat in this browser');
  thread.composer.setText('And restart it');
  await thread.composer.submit();
  assert.deepEqual(calls.at(-1), ['And restart it', { host: true }]);

  thread.composer.setHost(false);
  assert.equal(thread.composer.snapshot().host.on, false);
  thread.composer.setHost(true);
  assert.equal(asked.length, 2, 'switched on again, it asks again');

  thread.composer.options();
  assert.deepEqual(opened, [[{ project: TASKS_ID, chat: 't1' }, '']], 'Options opens the task form of this chat');
});

test('a follow-up reads the host choice after a second tab disables it', async () => {
  const storage = fakeStorage();
  const first = taskThread({ storage }), second = taskThread({ storage });
  first.thread.composer.setHost(true);
  second.thread.composer.setHost(false);
  first.thread.composer.setText('Check again');
  await first.thread.composer.submit();
  assert.deepEqual(first.calls, [['Check again', { host: false }]]);
});

test('a storage notification refreshes the displayed host choice, including after clearing storage', () => {
  const { thread, taskHost, storage } = taskThread();
  storage.setItem(TASK_HOST_KEY, JSON.stringify(['tasks/t1']));
  taskHost.storageChanged(TASK_HOST_KEY);
  assert.equal(thread.composer.snapshot().host.on, true);
  storage.map.clear();
  taskHost.storageChanged(null);
  assert.equal(thread.composer.snapshot().host.on, false);
  assert.equal(thread.head.snapshot().name.host, '');
});

test('an open task drawer checks its saved host choice again before starting', async (t) => {
  const h = await newTaskHarness();
  t.after(() => h.panel.setMode('demo'));
  h.taskHost.set('tasks/t1', true);
  h.nav.openTask({ project: TASKS_ID, chat: 't1' }, { request: 'Check again' });
  assert.equal(h.form.snapshot().task.ack.kept, true);
  h.storage.setItem(TASK_HOST_KEY, '[]');
  await h.panel.submitRun();
  assert.equal(h.posts.at(-1).body.trustedHost, undefined);
  assert.equal(h.taskHost.get('tasks/t1'), false);
});

test('the host choice renders without storage: a blocked store keeps it for this page', () => {
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  const host = createTaskHost({ get: (k) => { try { return blocked.getItem(k); } catch { return null; } }, set: (k, v) => { try { blocked.setItem(k, v); } catch { return false; } } });
  assert.equal(host.get('tasks/t1'), false);
  host.set('tasks/t1', true);
  assert.equal(host.get('tasks/t1'), true);
  assert.equal(host.get('tasks/t2'), false);
});

test('the control panel\'s task follow-up posts only the task fields, host only when the chat runs on this computer', async (t) => {
  const h = harness();
  t.after(() => h.panel.setMode('demo'));
  h.panel.setMode('live');
  await tick();
  assert.deepEqual(await h.panel.startTaskFollowUp('Check it again'), { ok: true });
  assert.deepEqual(await h.panel.startTaskFollowUp('Restart it', { host: true }), { ok: true });
  assert.deepEqual(h.posts.map((p) => p.body), [{ request: 'Check it again', permissions: 'ask' }, { request: 'Restart it', permissions: 'ask', sandbox: 'host', trustedHost: true }]);
  for (const p of h.posts) assert.deepEqual(Object.keys(p.body).filter((k) => !['request', 'models', 'permissions', 'sandbox', 'trustedHost'].includes(k)), []);
});

test('an access request from the Assistant is listed under its name and answered on the task chat\'s route', async () => {
  installDom();
  const posts = [];
  const pending = {
    workflowId: 'scr:tasks/t1/r1/pam', step: 'tool:1:0', runId: 'r1', instanceId: 'pam', agent: 'pam', callId: 'call_1', tool: 'request_access',
    args: { path: '/home/me/.config/pipewire', mode: 'read', reason: 'The drop-in goes there' }, protected: 'credentials', timeoutSeconds: 600,
    deadline: new Date(Date.now() + 300000).toISOString(),
  };
  const fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') { posts.push({ url, body: JSON.parse(opts.body) }); return json(202, { ok: true }); }
    return json(200, { approvals: posts.length ? [] : [pending] });
  };
  const timers = { setTimeout: () => 0, clearTimeout() {} };
  const announced = [];
  const approvals = createApprovals({ url: () => scopedUrl({ project: TASKS_ID, chat: 't1' }, 'approvals'), wanted: () => true, getState: () => reduceAll(TASK_RUN), announce: (x) => announced.push(x), fetch, timers });
  approvals.sync();
  await tick();
  const card = approvals.snapshot().cards[0];
  assert.deepEqual([card.who, card.args, card.access.protected, card.access.reason], ['Assistant', '/home/me/.config/pipewire', 'credentials', 'The drop-in goes there']);
  assert.match(announced[0], /^Approval needed: the Assistant wants to/);
  await approvals.decide(card.key, 'read');
  assert.deepEqual(posts, [{ url: '/api/projects/tasks/chats/t1/approvals', body: { workflowId: pending.workflowId, step: pending.step, callId: 'call_1', approved: true, grant: 'read' } }]);
});

// ------------------------------------------------------------ the Assistant among the roles

const AGENTS = [
  { id: 'michael', kind: 'planner', builtin: true, gate: false }, { id: 'dwight', kind: 'developer', builtin: true, gate: false },
  { id: 'oscar', kind: 'gate', builtin: true, gate: true }, { id: 'hank', kind: 'gate', builtin: true, gate: true }, { id: 'angela', kind: 'gate', builtin: true, gate: true },
  { id: 'pam', name: 'Assistant', title: 'Carries out one instruction', kind: 'assistant', builtin: true, gate: false },
  { id: 'seclint', name: 'Seclint', title: 'Lint', kind: 'gate', builtin: false, gate: true },
];

test('the Assistant is no Team role: not a gate, not in the workflow editor, not among the custom names', () => {
  for (const agents of [AGENTS, AGENTS.map((a) => (a.id === 'pam' ? { id: 'pam', name: 'Pam' } : a))]) {
    const control = parseControl({ v: 1, enabled: true, defaults: { agents, models: { pam: { provider: 'openai', model: 'gpt-a' } } } });
    assert.deepEqual(gateCatalog(control).map((g) => g.id), ['oscar', 'hank', 'angela', 'seclint'], 'whatever the server sends about it');
    assert.deepEqual(Object.keys(customNames(control)), ['seclint']);
    assert.deepEqual(control.agents.find((a) => a.id === 'pam'), { id: 'pam', name: 'Assistant', title: 'Carries out one instruction', kind: 'assistant', builtin: true, gate: false, passKeyword: null, failKeyword: null });
    assert.deepEqual(control.models.pam, { provider: 'openai', model: 'gpt-a' });
  }
});

test('the Team drawer\'s model picker never offers the Assistant, a demo neither; the task form offers it alone', async () => {
  globalThis.localStorage = fakeStorage();
  globalThis.fetch = async () => json(200, CATALOG);
  const picker = createModelPickerStore({ openAccounts() {}, canOpenAccounts: () => false });
  await picker.open();
  const agents = parseControl({ v: 1, enabled: true, defaults: { agents: AGENTS } }).agents;
  picker.sync({ agents, gates: [['oscar', 'hank', 'seclint'], ['angela']] });
  assert.deepEqual(picker.snapshot().rows.map((r) => r.role), ['michael', 'dwight', 'oscar', 'hank', 'angela', 'seclint']);
  picker.sync({ demo: true });
  assert.equal(picker.snapshot().rows.some((r) => r.role === 'pam'), false, 'a demo shows every Team role, not the Assistant');
  picker.sync({ demo: false, task: true });
  assert.deepEqual(picker.snapshot().rows.map((r) => [r.role, r.label]), [['pam', 'Assistant']]);
  assert.deepEqual(picker.selection({ task: true }), { models: {} }, 'Automatic sends no model');
});

test('the Agents drawer lists the Assistant once, as "Assistant (task chats)", built in and no gate', () => {
  const doc = parseAgents({ roles: AGENTS.map((a) => ({ ...a, keywords: [], prompt: { source: 'builtin', text: 'x' } })) });
  const rows = doc.roles.filter((r) => r.id === 'pam');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].name, rows[0].inText, rows[0].builtin, rows[0].gate], ['Assistant (task chats)', 'the Assistant', true, false]);
  assert.equal(roleView(rows[0]).kind, '', 'no Team kind beside it');
});

test('a cleanup warning survives the next project poll after removal', async () => {
  const cleanupWarning = 'Removed from the list. Some private files may remain.';
  const { nav } = navHarness(DOC, { routes: {
    '/api/projects/tasks/chats/remove': () => json(200, { ok: true, cleanupWarning }),
  } });
  await nav.refresh();
  nav.view.act.row('remove', 'chat', { project: TASKS_ID, chat: 't1' });
  await nav.dialog.submit();
  assert.equal(nav.dialog.snapshot().open, false);
  assert.equal(nav.view.snapshot().status.text, cleanupWarning);
  await nav.refresh();
  assert.equal(nav.view.snapshot().status.text, cleanupWarning);
});
