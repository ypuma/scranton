import './docker-model-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { releaseRunLease } from '../../src/core/run-lease.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

function fixture(t) {
  const root = path.resolve('.scratch/multiproject-backend'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function setup(t, cap = 2, seed) {
  const dir = fixture(t), dataDir = path.join(dir, 'data'), workspace = path.join(dir, 'ws'); fs.mkdirSync(workspace);
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Project', workspace });
  const chats = [registry.createChat(project.id), registry.createChat(project.id), registry.createChat(project.id)];
  const children = [];
  seed?.(registry, project, chats);
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, maxConcurrentRuns: cap, control: { auth: { close() {} }, runner(_exe, args, opts) {
    const hive = args[args.indexOf('--hive') + 1];
    const context = args[args.indexOf('--thread-context') + 1];
    assert.equal(JSON.parse(fs.readFileSync(context, 'utf8')).v, 3, 'thread file exists before spawn');
    const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, args, hive, opts });
    child.finish = () => { releaseRunLease(hive, opts.env.SCRANTON_RUN_LEASE); child.emit('close', 0); };
    children.push(child); return child;
  } } });
  t.after(async () => { for (const c of children) c.finish(); await server.close(); });
  const route = (i, suffix) => `/api/projects/${project.id}/chats/${chats[i].id}${suffix}`;
  const req = async (url, body, headers = {}) => {
    const res = await fetch(server.url + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, value: await res.json() };
  };
  return { dir, registry, project, chats, server, children, route, req };
}
test('two chats run concurrently; cap 429, same chat 409, running removals refused', async (t) => {
  const { project, chats, children, route, req } = await setup(t);
  assert.equal((await req(route(0, '/runs'), { request: 'first' })).status, 202);
  assert.equal((await req(route(0, '/runs'), { request: 'again' })).status, 409);
  assert.equal((await req(route(1, '/runs'), { request: 'second' })).status, 202);
  assert.equal(children.length, 2);
  assert.equal((await req(route(2, '/runs'), { request: 'over cap' })).status, 429);
  assert.equal((await req(`/api/projects/${project.id}/chats/remove`, { id: chats[0].id })).status, 409);
  assert.equal((await req('/api/projects/remove', { id: project.id })).status, 409);
  assert.equal((await req('/api/control')).value.running, 2);
  children[0].finish();
  assert.equal((await req(route(2, '/runs'), { request: 'slot released' })).status, 202);
});
test('aggregate human count, aliases, fixed workspace and registry discovery', async (t) => {
  const { chats, children, route, req } = await setup(t);
  assert.equal((await req('/api/projects', undefined, { 'X-Scranton-Client': '' })).status, 403);
  assert.equal((await req('/api/projects', undefined, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await req(route(0, '/runs'), { request: 'x', workspace: path.resolve('elsewhere') })).status, 400);
  await req(route(0, '/runs'), { request: 'human' });
  const runId = children[0].opts.env.SCRANTON_RUN_ID;
  fs.writeFileSync(path.join(chats[0].hiveDir, 'events.jsonl'), JSON.stringify({ type: 'hitl_request', runId, seq: 2, options: ['abort'], reason: 'help' }) + '\n');
  const control = (await req('/api/control')).value;
  assert.equal(control.running, 1); assert.equal(control.pendingHuman, 1);
  assert.equal(control.chats[0].pendingHuman.reason, 'help');
  assert.equal((await req('/api/state')).status, 200);
  const projects = (await req('/api/projects')).value;
  assert.equal(projects.mode, 'registry'); assert.equal(projects.projects[0].chats[0].title, 'human');
  assert.equal(projects.projects[0].chats[0].status, 'needs_human');
});
test('run list and archived replay are bounded and thread context reaches spawned argv', async (t) => {
  const { chats, children, route, req } = await setup(t);
  const hive = chats[0].hiveDir, archive = path.join(hive, 'runs', 'previous'); fs.mkdirSync(archive, { recursive: true });
  const events = [{ v: 1, type: 'run_started', runId: 'previous', seq: 1, request: 'prior goal', ts: '2026-01-01' }, { type: 'run_finished', runId: 'previous', seq: 2, status: 'success', summary: 'prior outcome', ts: '2026-01-02' }];
  fs.writeFileSync(path.join(archive, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  assert.deepEqual((await req(route(0, '/runs/previous/events'))).value.events, events);
  assert.equal((await req(route(0, '/runs'))).value.runs[0].current, false);
  await req(route(0, '/runs'), { request: 'follow up' });
  const args = children[0].args;
  const context = JSON.parse(fs.readFileSync(args[args.indexOf('--thread-context') + 1], 'utf8'));
  assert.match(context.text, /prior goal/); assert.match(context.text, /prior outcome/);
  fs.writeFileSync(path.join(archive, 'events.jsonl'), ' '.repeat(20 * 1024 * 1024 + 1));
  assert.equal((await req(route(0, '/runs/previous/events'))).status, 413);
});
test('SSE is isolated between chat hives', async (t) => {
  const { chats, route, server } = await setup(t);
  for (const [i, chat] of chats.entries()) {
    fs.mkdirSync(chat.hiveDir, { recursive: true });
    fs.writeFileSync(path.join(chat.hiveDir, 'events.jsonl'), JSON.stringify({ seq: 1, runId: `chat-${i}`, type: 'log', message: `only-${i}` }) + '\n');
  }
  const streams = [0, 1].map((i) => new Promise((resolve, reject) => {
    const request = http.get(server.url + route(i, '/events'), { headers: { 'X-Scranton-Client': '1' } }, (response) => {
      let text = ''; response.on('data', (chunk) => { text += chunk; if (text.includes('data:')) resolve({ request, response, text }); });
    }); request.on('error', reject); t.after(() => request.destroy());
  }));
  const [a, b] = await Promise.all(streams);
  assert.match(a.text, /only-0/); assert.doesNotMatch(a.text, /only-1/);
  assert.match(b.text, /only-1/); assert.doesNotMatch(b.text, /only-0/);
  a.request.destroy(); b.request.destroy();
});
test('single mode exposes default scoped routes without changing legacy routes', async (t) => {
  const dir = fixture(t), hive = path.join(dir, 'hive'); fs.mkdirSync(hive);
  fs.writeFileSync(path.join(hive, 'state.json'), '{"v":1,"status":"idle"}');
  const server = await startVisualizerServer({ hiveDir: hive, publicDir: dir, port: 0 }); t.after(() => server.close());
  const get = async (route) => (await fetch(server.url + route, { headers: { 'X-Scranton-Client': '1' } })).json();
  assert.deepEqual(await get('/api/state'), await get('/api/projects/default/chats/default/state'));
  assert.equal((await get('/api/projects')).mode, 'single');
  const res = await fetch(server.url + '/api/projects', { method: 'POST', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' }, body: '{"name":"No"}' });
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'single_mode');
});

test('thoughts route: the saved thinking of a run, after a sequence number; 404 for a run that kept none', async (t) => {
  const dir = fixture(t), hive = path.join(dir, 'hive'); fs.mkdirSync(hive);
  fs.writeFileSync(path.join(hive, 'state.json'), '{"v":1,"status":"finished","runId":"r1"}');
  const line = (n, text) => JSON.stringify({ v: 1, n, ts: '2026-11-16T10:00:00Z', runId: 'r1', instanceId: 'dwight-m1', agent: 'dwight', kind: 'reasoning', text, cut: false });
  fs.writeFileSync(path.join(hive, 'thoughts.jsonl'), `${line(1, 'first')}\n${line(2, 'second')}\nnot json\n`);
  const server = await startVisualizerServer({ hiveDir: hive, publicDir: dir, port: 0 }); t.after(() => server.close());
  const get = (route) => fetch(server.url + route, { headers: { 'X-Scranton-Client': '1' } });
  const base = '/api/projects/default/chats/default/runs';
  const all = await (await get(`${base}/r1/thoughts`)).json();
  assert.deepEqual([all.runId, all.next, all.thoughts.map((x) => x.text)], ['r1', 2, ['first', 'second']]);
  assert.deepEqual((await (await get(`${base}/r1/thoughts?after=1`)).json()).thoughts.map((x) => x.n), [2]);
  assert.equal((await get(`${base}/r0/thoughts`)).status, 404);
  assert.equal((await get(`${base}/r1/thoughts?after=x`)).status, 400);
});

test('each aggregate reads each chat once and one scope directory cannot cause a second project list', async t => {
  const { project, registry, req, dir } = await setup(t);
  const other = registry.addProject({ name: 'Other', workspace: path.join(dir, 'other'), create: true });
  const task = registry.createChat('tasks');
  registry.createChat(other.id);
  const read = fs.readFileSync, opened = new Map(), now = Date.now;
  let skew = 0;
  t.mock.method(Date, 'now', () => now() + skew);
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (['chat.json', 'projects.json'].includes(path.basename(String(file)))) opened.set(file, (opened.get(file) ?? 0) + 1);
    return read(file, ...args);
  });
  for (const route of ['/api/projects', '/api/control', '/api/app/busy']) {
    opened.clear();
    skew += 1200;
    const { status, value } = await req(route);
    assert.equal(status, 200);
    assert.equal(value.running, 0);
    if (value.projects) {
      assert.deepEqual(value.projects.map(item => item.id), [project.id, other.id]);
      assert.equal(value.tasks.chats[0].id, task.id);
    }
    assert.equal(opened.size, 6);
    assert.deepEqual([...opened.values()], Array(6).fill(1), route);
  }
});

test('a chat that loses its custom-hive metadata during a live run still occupies one desktop slot', async t => {
  const { project, registry, req, route, dir, children } = await setup(t, 1);
  const chat = registry.createChat(project.id, { hiveDir: path.join(dir, 'imported-hive') });
  const launch = '/api/projects/' + project.id + '/chats/' + chat.id + '/runs';
  assert.equal((await req(launch, { request: 'keep running' })).status, 202);
  assert.equal((await req('/api/app/busy')).value.running, 1);
  fs.writeFileSync(path.join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'chat.json'), 'broken');
  for (const api of ['/api/app/busy', '/api/projects', '/api/control']) {
    const { value, status } = await req(api);
    assert.equal(status, 200);
    assert.equal(value.running, 1, api);
    if (value.projects) assert.equal(value.projects[0].chats.find(c => c.id === chat.id).status, 'error');
  }
  assert.equal((await req(route(0, '/runs'), { request: 'new work' })).status, 429);
  assert.equal(children.length, 1);
  children[0].finish();
  assert.equal((await req('/api/app/busy')).value.running, 0);
});

test('a removed project does not turn a concurrent listing of other projects into a 404', async t => {
  const { registry, req, dir, project } = await setup(t);
  registry.addProject({ name: 'Other', workspace: path.join(dir, 'other'), create: true });
  const file = path.join(registry.dataDir, 'projects.json');
  const read = fs.readFileSync;
  let retired = false;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    const contents = read(target, ...args);
    if (target === file && !retired) {
      retired = true;
      fs.writeFileSync(file, JSON.stringify({ v: 1, projects: [project] }));
    }
    return contents;
  });
  const observed = await req('/api/projects');
  assert.equal(observed.status, 200);
  assert.ok(observed.value.projects.some(item => item.id === project.id));
  const later = await req('/api/projects');
  assert.deepEqual(later.value.projects.map(item => item.id), [project.id]);
});

test('summary reads avoid full controller settings, while scoped control sees fresh configuration', async t => {
  const { req, route } = await setup(t);
  const read = fs.readFileSync;
  let config = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.basename(String(file)) === 'scranton.config.json') config++;
    return read(file, ...args);
  });
  const full = await req(route(1, '/control'));
  assert.ok(full.value.defaults.agents.length);
  assert.ok(config > 0);
  config = 0;
  await req('/api/projects');
  await req('/api/app/busy');
  assert.equal(config, 0);
});

test('the project list reads a Pipeline run once and keeps an approval visible without a child', async t => {
  const { req, project, registry } = await setup(t, 1);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const dir = path.join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline', 'runs', '12345678');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'status.json');
  const save = status => fs.writeFileSync(file, JSON.stringify({ schema: 1, run_id: '12345678', status, created_at: chat.createdAt }));
  save('awaiting_approval');
  const open = fs.openSync;
  let count = 0;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file) count++;
    return open(name, ...args);
  });
  const status = async () => (await req('/api/projects')).value.projects[0].chats.find(c => c.id === chat.id).status;
  assert.equal(await status(), 'needs_human');
  assert.equal(count, 1);
  assert.deepEqual((await req('/api/app/busy')).value, { running: 0, waitingForHuman: 1 });
  save('succeeded');
  assert.equal(await status(), 'done');
  assert.deepEqual((await req('/api/app/busy')).value, { running: 0, waitingForHuman: 0 });
});

test('513 archived Team runs need no content reads on an unchanged sidebar refresh, then one run refreshes', async t => {
  const { chats, req } = await setup(t);
  const runs = path.join(chats[0].hiveDir, 'runs');
  let file;
  for (let i = 0; i < 513; i++) {
    const runId = 'r' + String(i).padStart(3, '0');
    const dir = path.join(runs, runId);
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'run_started', runId, seq: 1, ts: runId, request: 'Private request' }) + '\n');
  }
  const touched = new Set(), open = fs.openSync;
  t.mock.method(fs, 'openSync', function (target, ...args) {
    if (String(target).startsWith(runs + path.sep)) touched.add(path.join(runs, path.relative(runs, target).split(path.sep)[0]));
    return open(target, ...args);
  });
  const first = await req('/api/projects');
  assert.equal(first.status, 200);
  assert.equal(first.value.projects[0].chats[0].runs, 513);
  assert.equal(touched.size, 513);
  touched.clear();
  assert.deepEqual(await req('/api/projects'), first);
  assert.equal(touched.size, 0);
  fs.appendFileSync(file, JSON.stringify({ type: 'run_finished', runId: 'r512', seq: 2, ts: 'later', status: 'failed' }) + '\n');
  const refreshed = (await req('/api/projects')).value.projects[0].chats[0];
  assert.equal(refreshed.status, 'failed');
  assert.equal(refreshed.updatedAt, 'later');
  assert.deepEqual([...touched], [path.dirname(file)]);
  assert.doesNotMatch(JSON.stringify(refreshed), /Private request/);
});

test('a start waiting for the registry survives idle controller cleanup and launches once', { timeout: 10000 }, async t => {
  const { registry, req, route, children } = await setup(t, 1);
  const marker = path.join(registry.dataDir, '.registry-lock');
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  const timer = setTimeout(() => fs.unlinkSync(marker), 1400);
  t.after(() => clearTimeout(timer));
  const result = await req(route(0, '/runs'), { request: 'start when unlocked' });
  assert.equal(result.status, 202, JSON.stringify(result.value));
  assert.equal(children.length, 1);
  assert.equal((await req('/api/app/busy')).value.running, 1);
});

test('queued starts at capacity recheck admission under the registry lock', async t => {
  const { registry, req, route, children } = await setup(t, 1);
  const marker = path.join(registry.dataDir, '.registry-lock');
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  const start = i => req(route(i, '/runs'), { request: 'start when unlocked' });
  const held = [start(0), start(1)];
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(children.length, 0);
  fs.unlinkSync(marker);
  assert.deepEqual((await Promise.all(held)).map(r => r.status).sort(), [202, 429]);
  assert.equal(children.length, 1);
  assert.equal((await req('/api/app/busy')).value.running, 1);
});

test('polling an individual chat after the sweep interval does not rescan all siblings', async t => {
  const { req, route } = await setup(t);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 2000);
  const files = t.mock.method(fs, 'readFileSync');
  assert.equal((await req(route(2, '/control'))).status, 200);
  assert.equal(files.mock.calls.filter(({ arguments: [target] }) => String(target).endsWith('chat.json')).length, 1);
});

for (const endpoint of ['/api/projects', '/api/control', '/api/app/busy']) {
  test(endpoint + ' yields to the event loop during a registry sweep', async t => {
    const { registry, chats, req } = await setup(t);
    const dir = path.dirname(path.dirname(chats[0].hiveDir));
    for (let i = 0; i < 80; i++) {
      const id = 'filler-' + i, target = path.join(dir, id);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'chat.json'), JSON.stringify({ ...chats[0], hiveDir: path.join(target, 'hive'), id }));
    }
    const seen = new Set(), firstTurn = new Set(), read = fs.readFileSync;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let yielded = false;
    t.mock.method(fs, 'readFileSync', function (target, ...args) {
      if (String(target).startsWith(dir) && String(target).endsWith('chat.json')) {
        if (!seen.size) setImmediate(() => { yielded = true; });
        if (!yielded) firstTurn.add(target);
        seen.add(target);
        Atomics.wait(wait, 0, 0, 0.35);
      }
      return read(target, ...args);
    });
    const result = await req(endpoint);
    assert.equal(result.status, 200);
    assert.equal(seen.size, 83);
    assert.ok(firstTurn.size < seen.size, 'Read all ' + seen.size + ' chats before servicing the event loop');
    assert.equal(registry.listProjects().length, 1);
  });
}

test('a concurrent rename cannot be lost in a sidebar refresh that is still reading history', async t => {
  const { project, chats, req } = await setup(t);
  const archive = path.join(chats[2].hiveDir, 'runs');
  for (let i = 0; i < 72; i++) fs.mkdirSync(path.join(archive, 'run-' + i), { recursive: true });
  const stat = fs.statSync, wait = new Int32Array(new SharedArrayBuffer(4));
  let renamed = null, completed = false, progressed = false;
  t.mock.method(fs, 'statSync', function (target, ...args) {
    if (String(target).startsWith(archive) && target.endsWith('events.jsonl')) {
      renamed ??= req('/api/projects/' + project.id + '/chats/rename', { id: chats[0].id, title: 'Edited while loading' })
        .then(result => { completed = true; return result; });
      if (completed) progressed = true;
      Atomics.wait(wait, 0, 0, 0.6);
    }
    return stat(target, ...args);
  });
  const result = await req('/api/projects');
  assert.equal((await renamed).status, 200);
  assert.ok(progressed, 'The edit was blocked by the scan');
  assert.equal(result.value.projects[0].chats[0].title, 'Edited while loading');
  assert.deepEqual(result.value, (await req('/api/projects')).value);
});

test('a damaged Pipeline status affects only that sidebar entry but blocks starting, removal and the update guard', async t => {
  const update = process.env.SCRANTON_DESKTOP_UPDATE_GUARD;
  process.env.SCRANTON_DESKTOP_UPDATE_GUARD = 'fixture';
  t.after(() => {
    if (update === undefined) delete process.env.SCRANTON_DESKTOP_UPDATE_GUARD;
    else process.env.SCRANTON_DESKTOP_UPDATE_GUARD = update;
  });
  const { registry, project, req, route, children } = await setup(t);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const parent = path.join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline', 'runs', '12345678');
  fs.mkdirSync(parent, { recursive: true });
  for (const damaged of ['{', 'null', '[]', '{}', '{"run_id":"12345678","status":"invalid"}']) {
    fs.writeFileSync(path.join(parent, 'status.json'), damaged);
    const result = await req('/api/projects');
    assert.equal(result.status, 200);
    const list = result.value.projects[0].chats;
    assert.equal(list.length, 4);
    assert.deepEqual(list.filter(c => c.status !== 'idle').map(c => [c.id, c.engine, c.status]), [[chat.id, 'pipeline', 'error']]);
    assert.equal((await req('/api/app/busy', undefined, { 'x-scranton-update-guard': 'fixture' })).status, 409);
    assert.equal((await req('/api/projects/' + project.id + '/chats/' + chat.id + '/runs', { request: 'Test' })).status, 409);
    assert.equal((await req('/api/projects/' + project.id + '/chats/remove', { id: chat.id })).status, 409);
  }
  assert.equal(children.length, 0);
  assert.equal((await req(route(0, '/runs'), { request: 'Start in a healthy sibling' })).status, 202);
});

test('cancelling discovery cannot postpone recovery of the remaining leases until the next interval', async t => {
  const { chats, project, req, server } = await setup(t, 1);
  const dir = path.dirname(path.dirname(chats[0].hiveDir));
  for (let i = 0; i < 80; i++) {
    const id = 'fixture-' + String(i).padStart(2, '0'), target = path.join(dir, id);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'chat.json'), JSON.stringify({ ...chats[0], hiveDir: path.join(target, 'hive'), id }));
    if (i !== 79) continue;
    const owner = path.join(target, 'hive/control');
    fs.mkdirSync(owner, { recursive: true });
    fs.writeFileSync(path.join(owner, 'owner.json'), JSON.stringify({ v: 1, runId: id, token: 'old', mode: 'undo' }));
    fs.writeFileSync(path.join(owner, 'heartbeat.json'), JSON.stringify({ v: 1, runId: id, at: new Date().toISOString(), pid: 2147483647 }));
  }
  const clock = Date.now() + 2000, wait = new Int32Array(new SharedArrayBuffer(4));
  t.mock.method(Date, 'now', () => clock);
  const read = fs.readFileSync;
  let observed = 0, cancellation;
  t.mock.method(fs, 'readFileSync', function (target, ...args) {
    if (String(target).startsWith(dir) && String(target).endsWith('chat.json')) {
      if (++observed === 2) setImmediate(() => cancellation.destroy());
      Atomics.wait(wait, 0, 0, 0.6);
    }
    return read(target, ...args);
  });
  await new Promise(resolve => {
    cancellation = http.get(server.url + '/api/projects', { headers: { 'X-Scranton-Client': '1' } }, res => { res.resume(); resolve(); });
    cancellation.once('error', resolve);
  });
  assert.ok(observed < 80, 'fixture did not cancel before the final chat');
  const next = await req('/api/app/busy');
  assert.equal(next.status, 200);
  assert.equal(next.value.running, 0);
  assert.equal(fs.existsSync(path.join(dir, 'fixture-79/hive/control/owner.json')), false);
  assert.equal((await req('/api/projects/' + project.id + '/chats/' + chats[0].id + '/runs', { request: 'Run after recovery' })).status, 202);
});

test('advisory reads reuse terminal Pipeline envelopes while guarded reads and pending decisions stay fresh', async t => {
  const update = process.env.SCRANTON_DESKTOP_UPDATE_GUARD;
  process.env.SCRANTON_DESKTOP_UPDATE_GUARD = 'fixture';
  t.after(() => {
    if (update === undefined) delete process.env.SCRANTON_DESKTOP_UPDATE_GUARD;
    else process.env.SCRANTON_DESKTOP_UPDATE_GUARD = update;
  });
  const { registry, project, req } = await setup(t);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const root = path.join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline', 'runs');
  function publish(id, status) {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const data = { run_id: id, status, schema: 1, created_at: id, updated_at: 'updated-' + id, task: 'Private task ' + id };
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(data));
  }
  for (const id of ['00000001', '00000002', '00000003']) publish(id, 'succeeded');
  const open = fs.openSync;
  const opened = [];
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (String(file).startsWith(root) && file.endsWith('status.json')) opened.push(path.basename(path.dirname(file)));
    return open(file, ...args);
  });
  const first = await req('/api/projects');
  assert.equal(first.status, 200);
  assert.equal(opened.length, 3);
  assert.doesNotMatch(JSON.stringify(first), /Private task/);
  opened.length = 0;
  assert.deepEqual(await req('/api/projects'), first);
  assert.equal((await req('/api/control')).value.chats.length, 0);
  assert.deepEqual((await req('/api/app/busy')).value, { running: 0, waitingForHuman: 0 });
  assert.deepEqual(opened, []);
  publish('00000003', 'awaiting_approval');
  assert.equal((await req('/api/projects')).value.projects[0].chats.at(-1).status, 'needs_human');
  assert.deepEqual(opened, ['00000003']);
  const active = (await req('/api/control')).value.chats[0];
  assert.equal(active.pendingHuman.runId, '00000003');
  assert.equal(active.last.task, 'Private task 00000003');
  assert.deepEqual(opened, ['00000003', '00000003']);
  opened.length = 0;
  assert.deepEqual((await req('/api/app/busy', undefined, { 'x-scranton-update-guard': 'fixture' })).value, { running: 0, waitingForHuman: 1 });
  assert.deepEqual(opened.sort(), ['00000001', '00000002', '00000003']);
  publish('00000003', 'succeeded');
  assert.deepEqual((await req('/api/app/busy')).value, { running: 0, waitingForHuman: 0 });
  opened.length = 0;
  assert.equal((await req('/api/projects/' + project.id + '/chats/' + chat.id + '/pipeline')).status, 200);
  assert.deepEqual(opened.sort(), ['00000001', '00000002', '00000003']);
  assert.deepEqual(await req('/api/projects'), first);
});

function slowInventory(t, registry, project, chat, n) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const folder = path.join(registry.dataDir, 'projects', project.id, 'chats');
  const hives = [];
  for (let i = 0; i < n; i++) {
    const id = 'zz-' + String(i).padStart(3, '0'), hiveDir = path.join(folder, id, 'hive');
    fs.mkdirSync(path.join(folder, id));
    fs.writeFileSync(path.join(folder, id, 'chat.json'), JSON.stringify({ ...chat, id, hiveDir }));
    hives.push(hiveDir);
  }
  const read = fs.readFileSync;
  let opens = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).startsWith(path.join(folder, 'zz-')) && file.endsWith('chat.json')) {
      opens++;
      Atomics.wait(wait, 0, 0, 0.75);
    }
    return read(file, ...args);
  });
  return { hives, opens: () => opens };
}

test('the first start waits for discovery of abandoned slots in a registry served in slices', async t => {
  const { route, req, children } = await setup(t, 1, (registry, project, chats) => {
    const { hives } = slowInventory(t, registry, project, chats[0], 120);
    for (const hive of hives.slice(-4)) {
      fs.mkdirSync(path.join(hive, 'control'), { recursive: true });
      fs.writeFileSync(path.join(hive, 'control', 'owner.json'), JSON.stringify({ v: 1, runId: 'old', token: 'test', mode: 'undo' }));
      fs.writeFileSync(path.join(hive, 'control', 'heartbeat.json'), JSON.stringify({ v: 1, runId: 'old', pid: 2147483647, at: '2021-01-01' }));
    }
  });
  const result = await req(route(0, '/runs'), { request: 'First request' });
  assert.equal(result.status, 202, JSON.stringify(result.value));
  assert.equal(children.length, 1);
});

test('layout reads and writes do not restart an unrelated advisory project listing', async t => {
  const { registry, project, req, chats } = await setup(t);
  const { opens } = slowInventory(t, registry, project, chats[0], 100);
  const listing = req('/api/projects');
  for (let i = 0; i < 50 && opens() < 15; i++) await new Promise(resolve => setTimeout(resolve, 3));
  assert.ok(opens() > 0 && opens() < 100);
  assert.equal((await req('/api/app/layout')).status, 200);
  assert.equal((await req('/api/app/layout', { 'scranton.side': 'changes' })).status, 200);
  assert.equal((await listing).status, 200);
  assert.equal(opens(), 100);
});
