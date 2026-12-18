import './isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { createProjectRegistry } from '../../src/core/projects.js';
import { cleanupIsolationStorage } from '../../src/core/worktree.js';
import { acquireRunLease } from '../../src/core/run-lease.js';

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function setup(t, nonBlocking = false) {
  const base = resolve('.scratch/registry-removal');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data'), workspace = join(dir, 'workspace');
  const registry = createProjectRegistry({ dataDir, nonBlocking });
  const { id } = registry.addProject({ name: 'Test', workspace, create: true });
  const project = join(dataDir, 'projects', id);
  const external = join(dir, 'external');
  const previous = process.env.SCRANTON_ISOLATION_ROOT;
  process.env.SCRANTON_ISOLATION_ROOT = external;
  t.after(() => { process.env.SCRANTON_ISOLATION_ROOT = previous; });
  function keep(chat, digit) {
    const name = digit.repeat(32);
    const storage = join(external, name);
    const pointer = join(chat.hiveDir, 'isolation', name + '.json');
    fs.mkdirSync(join(chat.hiveDir, 'isolation'), { recursive: true });
    fs.mkdirSync(storage, { recursive: true });
    const data = { v: 1, hiveDir: chat.hiveDir, storage, runId: 'run' + digit, workspace };
    write(join(storage, '.scranton-isolation.json'), data);
    write(pointer, data);
    return { pointer, storage };
  }
  const receipts = () => fs.readdirSync(join(dataDir, '.removals'), { withFileTypes: true })
    .map(entry => join(dataDir, '.removals', entry.name));
  return { dir, dataDir, registry, id, project, keep, receipts };
}

for (const mode of ['standalone', 'chat', 'project']) test(mode + ' validates all pointers before touching the first one', t => {
  const { registry, id, keep } = setup(t);
  registry.createChat(id);
  if (mode === 'project') registry.createChat(id);
  const chats = registry.listChats(id);
  const first = keep(chats[0], '1'), last = keep(chats.at(-1), '2');
  write(last.pointer, { v: 2 });
  const check = () => {
    if (mode === 'standalone') return cleanupIsolationStorage(chats[0].hiveDir);
    if (mode === 'chat') return registry.removeChat(id, chats[0].id);
    return registry.removeProject(id, { deleteHistory: true });
  };
  assert.throws(check, /Invalid isolation pointer/);
  assert.deepEqual(registry.listChats(id), chats);
  for (const { pointer, storage } of [first, last]) {
    assert.ok(fs.existsSync(pointer));
    assert.ok(fs.existsSync(join(storage, '.scranton-isolation.json')));
  }
});

test('a late standalone lease aborts the entire project removal', t => {
  const { registry, id, keep } = setup(t);
  const chat = registry.createChat(id), first = keep(chat, '1');
  const read = fs.readFileSync;
  let entered = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const data = read(file, ...args);
    if (!entered && file === join(first.storage, '.scranton-isolation.json')) {
      entered = true;
      acquireRunLease(chat.hiveDir, { runId: 'late' });
    }
    return data;
  });
  assert.throws(() => registry.removeProject(id, { deleteHistory: true }), { status: 409 });
  assert.equal(entered, true);
  assert.deepEqual(registry.getChat(id, chat.id), chat);
  assert.ok(fs.existsSync(first.storage) && fs.existsSync(first.pointer));
});

for (const late of [false, true]) test('registry publication failure ' + (late ? 'after' : 'before') + ' rename has one clear outcome', t => {
  const { registry, dataDir, project, id, keep } = setup(t);
  const chat = registry.createChat(id);
  const { storage, pointer } = keep(chat, '1');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== join(dataDir, 'projects.json')) return rename(from, to);
    if (late) rename(from, to);
    throw Error('interrupted registry write');
  });
  const remove = () => registry.removeProject(id, { deleteHistory: true });
  if (late) remove(); else assert.throws(remove, /interrupted registry write/);
  assert.equal(registry.listProjects().length, Number(!late));
  for (const file of [storage, pointer, project]) assert.equal(fs.existsSync(file), !late);
});

test('a chat path redirected into another project cannot unlink its metadata', t => {
  const { registry, id, project, dir } = setup(t);
  const chat = registry.createChat(id, { hiveDir: join(dir, 'legacy') });
  const second = registry.addProject({ name: 'Other', workspace: join(dir, 'other'), create: true });
  const folder = join(project, 'chats', chat.id);
  const other = join(registry.dataDir, 'projects', second.id);
  fs.renameSync(folder, other);
  fs.symlinkSync(other, folder, 'junction');
  assert.throws(() => registry.removeChat(id, chat.id), { status: 409 });
  assert.equal(JSON.parse(fs.readFileSync(join(other, 'chat.json'))).id, chat.id);
});

test('a removal receipt is private evidence and never an instruction for a later operation', t => {
  const { registry, dataDir, dir, id, project, receipts } = setup(t);
  const victim = join(dir, 'sentinel');
  fs.mkdirSync(victim);
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === project) throw Error('in use');
    return rename(from, to);
  });
  const result = registry.removeProject(id, { deleteHistory: true });
  fail.mock.restore();
  assert.match(result?.cleanupWarning ?? '', /removed/i);
  assert.equal(registry.listProjects().length, 0);
  assert.equal(fs.existsSync(project), true);
  const [file] = receipts();
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  const plan = JSON.parse(fs.readFileSync(file));
  assert.equal(plan.targets.length, 1);
  plan.targets[0].source = plan.targets[0].detached = victim;
  write(file, plan);
  const other = createProjectRegistry({ dataDir });
  const next = other.addProject({ name: 'Next', workspace: join(dir, 'other'), create: true });
  other.removeProject(next.id, { deleteHistory: true });
  assert.deepEqual(receipts(), [file]);
  assert.ok(fs.existsSync(victim) && fs.existsSync(project));
});

for (const nonBlocking of [true, false]) test('the original and a replaced detached directory survive a swap after unlocking, server=' + nonBlocking, async t => {
  const { registry, id, project, dataDir, receipts } = setup(t, nonBlocking);
  const unlink = fs.unlinkSync, rename = fs.renameSync;
  let detached, swapped = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (from === project) detached = to;
  });
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (file !== join(dataDir, '.registry-lock') || !detached) return;
    rename(detached, project);
    fs.mkdirSync(detached);
    fs.writeFileSync(join(detached, 'keep'), 'sentinel');
    swapped = true;
  });
  const result = await registry.removeProject(id, { deleteHistory: true });
  assert.ok(swapped);
  assert.match(result?.cleanupWarning ?? '', /removed/i);
  assert.equal(fs.readFileSync(join(detached, 'keep'), 'utf8'), 'sentinel');
  assert.equal(fs.existsSync(project), true);
  assert.equal(receipts().length, 1);
});

test('purge occurs outside the registry lock and never targets a newly created source', t => {
  const { registry, id, project, dataDir, receipts } = setup(t);
  const rm = fs.rmSync;
  let checked = false;
  t.mock.method(fs, 'rmSync', (file, opts) => {
    if (opts?.recursive && file !== resolve(dataDir, '..')) {
      assert.equal(fs.existsSync(join(dataDir, '.registry-lock')), false);
      assert.notEqual(file, project);
      fs.mkdirSync(project);
      checked = true;
    }
    return rm(file, opts);
  });
  const result = registry.removeProject(id, { deleteHistory: true });
  assert.equal(result?.cleanupWarning, undefined);
  assert.equal(checked, true);
  assert.ok(fs.existsSync(project));
  assert.deepEqual(receipts(), []);
});

for (const mode of ['chat', 'project']) test('a trusted data directory alias retains isolation ownership checks for ' + mode + ' removal', t => {
  const { dir, dataDir, id, keep } = setup(t);
  const alias = join(dir, 'alias');
  fs.symlinkSync(dataDir, alias, 'junction');
  const registry = createProjectRegistry({ dataDir: alias });
  const chat = registry.createChat(id);
  const { pointer, storage } = keep(chat, 'a');
  const result = mode === 'chat' ? registry.removeChat(id, chat.id) : registry.removeProject(id, { deleteHistory: true });
  assert.equal(result?.cleanupWarning, undefined);
  assert.ok(!fs.existsSync(storage) && !fs.existsSync(pointer));
});

test('verified legacy Hive-local storage inside its own workspace can be removed', t => {
  const { id, registry } = setup(t);
  const { workspace } = registry.getProject(id);
  const hiveDir = join(workspace, 'hive');
  const chat = registry.createChat(id, { hiveDir });
  const token = 'a'.repeat(32);
  const root = process.env.SCRANTON_ISOLATION_ROOT = join(hiveDir, 'isolation');
  const storage = join(root, token), pointer = join(root, token + '.json');
  fs.mkdirSync(storage, { recursive: true });
  const data = { v: 1, workspace, hiveDir, storage, runId: 'legacy' };
  write(pointer, data);
  write(join(storage, '.scranton-isolation.json'), data);
  fs.writeFileSync(join(workspace, 'keep'), 'safe');
  fs.writeFileSync(join(hiveDir, 'events.jsonl'), 'keep');
  const result = registry.removeChat(id, chat.id);
  assert.equal(result?.cleanupWarning, undefined);
  assert.equal(fs.readFileSync(join(workspace, 'keep'), 'utf8'), 'safe');
  assert.equal(fs.readFileSync(join(hiveDir, 'events.jsonl'), 'utf8'), 'keep');
  assert.ok(!fs.existsSync(storage) && !fs.existsSync(pointer));
});

for (const phase of ['rename', 'purge']) test('a failed ' + phase + ' leaves a receipt and does not strand independent storage', t => {
  const { registry, id, keep, receipts } = setup(t);
  const chat = registry.createChat(id);
  const [first, second, last] = ['1', '2', '3'].map(digit => keep(chat, digit));
  const rename = fs.renameSync, rm = fs.rmSync;
  let moved;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === second.storage) {
      if (phase === 'rename') throw Error('in use');
      moved = to;
    }
    rename(from, to);
  });
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (moved && file === moved) throw Error('in use');
    rm(file, options);
  });
  assert.match(registry.removeChat(id, chat.id)?.cleanupWarning ?? '', /removed/i);
  assert.equal(registry.listChats(id).length, 0);
  assert.equal(receipts().length, 1);
  assert.ok(fs.existsSync(moved ?? second.storage));
  if (phase === 'rename') assert.ok(fs.existsSync(second.pointer));
  for (const { pointer, storage } of [first, last]) {
    assert.ok(!fs.existsSync(pointer) && !fs.existsSync(storage));
  }
  const plan = JSON.parse(fs.readFileSync(receipts()[0]));
  for (const row of plan.targets) if ([first.storage, last.storage].includes(row.source)) {
    assert.equal(fs.existsSync(row.detached), false);
  }
});

for (const kind of ['chat', 'project']) test('direct ' + kind + ' removal checks unfinished Pipeline history without server callbacks', t => {
  const { registry, id, project } = setup(t);
  const chat = registry.createChat(id, { engine: 'pipeline' });
  const dir = join(project, 'chats', chat.id, 'pipeline', 'runs', 'abcd1234');
  fs.mkdirSync(dir, { recursive: true });
  write(join(dir, 'status.json'), { status: 'awaiting_approval' });
  const remove = () => kind === 'chat' ? registry.removeChat(id, chat.id) : registry.removeProject(id, { deleteHistory: true });
  assert.throws(remove, { status: 409 });
  assert.deepEqual(registry.getChat(id, chat.id), chat);
  assert.ok(fs.existsSync(dir));
});

test('a registered folder redirected into a removal candidate blocks deletion', t => {
  const { registry, id, dir, keep } = setup(t);
  const chat = registry.createChat(id);
  const { storage } = keep(chat, 'a');
  const extra = registry.addProject({ name: 'Other', workspace: join(dir, 'other'), create: true });
  fs.renameSync(extra.workspace, extra.workspace + '-old');
  fs.symlinkSync(storage, extra.workspace, 'junction');
  assert.throws(() => registry.removeChat(id, chat.id), { status: 409 });
  assert.ok(fs.existsSync(storage));
  assert.deepEqual(registry.getChat(id, chat.id), chat);
});
