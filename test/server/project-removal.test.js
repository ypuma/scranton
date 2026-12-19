import '../core/isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import threads from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeAllocation } from '../../tools/fake-pipeline-allocation.js';
import { createProjectRegistry } from '../../src/core/projects.js';
import { startVisualizerServer } from '../../src/server/visualizer-server.js';

const creatingLock = (file, dataDir) => String(file).startsWith(join(dataDir, '.registry-lock.'));

async function setup(t, configure = () => {}) {
  const base = resolve('.scratch/registry-removal');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'server-'));
  const dataDir = join(dir, 'data'), workspace = join(dir, 'workspace');
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Test', workspace, create: true });
  const task = registry.createChat('tasks');
  const work = registry.taskWorkspace(task.id);
  fs.writeFileSync(join(workspace, 'keep'), 'safe');
  const env = { SCRANTON_DESKTOP_UPDATE_GUARD: 'fixture', SCRANTON_PIPELINE_WORKSPACE_ROOT: join(dir, 'workspaces') };
  configure(env, project);
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const server = await startVisualizerServer({ dataDir, publicDir: dir, port: 0, control: { auth: { close() {} } } });
  t.after(() => server.close());
  const req = async (url, body, guard = false) => {
    const headers = { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' };
    if (guard) headers['x-scranton-update-guard'] = 'fixture';
    const res = await fetch(server.url + url, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { dir, dataDir, server, registry, project, task, work, req, probe: () => req('/api/app/busy', null, true) };
}

test('restart reservation rejects both removal routes even when the registry is idle', async t => {
  const { project, registry, task, probe, req } = await setup(t);
  assert.equal((await probe()).data.running, 0);
  assert.equal((await req('/api/projects/tasks/chats/remove', { id: task.id })).status, 409);
  assert.equal((await req('/api/projects/remove', { id: project.id, deleteHistory: true })).status, 409);
  assert.deepEqual(registry.getChat('tasks', task.id), task);
  assert.deepEqual(registry.getProject(project.id), project);
});

test('bulk cleanup reports a failure after publication without exposing full paths or inviting a retry', async t => {
  const { project, registry, req, dir } = await setup(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === join(registry.dataDir, 'projects', project.id)) throw Error(dir + ' in use');
    rename(from, to);
  });
  const { status, data } = await req('/api/projects/remove', { id: project.id, deleteHistory: true });
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.match(data.cleanupWarning ?? '', /removed/i);
  assert.ok(!JSON.stringify(data).includes(dir));
  assert.deepEqual((await req('/api/projects')).data.projects, []);
});

test('an accepted task purge drains on shutdown and leaves the registry available', async t => {
  const { task, project, work, req, probe, server } = await setup(t);
  const suspended = new EventEmitter(), started = Promise.withResolvers();
  t.mock.method(threads, 'Worker', class Pending {
    constructor(url) {
      assert.match(url.pathname, /removal-worker\.js$/);
      started.resolve(true);
      return suspended;
    }
  });
  let closed = false;
  const job = req('/api/projects/tasks/chats/remove', { id: task.id }).catch(() => null);
  try {
    assert.equal(await Promise.race([started.promise, job.then(() => false)]), true);
    assert.ok(!fs.existsSync(work));
    assert.deepEqual((await req('/api/projects')).data.tasks.chats, []);
    assert.equal((await probe()).data.running, 1);
    assert.equal((await req('/api/projects/rename', { id: project.id, name: 'New' })).status, 200);
    void server.close().then(() => { closed = true; });
    await delay(50);
    assert.equal(closed, false);
  } finally { suspended.emit('exit', 1); }
  await job;
  await server.close();
  assert.ok(closed);
});

for (const mixed of [true, false]) test('removing a ' + (mixed ? 'mixed' : 'Pipeline') + ' chat keeps its Hive and removes only owned run artifacts', async t => {
  const { dir, dataDir, registry, project, req } = await setup(t);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  if (mixed) registry.updateChat(project.id, chat.id, { engine: 'team' });
  const folder = join(dataDir, 'projects', project.id, 'chats', chat.id);
  const pipeline = join(folder, 'pipeline');
  const run = join(pipeline, 'runs', 'abcd1234'), root = join(dir, 'workspaces');
  fs.mkdirSync(chat.hiveDir, { recursive: true });
  fs.writeFileSync(join(chat.hiveDir, 'keep'), 'keep');
  for (const path of [run, join(pipeline, 'requests'), join(root, 'abcd1234'), join(root, 'next1234')])
    fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(run, 'status.json'), '{"run_id":"next1234","status":"failed"}');
  fs.writeFileSync(join(pipeline, 'requests', 'abcd1234.json.launch.json'), JSON.stringify({ workspaceRoot: root }));
  const proof = join(root, '.scranton-sandbox-allocation-abcd1234.json');
  fs.writeFileSync(proof, '{}');
  fakeAllocation(run, join(root, 'abcd1234'));
  const { data } = await req('/api/projects/' + project.id + '/chats/remove', { id: chat.id });
  assert.deepEqual(data, { ok: true });
  for (const path of [join(folder, 'chat.json'), pipeline, join(root, 'abcd1234'), proof]) assert.ok(!fs.existsSync(path));
  assert.ok(fs.existsSync(join(chat.hiveDir, 'keep')) && fs.existsSync(join(root, 'next1234')));
});

test('a configured Pipeline folder inside a registered workspace cannot delete a user folder', async t => {
  const { registry, project, req } = await setup(t, (env, p) => { env.SCRANTON_PIPELINE_WORKSPACE_ROOT = p.workspace; });
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const pipeline = join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline');
  const folder = join(project.workspace, 'abcd1234');
  fs.mkdirSync(folder);
  fs.mkdirSync(join(pipeline, 'runs', 'abcd1234'), { recursive: true });
  fs.mkdirSync(join(pipeline, 'requests'));
  fs.writeFileSync(join(pipeline, 'runs', 'abcd1234', 'status.json'), '{"status":"failed"}');
  fs.writeFileSync(join(pipeline, 'requests', 'abcd1234.json.launch.json'), JSON.stringify({ workspaceRoot: project.workspace }));
  assert.equal((await req('/api/projects/remove', { id: project.id, deleteHistory: true })).status, 409);
  assert.ok(fs.existsSync(folder));
  assert.deepEqual(registry.getChat(project.id, chat.id), chat);
});

test('a failed launch without a status never owns a pre-existing directory with the same run ID', async t => {
  const { dir, registry, project, req } = await setup(t);
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const requests = join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline', 'requests');
  const workspaceRoot = join(dir, 'workspaces');
  fs.mkdirSync(requests, { recursive: true });
  fs.mkdirSync(join(workspaceRoot, 'abcd1234'), { recursive: true });
  fs.writeFileSync(join(workspaceRoot, 'abcd1234', 'keep'), 'safe');
  fs.writeFileSync(join(requests, 'abcd1234.json.launch.json'), JSON.stringify({ workspaceRoot }));
  fs.writeFileSync(join(requests, 'abcd1234.error.json'), '{"code":2,"message":"Workspace already exists"}');
  const result = await req('/api/projects/' + project.id + '/chats/remove', { id: chat.id });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(fs.readFileSync(join(workspaceRoot, 'abcd1234', 'keep'), 'utf8'), 'safe');
});

function pipelineCase(fixture, root) {
  const { registry, project } = fixture;
  const chat = registry.createChat(project.id, { engine: 'pipeline' });
  const dir = join(registry.dataDir, 'projects', project.id, 'chats', chat.id, 'pipeline');
  const workspace = join(root, 'abcd1234');
  const status = join(dir, 'runs', 'abcd1234', 'status.json');
  const launch = join(dir, 'requests', 'abcd1234.json.launch.json');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(join(dir, 'requests'), { recursive: true });
  fs.mkdirSync(join(dir, 'runs', 'abcd1234'), { recursive: true });
  fs.writeFileSync(status, '{"status":"succeeded"}');
  fs.writeFileSync(launch, JSON.stringify({ workspaceRoot: root }));
  const main = fakeAllocation(join(status, '..'), workspace);
  return { chat, workspace, status, launch, main };
}

for (const change of ['status', 'lease', 'new run', 'workspace', 'launch']) test('a change before the deletion lock blocks publication: ' + change, async t => {
  const f = await setup(t);
  const { chat, workspace, status, launch } = pipelineCase(f, join(f.dir, 'workspaces'));
  const open = fs.openSync;
  let entered = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (!entered && creatingLock(file, f.dataDir)) {
      entered = true;
      if (change === 'status') {
        const original = fs.statSync(status);
        fs.writeFileSync(status, '{"status":"suspended"}');
        fs.utimesSync(status, original.atime, original.mtime);
      } else if (change === 'lease') {
        fs.mkdirSync(join(chat.hiveDir, 'control'), { recursive: true });
        fs.writeFileSync(join(chat.hiveDir, 'control', 'owner.json'), '{"v":1,"runId":"other","token":"owner"}');
      } else if (change === 'new run') {
        const newer = join(status, '..', '..', 'next1234');
        fs.mkdirSync(newer);
        fs.writeFileSync(join(newer, 'status.json'), '{"status":"running"}');
      } else if (change === 'launch') {
        fs.writeFileSync(launch, JSON.stringify({ workspaceRoot: join(f.dir, 'moved') }));
      } else {
        fs.renameSync(workspace, workspace + '-moved');
        fs.mkdirSync(workspace);
        fs.writeFileSync(join(workspace, 'replacement'), 'keep');
      }
    }
    return fd;
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(entered, true);
  assert.equal(result.status, 409);
  assert.ok(fs.existsSync(workspace));
  assert.deepEqual(f.registry.getChat(f.project.id, chat.id), chat);
});

test('a replaced private workspace after unlock survives the real cleanup worker', async t => {
  const f = await setup(t, env => { delete env.SCRANTON_PIPELINE_WORKSPACE_ROOT; });
  const { workspace } = pipelineCase(f, join(f.dataDir, 'pipeline-workspaces'));
  const unlink = fs.unlinkSync;
  let replaced = false;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (file === join(f.dataDir, '.registry-lock') && fs.existsSync(workspace)) {
      fs.renameSync(workspace, workspace + '-moved');
      fs.mkdirSync(workspace);
      fs.writeFileSync(join(workspace, 'replacement'), 'keep');
      replaced = true;
    }
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(replaced, true);
  assert.equal(result.status, 200);
  assert.match(result.data.cleanupWarning ?? '', /removed/i);
  assert.equal(fs.readFileSync(join(workspace, 'replacement'), 'utf8'), 'keep');
});

for (const change of ['folder', 'marker', 'proof', 'legacy', 'unrelated']) test('removal preserves a prior or unverified Pipeline ' + change, async t => {
  const f = await setup(t);
  const { chat, workspace, main } = pipelineCase(f, join(f.dir, 'workspaces'));
  if (change === 'folder') {
    fs.renameSync(workspace, workspace + '-earlier');
    fs.mkdirSync(workspace);
    fs.writeFileSync(join(workspace, 'replacement'), 'keep');
  } else if (change === 'legacy') {
    fs.unlinkSync(main.receipt);
  } else if (change === 'unrelated') {
    const allocation = JSON.parse(fs.readFileSync(main.receipt));
    allocation.run = 'other001';
    fs.writeFileSync(main.receipt, JSON.stringify(allocation));
  } else fs.writeFileSync(change === 'marker' ? main.marker : main.sibling, 'not ours');
  const result = await f.req('/api/projects/' + f.project.id + '/chats/remove', { id: chat.id });
  assert.equal(result.status, 200);
  assert.match(result.data.cleanupWarning ?? '', /workspace/i);
  assert.ok(fs.existsSync(workspace));
  assert.ok(fs.existsSync(main.sibling));
  if (change === 'folder') assert.equal(fs.readFileSync(join(workspace, 'replacement'), 'utf8'), 'keep');
});

test('removal accounts for proven auxiliary copies without touching other siblings', async t => {
  const f = await setup(t);
  const root = join(f.dir, 'workspaces');
  const { workspace, status } = pipelineCase(f, root);
  const targets = [];
  for (const slot of ['probe', 'l1-0', 'l1-1']) {
    const dir = workspace + '-' + slot;
    fs.mkdirSync(dir);
    const copy = fakeAllocation(join(status, '..'), dir, slot);
    targets.push(dir, copy.sibling);
  }
  fs.mkdirSync(workspace + '-l2-0');
  fs.writeFileSync(join(workspace + '-l2-0', 'mine'), 'keep');
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.deepEqual(result.data, { ok: true });
  for (const target of [workspace, ...targets]) assert.ok(!fs.existsSync(target));
  assert.equal(fs.readFileSync(join(workspace + '-l2-0', 'mine'), 'utf8'), 'keep');
});

for (const stage of ['detached', 'removed', 'partial', 'unrelated', 'replaced', 'no-proof', 'invalid']) {
  test('removing a chat after interrupted Pipeline cleanup at ' + stage, async t => {
    const f = await setup(t);
    const base = join(f.dir, 'workspaces');
    const { workspace, status, chat } = pipelineCase(f, base);
    const aux = workspace + '-probe';
    fs.mkdirSync(aux);
    const copy = fakeAllocation(join(status, '..'), aux, 'probe', { proof: stage !== 'no-proof' });
    const data = JSON.parse(fs.readFileSync(copy.receipt));
    const other = join(base, '.scranton-removed-' + data.nonce);
    fs.renameSync(aux, other);
    if (stage === 'unrelated') {
      fs.renameSync(other, other + '-original');
      fs.mkdirSync(other);
      fs.writeFileSync(join(other, 'keep'), 'mine');
    } else if (stage === 'removed') fs.rmSync(other, { recursive: true });
    else if (stage === 'replaced') {
      fs.mkdirSync(aux);
      fs.writeFileSync(join(aux, 'keep'), 'mine');
    } else if (stage === 'invalid') {
      data.nonce = '../' + data.nonce;
      fs.writeFileSync(copy.receipt, JSON.stringify(data));
    } else if (stage !== 'detached') fs.unlinkSync(join(other, '.scranton-sandbox-owned'));
    const result = await f.req('/api/projects/' + f.project.id + '/chats/remove', { id: chat.id });
    assert.equal(result.status, 200);
    if (['replaced', 'unrelated', 'invalid'].includes(stage)) {
      assert.match(result.data.cleanupWarning ?? '', /workspace/i);
      if (stage === 'replaced') assert.equal(fs.readFileSync(join(aux, 'keep'), 'utf8'), 'mine');
      if (stage === 'unrelated') assert.equal(fs.readFileSync(join(other, 'keep'), 'utf8'), 'mine');
    } else assert.deepEqual(result.data, { ok: true });
    assert.equal(fs.existsSync(other), ['unrelated', 'invalid'].includes(stage));
    assert.equal(fs.existsSync(copy.sibling), ['unrelated', 'invalid', 'replaced'].includes(stage));
    assert.ok(!fs.existsSync(workspace));
  });
}

for (const change of ['marker', 'proof', 'parent', 'metadata']) test('private cleanup worker refuses a late change to ' + change, async t => {
  const f = await setup(t, env => { delete env.SCRANTON_PIPELINE_WORKSPACE_ROOT; });
  const base = join(f.dataDir, 'pipeline-workspaces');
  const { workspace, main } = pipelineCase(f, base);
  fs.writeFileSync(join(workspace, 'keep'), 'safe');
  const unlink = fs.unlinkSync, rename = fs.renameSync;
  let changed = false;
  if (change === 'metadata') t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === join(f.dataDir, 'projects', f.project.id)) {
      changed = true;
      throw Error('In use');
    }
    return rename(from, to);
  });
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (file !== join(f.dataDir, '.registry-lock') || changed) return;
    if (change === 'parent') {
      rename(base, base + '-moved');
      fs.symlinkSync(base + '-moved', base, 'junction');
    } else fs.writeFileSync(change === 'marker' ? main.marker : main.sibling, 'unverified');
    changed = true;
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(changed, true);
  assert.equal(result.status, 200);
  assert.match(result.data.cleanupWarning ?? '', /removed/i);
  assert.equal(fs.readFileSync(join(workspace, 'keep'), 'utf8'), 'safe');
  assert.ok(fs.existsSync(main.sibling));
});

test('a change inside a private workspace leaves its ownership intact', async t => {
  const f = await setup(t);
  const { workspace } = pipelineCase(f, join(f.dir, 'workspaces'));
  const open = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (!changed && creatingLock(file, f.dataDir)) {
      changed = true;
      fs.writeFileSync(join(workspace, '.DS_Store'), 'view');
    }
    return fd;
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.ok(changed);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { ok: true });
  assert.ok(!fs.existsSync(workspace));
});

test('a failed isolation rename leaves a receipt and does not strand a verified Pipeline workspace', async t => {
  const f = await setup(t, env => { delete env.SCRANTON_PIPELINE_WORKSPACE_ROOT; });
  const { workspace, main, chat } = pipelineCase(f, join(f.dataDir, 'pipeline-workspaces'));
  const previous = process.env.SCRANTON_ISOLATION_ROOT;
  const root = process.env.SCRANTON_ISOLATION_ROOT = join(f.dir, 'isolation');
  t.after(() => {
    if (previous === undefined) delete process.env.SCRANTON_ISOLATION_ROOT;
    else process.env.SCRANTON_ISOLATION_ROOT = previous;
  });
  const token = 'f'.repeat(32), storage = join(root, token);
  const record = JSON.stringify({ v: 1, hiveDir: chat.hiveDir, runId: 'earlier', storage, workspace: f.project.workspace });
  fs.mkdirSync(storage, { recursive: true });
  fs.mkdirSync(join(chat.hiveDir, 'isolation'), { recursive: true });
  fs.writeFileSync(join(storage, '.scranton-isolation.json'), record);
  fs.writeFileSync(join(chat.hiveDir, 'isolation', token + '.json'), record);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === storage) throw Error('in use');
    return rename(from, to);
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(result.status, 200);
  assert.match(result.data.cleanupWarning ?? '', /removed/i);
  assert.ok(fs.existsSync(storage));
  assert.ok(!fs.existsSync(workspace));
  assert.ok(!fs.existsSync(main.sibling));
  assert.equal(fs.readdirSync(join(f.dataDir, '.removals')).length, 1);
});

for (const [change, expected] of [['finder', 200], ['allocation', 409], ['same state', 200],
  ['new state', 409], ['missing chat', 409], ['new chat', 409], ['linked parent', 409], ['changed proof', 409]]) {
  test('commit verifies only relevant metadata even after a late change to ' + change, async t => {
    const f = await setup(t);
    const { workspace, main, status, chat } = pipelineCase(f, join(f.dir, 'workspaces'));
    const file = join(chat.hiveDir, '..', 'chat.json');
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.openSync;
    let changed = false;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = open(target, ...args);
      if (changed || !creatingLock(target, f.dataDir)) return fd;
      changed = true;
      if (change === 'finder') fs.writeFileSync(join(main.receipt, '..', '.DS_Store'), 'view');
      if (change === 'allocation') fs.writeFileSync(join(main.receipt, '..', 'l1-0.json'), '{}');
      if (change === 'same state' || change === 'new state') {
        fs.writeFileSync(status + '-tmp', JSON.stringify({ status: change === 'same state' ? 'succeeded' : 'running' }));
        fs.renameSync(status + '-tmp', status);
      }
      if (change === 'missing chat') fs.unlinkSync(file);
      if (change === 'new chat') {
        const dir = join(chat.hiveDir, '../../new-chat');
        fs.mkdirSync(dir);
        fs.writeFileSync(join(dir, 'chat.json'), JSON.stringify({ ...JSON.parse(before), id: 'new-chat', hiveDir: join(dir, 'hive') }));
      }
      if (change === 'linked parent') {
        const parent = join(status, '..');
        fs.renameSync(parent, parent + '-backup');
        fs.symlinkSync(parent + '-backup', parent, 'junction');
      }
      if (change === 'changed proof') fs.writeFileSync(main.sibling, '??');
      return fd;
    });
    const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
    assert.ok(changed);
    if (expected === 409) {
      assert.ok([403, 409].includes(result.status));
      assert.ok(fs.existsSync(workspace));
      assert.deepEqual(f.registry.getProject(f.project.id), f.project);
    } else {
      assert.equal(result.status, 200);
      assert.ok(!fs.existsSync(workspace));
    }
  });
}

for (const change of ['proof', 'marker', 'allocation', 'launch', 'run', 'invalid JSON', 'slots', 'identical']) {
  test('removal checks content when timestamps collide for ' + change, async t => {
    const f = await setup(t);
    const { workspace, main, status, launch, chat } = pipelineCase(f, join(f.dir, 'workspaces'));
    const run = join(status, '..', 'run.json'), slots = join(main.receipt, '..');
    fs.writeFileSync(run, JSON.stringify({ workspace }));
    const target = { proof: main.sibling, marker: main.marker, allocation: main.receipt,
      launch, run, 'invalid JSON': launch, slots, identical: main.receipt }[change];
    const frozen = fs.lstatSync(target, { bigint: true });
    let data = change === 'slots' ? null : fs.readFileSync(target);
    if (change === 'marker' || change === 'proof' || change === 'invalid JSON') data[0] ^= 1;
    if (change === 'allocation' || change === 'launch' || change === 'run') {
      const field = { allocation: 'run', launch: 'workspaceRoot', run: 'workspace' }[change];
      const record = JSON.parse(data);
      record[field] = record[field].slice(0, -1) + 'x';
      data = Buffer.from(JSON.stringify(record));
    }
    if (data) assert.equal(BigInt(data.length), frozen.size);
    // A real equal-size write on a coarse filesystem can leave every stat field unchanged.
    for (const method of ['lstatSync', 'fstatSync']) {
      const original = fs[method];
      t.mock.method(fs, method, (...args) => {
        const stat = original(...args);
        return stat?.dev === frozen.dev && stat.ino === frozen.ino ? frozen : stat;
      });
    }
    let seenMarker = false, changedAfterCheck;
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === main.marker) seenMarker = true;
      if (changedAfterCheck === undefined && creatingLock(file, f.dataDir)) {
        changedAfterCheck = seenMarker;
        if (change === 'slots') fs.writeFileSync(join(slots, 'probe.json'), '{}');
        else fs.writeFileSync(target, data);
      }
      return fd;
    });
    const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
    assert.equal(changedAfterCheck, true, 'The fixture must change after the ownership check');
    if (change === 'identical') {
      assert.equal(result.status, 200);
      assert.ok(!fs.existsSync(workspace));
    } else {
      assert.equal(result.status, 409);
      if (change === 'invalid JSON') assert.match(result.data.error, /changed during removal/);
      assert.deepEqual(f.registry.getChat(f.project.id, chat.id), chat);
      for (const file of [workspace, main.marker, main.sibling, main.receipt]) assert.ok(fs.existsSync(file));
      assert.ok(!fs.existsSync(join(f.dataDir, '.removals')) || !fs.readdirSync(join(f.dataDir, '.removals')).length);
    }
  });
}

test('removal names an unreadable run without exposing its contents or absolute path', async t => {
  const f = await setup(t);
  const { status, workspace } = pipelineCase(f, join(f.dir, 'workspaces'));
  fs.writeFileSync(status, '{"private":"unrelated content"');
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(result.status, 409);
  assert.match(result.data.error, /abcd1234/);
  assert.ok(!result.data.error.includes(f.dir));
  assert.doesNotMatch(result.data.error, /private|unrelated/i);
  assert.ok(fs.existsSync(workspace));
});

for (const overlap of ['root', 'child', 'parent']) test('late registration of a custom workspace ' + overlap + ' prevents its claim', async t => {
  const f = await setup(t);
  const root = join(f.dir, 'workspaces');
  const { workspace, main } = pipelineCase(f, root);
  const child = join(workspace, 'subfolder');
  fs.mkdirSync(child);
  const next = join(child, 'keep');
  fs.writeFileSync(next, 'unchanged');
  const path = overlap === 'root' ? workspace : overlap === 'child' ? child : root;
  const unlink = fs.unlinkSync;
  let registration, submitted = false;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (submitted || file !== join(f.dataDir, '.registry-lock')) return;
    submitted = true;
    queueMicrotask(() => {
      if (fs.existsSync(path)) registration = f.registry.addProject({ name: 'Keep', workspace: path });
    });
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(result.status, 200);
  assert.ok(submitted && registration);
  assert.match(result.data.cleanupWarning ?? '', /removed/i);
  assert.equal(fs.readFileSync(next, 'utf8'), 'unchanged');
  assert.ok(fs.existsSync(main.sibling));
  assert.deepEqual(f.registry.getProject(registration.id), registration);
});

for (const change of ['status', 'hive', 'engine', 'lease']) test('a previously stable record is checked again for ' + change, async t => {
  const f = await setup(t);
  const { status, chat, workspace } = pipelineCase(f, join(f.dir, 'workspaces'));
  const chatFile = join(chat.hiveDir, '..', 'chat.json');
  const present = Date.now() + 5000;
  t.mock.method(Date, 'now', () => present);
  const open = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (changed || !creatingLock(target, f.dataDir)) return fd;
    changed = true;
    if (change === 'status') {
      const earlier = fs.statSync(status);
      fs.writeFileSync(status, '{"status":"suspended"}');
      fs.utimesSync(status, earlier.atime, earlier.mtime);
    } else if (change === 'lease') {
      fs.mkdirSync(join(chat.hiveDir, 'control'), { recursive: true });
      fs.writeFileSync(join(chat.hiveDir, 'control', 'owner.json'), '{"v":1,"runId":"later","token":"owner"}');
    } else {
      const record = JSON.parse(fs.readFileSync(chatFile));
      if (change === 'hive') record.hiveDir = join(f.dir, 'other');
      if (change === 'engine') record.engine = 'team';
      fs.writeFileSync(chatFile + '.new', JSON.stringify(record));
      fs.renameSync(chatFile + '.new', chatFile);
    }
    return fd;
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(changed, true);
  assert.equal(result.status, 409);
  assert.ok(fs.existsSync(workspace));
  assert.deepEqual(f.registry.getProject(f.project.id), f.project);
});

test('a missing registry between publication and a custom claim preserves all unclaimed copies', async t => {
  const f = await setup(t);
  const { workspace, main } = pipelineCase(f, join(f.dir, 'workspaces'));
  const child = join(workspace, 'new');
  fs.mkdirSync(child);
  let submitted = false;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (submitted || file !== join(f.dataDir, '.registry-lock')) return;
    submitted = true;
    queueMicrotask(() => {
      f.registry.addProject({ name: 'New', workspace: child });
      unlink(join(f.dataDir, 'projects.json'));
    });
  });
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.ok(submitted);
  assert.equal(result.status, 200);
  assert.match(result.data.cleanupWarning ?? '', /removed/i);
  assert.ok(fs.existsSync(child));
  assert.ok(fs.existsSync(main.sibling));
});

test('an unrelated offline project root does not block custom cleanup', async t => {
  const f = await setup(t);
  const { workspace } = pipelineCase(f, join(f.dir, 'workspaces'));
  const extra = f.registry.addProject({ name: 'Offline', create: true, workspace: join(f.dir, 'offline') });
  const exists = fs.existsSync;
  const unavailable = new Set([extra.workspace]);
  for (let dir = extra.workspace; dir !== join(dir, '..'); dir = join(dir, '..')) unavailable.add(join(dir, '..'));
  t.mock.method(fs, 'existsSync', file => unavailable.has(file) ? false : exists(file));
  const result = await f.req('/api/projects/remove', { id: f.project.id, deleteHistory: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { ok: true });
  assert.ok(!exists(workspace));
  assert.deepEqual(f.registry.getProject(extra.id), extra);
});
