import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createProjectRegistry } from '../../src/core/projects.js';
function fixture(t) {
  const base = path.resolve('.scratch/mp-fix-backend'); fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'registry-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data'); const r = createProjectRegistry({ dataDir: data });
  return { dir, data, r };
}
test('registry recovers stale empty locks and retries a disappearing or initializing lock', (t) => {
  const { data, r } = fixture(t), lock = path.join(data, '.registry-lock');
  fs.writeFileSync(lock, ''); fs.utimesSync(lock, new Date(0), new Date(0));
  assert.equal(r.locked(() => 'recovered'), 'recovered');
  for (const contents of ['', JSON.stringify({ pid: process.pid })]) {
    fs.writeFileSync(lock, contents);
    const original = fs.readFileSync;
    let first = true;
    const mock = t.mock.method(fs, 'readFileSync', function (file, ...args) {
      if (file === lock && first) { first = false; fs.rmSync(lock); }
      return original.call(this, file, ...args);
    });
    assert.equal(r.locked(() => 'retried'), 'retried'); mock.mock.restore();
  }
});

test('corrupt chat is listed as an error without hiding healthy siblings', (t) => {
  const { dir, data, r } = fixture(t); const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  const p = r.addProject({ name: 'One', workspace: ws }), good = r.createChat(p.id), bad = r.createChat(p.id);
  fs.writeFileSync(path.join(data, 'projects', p.id, 'chats', bad.id, 'chat.json'), 'null');
  assert.equal(r.listChats(p.id).find((c) => c.id === bad.id).error, 'Corrupt chat metadata');
  assert.equal(r.getChat(p.id, good.id).id, good.id);
  assert.throws(() => r.getChat(p.id, bad.id), /Corrupt/);
});

test('workspace refuses registry ancestors and nested registered workspaces', (t) => {
  const { dir, r } = fixture(t);
  assert.throws(() => r.addProject({ name: 'Ancestor', workspace: dir }), /Forbidden/);
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws);
  r.addProject({ name: 'Parent', workspace: ws });
  assert.throws(() => r.addProject({ name: 'Nested', workspace: path.join(ws, 'child'), create: true }), /nested/);
});

test('fresh empty locks retry rather than being treated as corrupt; dead PID locks recover', (t) => {
  const { data, r } = fixture(t), lock = path.join(data, '.registry-lock');
  fs.writeFileSync(lock, '');
  const original = fs.readFileSync; let reads = 0;
  const mock = t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === lock && ++reads === 2) fs.rmSync(lock);
    return original.call(this, file, ...args);
  });
  assert.equal(r.locked(() => 'retried'), 'retried'); assert.ok(reads >= 2); mock.mock.restore();
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999 }));
  const kill = process.kill;
  t.mock.method(process, 'kill', function (pid, signal) { if (pid === 999999) throw Object.assign(Error('dead'), { code: 'ESRCH' }); return kill(pid, signal); });
  assert.equal(r.locked(() => 'recovered'), 'recovered');
});

test('looking up a chat opens one metadata file, including when a sibling is corrupt or removed', t => {
  const { dir, data, r } = fixture(t);
  const p = r.addProject({ name: 'Lookup', workspace: path.join(dir,'workspace'), create: true });
  const a = r.createChat(p.id), b = r.createChat(p.id), c = r.createChat(p.id);
  r.removeChat(p.id, c.id);
  const folder = path.join(data, 'projects', p.id, 'chats');
  fs.writeFileSync(path.join(folder, b.id, 'chat.json'), 'broken');
  const read = fs.readFileSync, opened = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.basename(String(file)) === 'chat.json') opened.push(path.basename(path.dirname(file)));
    return read(file, ...args);
  });
  assert.equal(r.getChat(p.id, a.id).title, a.title);
  assert.deepEqual(opened, [a.id]);
  assert.throws(() => r.getChat(p.id, b.id), { status: 409 });
  assert.throws(() => r.getChat(p.id, c.id), { status: 404 });
  assert.throws(() => r.getChat('missing', a.id), { status: 404 });
  assert.throws(() => r.getChat('../outside', a.id), { status: 400 });
  assert.throws(() => r.getChat(p.id, '../outside'), { status: 400 });
});

test('chat metadata never follows a linked JSON file outside the registry', { skip: process.platform === 'win32' }, t => {
  const { dir, data, r } = fixture(t);
  const p = r.addProject({ name: 'Bound', workspace: path.join(dir, 'workspace'), create: true });
  const a = r.createChat(p.id), b = r.createChat(p.id);
  const file = path.join(data, 'projects', p.id, 'chats', b.id, 'chat.json');
  const external = path.join(dir, 'other');
  fs.renameSync(file, external);
  fs.symlinkSync(external, file);
  assert.throws(() => r.getChat(p.id, b.id), { status: 409 });
  assert.throws(() => r.updateChat(p.id, b.id, { title: 'Forbidden' }), { status: 409 });
  const all = r.listChats(p.id);
  assert.equal(all.find(c => c.id === a.id).title, a.title);
  assert.equal(all.find(c => c.id === b.id).error, 'Corrupt chat metadata');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(external)).title, b.title);
});

test('the run limit counts each Hive once, stops at capacity and includes task and detached leases', async t => {
  const { dir, r } = fixture(t);
  const { acquireRunLease } = await import('../../src/core/run-lease.js');
  const p = r.addProject({ name: 'Capacity', workspace: path.join(dir,'workspace'), create: true });
  const first = r.createChat(p.id);
  r.createChat(p.id, { hiveDir: first.hiveDir });
  const task = r.createChat('tasks');
  const detached = path.join(dir, 'detached');
  for (const hive of [first.hiveDir, task.hiveDir, detached]) acquireRunLease(hive, { runId: 'alive' });
  const active = new Set([first.hiveDir]);
  const count = t.mock.method(fs, 'readFileSync');
  assert.throws(() => r.checkCapacity(1, active), { status: 429 });
  assert.equal(count.mock.callCount(), 0);
  assert.throws(() => r.checkCapacity(1), { status: 429 });
  assert.equal(count.mock.calls.filter(({ arguments: [file] }) => path.basename(file) === 'chat.json').length, 1);
  assert.throws(() => r.checkCapacity(2, active), { status: 429 });
  r.checkCapacity(3, active);
  assert.throws(() => r.checkCapacity(3, active, [first.hiveDir, detached]), { status: 429 });
  r.checkCapacity(4, active, [first.hiveDir, detached]);
  assert.deepEqual([...active], [first.hiveDir]);
});

test('one claim checks a goal, applies the engine and preserves a concurrent title in one metadata write', t => {
  const { dir, r } = fixture(t);
  const p = r.addProject({ name: 'Claim', workspace: path.join(dir,'workspace'), create: true });
  const chat = r.createChat(p.id, { engine: 'pipeline' }, 'One attempt');
  r.updateChat(p.id, chat.id, { title: 'Edited just before admission' });
  const moved = t.mock.method(fs, 'renameSync');
  const info = { runId: 'attempt-1', request: 'New goal' };
  const lease = r.claimTeamChat(p.id, chat.id, info, () => {}, { runId: null });
  assert.equal(lease.runId, info.runId);
  assert.equal(moved.mock.calls.filter(({ arguments: [, to] }) => path.basename(to) === 'chat.json').length, 1);
  const saved = r.getChat(p.id, chat.id);
  assert.equal(saved.title, 'Edited just before admission');
  assert.equal(saved.engine, undefined);
  assert.ok(saved.mixed);
  assert.equal(saved.goal.runId, info.runId);
  assert.equal(saved.goal.attempts, 1);
  assert.deepEqual(saved.goal.attemptLog.map(row => row.runId), [info.runId]);
});

test('a rejected claim and failed chat save release ownership and never mark the goal started', t => {
  const { dir, r } = fixture(t);
  const p = r.addProject({ name: 'Failed claim', workspace: path.join(dir,'workspace'), create: true });
  const chat = r.createChat(p.id, {}, 'Do this');
  const start = expected => r.claimTeamChat(p.id, chat.id, { runId: 'attempt-1', request: 'Task' }, () => {}, { runId: expected });
  assert.throws(() => start('stale'), { status: 409 });
  assert.equal(fs.existsSync(path.join(chat.hiveDir, 'control/owner.json')), false);
  t.mock.method(fs, 'renameSync', () => { throw Error('cannot save'); });
  assert.throws(() => start(null), /cannot save/);
  assert.equal(fs.existsSync(path.join(chat.hiveDir, 'control/owner.json')), false);
  assert.deepEqual(r.getChat(p.id, chat.id), chat);
});
