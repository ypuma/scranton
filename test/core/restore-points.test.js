import './isolation-test-root.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { WorktreeManager } from '../../src/core/worktree.js';
import { listRestorePoints, previewUndo, undoRun, workspaceState, prepareRestorePoint, MAX_PREIMAGE_BYTES } from '../../src/core/restore-points.js';

const scratch = path.resolve('.scratch/usability/fix7/restore');
fs.mkdirSync(scratch, { recursive: true });
const write = (dir, name, data) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const git = (dir, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { windowsHide: true });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(scratch, 'point-'));
  const workspace = path.join(root, 'workspace'), hiveDir = path.join(root, 'hive');
  fs.mkdirSync(workspace); fs.mkdirSync(hiveDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, workspace, hiveDir };
}
async function manager(t, f, runId = 'run') {
  const m = new WorktreeManager({ ...f, runId }); await m.init(); t.after(() => m.close()); return m;
}
async function integrate(m, milestoneId, edit) {
  const d = await m.createWorktree({ agent: 'dwight', milestoneId }); edit(d.dir);
  await m.snapshotWorktree({ agent: 'dwight', milestoneId }); await m.createQaWorktree({ milestoneId });
  return m.integrateToTarget({ milestoneId });
}
const manifestPath = (f, runId = 'run') => path.join(f.hiveDir, 'restore-points', runId, 'manifest.json');
const manifest = (f, runId) => JSON.parse(fs.readFileSync(manifestPath(f, runId), 'utf8'));
const entry = (text) => ({ data: Buffer.from(text), mode: '100644', permissions: 0o644 });
function record(f, runId, name = 'file', before = entry('before'), after = entry('after')) {
  const tx = prepareRestorePoint({ ...f, runId, changes: [name], before: new Map([[name, before]]), initial: new Map(before ? [[name, before]] : []), after: new Map(after ? [[name, after]] : []) });
  tx.commit(); return tx;
}

test('multi-attempt preview follows the projected file states in undo order without writes', async t => {
  const f = fixture(t);
  record(f, 'a', 'file', entry('original'), entry('step 1'));
  record(f, 'a', 'added', null, entry('added'));
  record(f, 'b', 'file', entry('step 1'), entry('step 2'));
  record(f, 'b', 'deleted', entry('old contents'), null);
  write(f.workspace, 'file', 'step 2');
  write(f.workspace, 'added', 'added');
  const manifests = ['a', 'b'].map(id => manifest(f, id));
  const history = [{ runId: 'a', number: 1 }, { runId: 'b', number: 2 }];
  const preview = await previewUndo({ ...f, history });
  assert.deepEqual(preview.attempts.map(row => row.runId), ['b', 'a']);
  assert.equal(preview.totals.restore, 3);
  assert.equal(preview.totals.remove, 1);
  assert.equal(preview.totals.changed, 0);
  assert.doesNotMatch(JSON.stringify(preview), /step 2|old contents|sha256|preimages/);
  assert.deepEqual(['a', 'b'].map(id => manifest(f, id)), manifests);
  assert.equal(read(f.workspace, 'file'), 'step 2');
  assert.ok(!fs.existsSync(path.join(f.workspace, 'deleted')));
  for (const row of preview.attempts) {
    const result = await undoRun({ hiveDir: f.hiveDir });
    assert.equal(result.runId, row.runId);
    for (const [action, actual] of [['remove', result.removed], ['restore', result.restored]])
      assert.deepEqual(row.files.filter(x => x.action === action).map(x => x.path), actual);
  }
  assert.equal(read(f.workspace, 'file'), 'original');
  assert.equal((await previewUndo({ ...f, history })).totals.undone, 4);
});

test('a newer private demo leaves real workspace undo and goal preview independent', async t => {
  const f = fixture(t);
  const demoWorkspace = id => path.join(f.root, 'projects', 'core', 'chats', 'a', 'demo-' + id);
  const sample = { ...f, workspace: demoWorkspace('b') };
  fs.mkdirSync(sample.workspace, { recursive: true });
  for (const [scope, id] of [[f, 'a'], [sample, 'b']]) {
    record(scope, id);
    write(scope.workspace, 'file', 'after');
  }
  const history = [{ runId: 'a', number: 1 }];
  assert.equal((await previewUndo({ ...f, history, demoWorkspace })).totals.restore, 1);
  assert.deepEqual((await undoRun({ ...f, runId: 'a', demoWorkspace })).restored, ['file']);
  assert.equal(read(sample.workspace, 'file'), 'after');
  assert.equal(read(f.workspace, 'file'), 'before');
});

test('a later changed file blocks earlier attempt operations until the later conflict clears', async t => {
  const f = fixture(t);
  record(f, 'a', 'earlier');
  record(f, 'b', 'later');
  write(f.workspace, 'earlier', 'after');
  write(f.workspace, 'later', 'edited');
  const history = [{ runId: 'a', number: 1 }, { runId: 'b', number: 2 }];
  const preview = await previewUndo({ ...f, history });
  assert.equal(preview.attempts[0].status, 'conflicts');
  assert.deepEqual(preview.attempts[1].blockedBy, ['b']);
  assert.equal(preview.attempts[1].files[0].action, 'blocked');
  assert.equal(preview.totals.restore, 0);
  await assert.rejects(undoRun({ ...f, runId: 'a' }), /Newer runs/);
  write(f.workspace, 'later', 'after');
  assert.equal((await previewUndo({ ...f, history })).totals.restore, 2);
});

test('undo preview blocks a deleted file whose parent was replaced by a later user file', async t => {
  const f = fixture(t);
  write(f.workspace, 'folder/item', 'before');
  record(f, 'a', 'folder/item', entry('before'), null);
  fs.unlinkSync(path.join(f.workspace, 'folder/item'));
  fs.rmdirSync(path.join(f.workspace, 'folder'));
  write(f.workspace, 'folder', 'later edit');
  const preview = await previewUndo({ ...f, history: [{ runId: 'a', number: 1 }] });
  assert.equal(preview.attempts[0].files[0].action, 'blocked');
  assert.equal(preview.totals.restore, 0);
  const actual = await undoRun({ ...f, runId: 'a' });
  assert.equal(actual.conflicts[0].code, 'blocked');
  assert.equal(read(f.workspace, 'folder'), 'later edit');
});

test('undo preview recognizes a later deletion before checking the parent for a restore', async t => {
  const f = fixture(t);
  record(f, 'a', 'folder/item', null, entry('created'));
  write(f.workspace, 'folder', 'later edit');
  const preview = await previewUndo({ ...f, history: [{ runId: 'a', number: 1 }] });
  const actual = await undoRun({ ...f, runId: 'a' });
  assert.equal(actual.conflicts[0].code, 'changed');
  assert.equal(preview.attempts[0].files[0].action, actual.conflicts[0].code);
  assert.equal(read(f.workspace, 'folder'), 'later edit');
});

test('undo preview keeps a created directory open while its missing child is in conflict', async t => {
  const f = fixture(t);
  const initial = new Map([['a', entry('original')]]), after = new Map([['a/b', entry('created')]]);
  write(f.workspace, 'a', 'original');
  prepareRestorePoint({ ...f, runId: 'one', changes: ['a', 'a/b'], before: initial, initial, after }).commit();
  fs.unlinkSync(path.join(f.workspace, 'a'));
  fs.mkdirSync(path.join(f.workspace, 'a'));
  const preview = await previewUndo({ ...f, history: [{ runId: 'one', number: 1 }] });
  const actual = await undoRun({ ...f, runId: 'one' });
  assert.deepEqual(actual.conflicts.map(c => [c.path, c.code]), [['a/b', 'changed'], ['a', 'blocked']]);
  assert.deepEqual(preview.attempts[0].files.map(f => [f.path, f.action]), actual.conflicts.map(c => [c.path, c.code]));
  assert.equal(preview.totals.restore, 0);
});

test('undo preview preserves a user file that a later reversal puts back inside a created directory', async t => {
  const f = fixture(t);
  const initial = new Map([['a', entry('original')]]), after = new Map([['a/b', entry('created')]]);
  write(f.workspace, 'a', 'original');
  prepareRestorePoint({ ...f, runId: 'one', changes: ['a', 'a/b'], before: initial, initial, after }).commit();
  fs.unlinkSync(path.join(f.workspace, 'a'));
  write(f.workspace, 'a/b', 'created');
  write(f.workspace, 'a/user', 'intervening edit');
  record(f, 'two', 'a/user', entry('intervening edit'), null);
  fs.unlinkSync(path.join(f.workspace, 'a/user'));
  const history = [{ runId: 'one', number: 1 }, { runId: 'two', number: 2 }];
  const preview = await previewUndo({ ...f, history });
  assert.equal(preview.attempts[0].files[0].action, 'restore');
  assert.equal(preview.attempts[1].files.find(file => file.path === 'a').action, 'blocked');
  assert.equal(preview.totals.restore, 1);
  await undoRun({ ...f, runId: 'two' });
  assert.equal((await undoRun({ ...f, runId: 'one' })).conflicts[0].code, 'blocked');
  assert.equal(read(f.workspace, 'a/user'), 'intervening edit');
});

test('undo preview detects intervening edits, missing or corrupt originals and gaps in retained points', async t => {
  const f = fixture(t);
  record(f, 'a', 'file', entry('initial'), entry('first'));
  record(f, 'b', 'file', entry('user edit'), entry('final'));
  record(f, 'b', 'missing', entry('abc'), entry('xyz'));
  record(f, 'b', 'bad', entry('def'), entry('changed'));
  for (const file of manifest(f, 'b').files) {
    if (file.path === 'missing') fs.unlinkSync(path.join(path.dirname(manifestPath(f, 'b')), file.preimage));
    if (file.path === 'bad') fs.writeFileSync(path.join(path.dirname(manifestPath(f, 'b')), file.preimage), 'ghi');
  }
  write(f.workspace, 'file', 'final');
  const history = [{ runId: 'expired', number: 1, hadBackup: true }, { runId: 'a', number: 2 }, { runId: 'b', number: 3 }];
  const preview = await previewUndo({ ...f, history });
  assert.equal(preview.totals.changed, 1);
  assert.equal(preview.totals.unrestorable, 2);
  assert.equal(preview.attempts[1].files[0].action, 'changed');
  assert.equal(preview.attempts[2].status, 'missing');
  assert.equal(read(f.workspace, 'file'), 'final');
  const hidden = await previewUndo({ ...f, history: [history[1]] });
  assert.deepEqual(hidden.attempts[0].blockedBy, ['b']);
  assert.equal(hidden.attempts.length, 1);
});

test('undo preview refuses an unrelated workspace and notices unsafe targets and unreadable manifests', async t => {
  const f = fixture(t);
  record(f, 'a');
  record(f, 'b');
  fs.writeFileSync(manifestPath(f, 'a'), '{');
  write(f.root, 'outside', 'after');
  fs.linkSync(path.join(f.root, 'outside'), path.join(f.workspace, 'file'));
  const history = [{ runId: 'a', number: 1 }, { runId: 'b', number: 2 }];
  const preview = await previewUndo({ ...f, history });
  assert.equal(preview.totals.blocked, 1);
  assert.equal(preview.attempts[1].status, 'unreadable');
  const mismatch = await previewUndo({ ...f, workspace: f.root, history });
  assert.equal(mismatch.attempts[0].status, 'blocked');
  assert.equal(mismatch.attempts[0].files.length, 0);
  assert.ok(!JSON.stringify(mismatch).includes(f.workspace));
});

test('dirty Git and plain folders: multi-milestone undo restores first bytes, deletions, creations and nested directories', async (t) => {
  for (const repository of [false, true]) {
    const f = fixture(t);
    write(f.workspace, 'space ü file.txt', 'committed'); write(f.workspace, 'deleted', 'deleted WIP');
    if (repository) { git(f.workspace, 'init', '-q'); git(f.workspace, 'add', '.'); git(f.workspace, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base'); }
    write(f.workspace, 'space ü file.txt', 'staged WIP');
    if (repository) git(f.workspace, 'add', 'space ü file.txt');
    write(f.workspace, 'space ü file.txt', 'unstaged WIP'); write(f.workspace, 'untracked', 'untracked WIP');
    const index = repository ? fs.readFileSync(path.join(f.workspace, '.git/index')) : null;
    const head = repository ? git(f.workspace, 'rev-parse', 'HEAD') : null;
    const branch = repository ? git(f.workspace, 'symbolic-ref', 'HEAD') : null;
    const m = await manager(t, f);
    await integrate(m, 'm1', (dir) => { write(dir, 'space ü file.txt', 'first'); fs.unlinkSync(path.join(dir, 'deleted')); write(dir, 'new ü/deep/file', 'created'); write(dir, 'untracked', 'agent'); });
    await integrate(m, 'm2', (dir) => { write(dir, 'space ü file.txt', 'second'); write(dir, 'new ü/deep/file', 'second creation'); });
    const points = listRestorePoints(f.hiveDir);
    assert.equal(points.length, 1); assert.equal(points[0].files, 4); assert.equal(points[0].workspace, f.workspace); assert.equal(points[0].undoneAt, null);
    const stored = manifest(f); assert.equal(stored.files.find((e) => e.path === 'space ü file.txt').lastWritten.size, 6);
    const result = await undoRun({ hiveDir: f.hiveDir });
    assert.deepEqual(result, { runId: 'run', restored: ['deleted', 'space ü file.txt', 'untracked'], removed: ['new ü/deep/file'], conflicts: [], warnings: [] });
    assert.equal(read(f.workspace, 'space ü file.txt'), 'unstaged WIP'); assert.equal(read(f.workspace, 'untracked'), 'untracked WIP'); assert.equal(read(f.workspace, 'deleted'), 'deleted WIP');
    assert.equal(fs.existsSync(path.join(f.workspace, 'new ü')), false);
    assert.ok(listRestorePoints(f.hiveDir)[0].undoneAt);
    assert.deepEqual(await undoRun({ hiveDir: f.hiveDir, runId: 'run' }), { runId: 'run', restored: [], removed: [], conflicts: [], warnings: [] });
    if (repository) { assert.deepEqual(fs.readFileSync(path.join(f.workspace, '.git/index')), index); assert.deepEqual(git(f.workspace, 'rev-parse', 'HEAD'), head); assert.deepEqual(git(f.workspace, 'symbolic-ref', 'HEAD'), branch); }
    else assert.equal(fs.existsSync(path.join(f.workspace, '.git')), false);
  }
});

test('undo preserves user edits, retries only conflicts, and force is explicit', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'WIP'); const m = await manager(t, f);
  await integrate(m, 'm1', (dir) => { write(dir, 'file', 'run'); write(dir, 'new/deep/file', 'new'); });
  write(f.workspace, 'file', 'human'); write(f.workspace, 'new/keep', 'human');
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.deepEqual(result.conflicts, [{ path: 'file', reason: 'File no longer matches what the run wrote', code: 'changed' }]);
  assert.equal(read(f.workspace, 'file'), 'human'); assert.equal(read(f.workspace, 'new/keep'), 'human');
  assert.equal(listRestorePoints(f.hiveDir)[0].undoneAt, null);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, runId: 'run', force: true })).restored, ['file']);
  assert.equal(read(f.workspace, 'file'), 'WIP');
});

test('user recreation of a deleted file and deletion of a written file conflict', async (t) => {
  const f = fixture(t); write(f.workspace, 'a', 'A'); write(f.workspace, 'b', 'B'); const m = await manager(t, f);
  await integrate(m, 'm1', (dir) => { fs.unlinkSync(path.join(dir, 'a')); write(dir, 'b', 'changed'); });
  write(f.workspace, 'a', 'human'); fs.unlinkSync(path.join(f.workspace, 'b'));
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).conflicts.map((c) => c.path), ['a', 'b']);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, force: true })).restored, ['a', 'b']);
});

test('pre-image above the cap is explicitly not restorable, even with force', async (t) => {
  const f = fixture(t); write(f.workspace, 'large', Buffer.alloc(MAX_PREIMAGE_BYTES + 1, 65)); const m = await manager(t, f);
  const integrated = await integrate(m, 'm1', (dir) => write(dir, 'large', 'small'));
  assert.deepEqual(integrated.notRestorable, [{ path: 'large', reason: 'Pre-image exceeds 16777216 bytes' }]);
  const e = manifest(f).files[0]; assert.equal(e.restorable, false); assert.equal(e.reason, 'Pre-image exceeds 16777216 bytes'); assert.equal(e.preimage, null);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, runId: 'run', force: true })).conflicts, [{ path: 'large', reason: e.reason, code: 'unrestorable' }]);
  assert.equal(read(f.workspace, 'large'), 'small');
});

test('newest ten points retained; list is newest first; default undo skips undone points', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 12; i++) record(f, 'run-' + String(i).padStart(2, '0'));
  const points = listRestorePoints(f.hiveDir); assert.equal(points.length, 10); assert.equal(points[0].runId, 'run-11');
  assert.equal(fs.existsSync(path.dirname(manifestPath(f, 'run-00'))), false);
  write(f.workspace, 'file', 'after'); await undoRun({ hiveDir: f.hiveDir });
  write(f.workspace, 'file', 'after'); assert.equal((await undoRun({ hiveDir: f.hiveDir })).runId, 'run-10');
});

test('private sample history does not evict real project backups', t => {
  const f = fixture(t);
  const demoWorkspace = id => path.join(f.root, 'projects', 'core', 'chats', 'a', 'demo-' + id);
  for (let i = 0; i < 10; i++) record(f, 'p' + i);
  for (let i = 0; i < 12; i++) {
    const id = 's' + String(i).padStart(2, '0');
    fs.mkdirSync(demoWorkspace(id), { recursive: true });
    record({ ...f, workspace: demoWorkspace(id) }, id);
  }
  const points = listRestorePoints(f.hiveDir, { demoWorkspace });
  assert.equal(points.filter(p => !p.sample).length, 10);
  assert.equal(points.filter(p => p.sample).length, 10);
  assert.ok(points.some(p => p.runId === 'p0'));
  assert.ok(!points.some(p => p.runId === 's00'));
  record(f, 'project');
  assert.equal(listRestorePoints(f.hiveDir, { demoWorkspace }).length, 20);
});

test('no integration changes means no restore point; user integration conflict still writes nothing', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  await integrate(m, 'm1', () => {}); assert.deepEqual(listRestorePoints(f.hiveDir), []);
  await assert.rejects(integrate(m, 'm2', (dir) => { write(dir, 'file', 'agent'); write(f.workspace, 'file', 'human'); }), /Integration conflict/);
  assert.deepEqual(listRestorePoints(f.hiveDir), []); assert.equal(read(f.workspace, 'file'), 'human');
});

test('restore point disk failure stops integration before workspace writes', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === manifestPath(f)) throw Error('Restore disk failure'); return rename(from, to); });
  await assert.rejects(integrate(m, 'm1', (dir) => write(dir, 'file', 'agent')), /Restore disk failure/);
  mock.mock.restore(); assert.equal(read(f.workspace, 'file'), 'base');
});

test('rolled back integration keeps last successful output, not the failed candidate', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  await integrate(m, 'm1', (dir) => write(dir, 'file', 'first'));
  const rename = fs.renameSync; let fail = true;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (fail && to === path.join(f.workspace, 'zzz')) { fail = false; throw Error('Disk failure'); } return rename(from, to); });
  await assert.rejects(integrate(m, 'm2', (dir) => { write(dir, 'file', 'second'); write(dir, 'zzz', 'new'); }), /Disk failure/);
  mock.mock.restore(); assert.equal(manifest(f).files.find((e) => e.path === 'file').lastWritten.size, 5);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).conflicts, []); assert.equal(read(f.workspace, 'file'), 'base');
});

test('pending journal can undo an interrupted integration from either side of a write', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'before');
  prepareRestorePoint({ ...f, runId: 'run', changes: ['file'], before: new Map([['file', entry('before')]]), initial: new Map([['file', entry('before')]]), after: new Map([['file', entry('after')]]) });
  write(f.workspace, 'file', 'after');
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']); assert.equal(read(f.workspace, 'file'), 'before');
});

test('unsafe run IDs and manifest traversal never escape workspace or hive', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: '../escape' }), /Invalid restore/);
  const data = manifest(f); data.files[0].path = '../outside'; fs.writeFileSync(manifestPath(f), JSON.stringify(data));
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, force: true }), /No restore point available/);
  assert.equal(read(f.workspace, 'file'), 'after');
});

test('workspace junction, hive junction, hardlinks and corrupt pre-images are never followed, even with force', async (t) => {
  const f = fixture(t); const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); write(outside, 'file', 'outside');
  record(f, 'run', 'nested/file'); fs.symlinkSync(outside, path.join(f.workspace, 'nested'), 'junction');
  assert.equal((await undoRun({ hiveDir: f.hiveDir, force: true })).conflicts.length, 1); assert.equal(read(outside, 'file'), 'outside');
  fs.unlinkSync(path.join(f.workspace, 'nested'));
  const corrupt = fixture(t); record(corrupt, 'run', 'nested/file');
  const e = manifest(corrupt).files[0], blob = path.join(path.dirname(manifestPath(corrupt)), e.preimage);
  fs.writeFileSync(blob, 'corrupt'); write(corrupt.workspace, 'nested/file', 'after');
  assert.match((await undoRun({ hiveDir: corrupt.hiveDir, force: true })).conflicts[0].reason, /pre-image/i);
  const other = fixture(t); fs.symlinkSync(outside, path.join(other.hiveDir, 'restore-points'), 'junction');
  assert.throws(() => record(other, 'run'), /Link\/reparse/);
  assert.equal(fs.existsSync(path.join(outside, 'run')), false);
  const third = fixture(t); record(third, 'run'); fs.linkSync(path.join(outside, 'file'), path.join(third.workspace, 'file'));
  assert.equal((await undoRun({ hiveDir: third.hiveDir, force: true })).conflicts.length, 1); assert.equal(read(outside, 'file'), 'outside');
});

test('undo refuses an owned hive, including force', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.hiveDir, 'control/owner.json', JSON.stringify({ runId: 'run', token: 'token' }));
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, force: true }), /in use|recovery/);
});

test('workspaceState detects Git without counting dirty or untracked paths', async (t) => {
  const f = fixture(t); git(f.workspace, 'init', '-q'); write(f.workspace, 'space ü', 'base'); git(f.workspace, 'add', '.');
  git(f.workspace, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base');
  write(f.workspace, 'space ü', 'dirty'); write(f.workspace, 'new ü', 'untracked');
  assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null });
});

test('workspaceState never executes git or throws on invalid input', async (t) => {
  const f = fixture(t); assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null });
  const mock = t.mock.method(childProcess, 'execFile', (command, args, options, cb) => { cb(Object.assign(Error('unavailable'), { code: 'ENOENT' })); return { stdin: { end() {}, on() {} } }; });
  assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null });
  mock.mock.restore();
  const timeout = t.mock.method(childProcess, 'execFile', (command, args, options, cb) => { assert.ok(options.timeout > 0); cb(Object.assign(Error('timeout'), { killed: true })); return { stdin: { end() {}, on() {} } }; });
  assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null }); timeout.mock.restore();
  assert.deepEqual(await workspaceState(null), { git: false, dirty: null, untracked: null });
});

test('pre-image write failure also fails closed before changing the workspace', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to.includes(path.join('restore-points', 'run', 'preimages'))) throw Error('Pre-image disk failure'); return rename(from, to); });
  await assert.rejects(integrate(m, 'm1', (dir) => write(dir, 'file', 'agent')), /Pre-image disk failure/);
  mock.mock.restore(); assert.equal(read(f.workspace, 'file'), 'base');
});

test('pre-image hardlinks and absolute blob paths fail closed', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const data = manifest(f), e = data.files[0], blob = path.join(path.dirname(manifestPath(f)), e.preimage);
  const outside = path.join(f.root, 'outside'); write(f.root, 'outside', 'before');
  fs.unlinkSync(blob); fs.linkSync(outside, blob);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, force: true })).conflicts, [{ path: 'file', reason: 'Invalid pre-image', code: 'unrestorable' }]);
  assert.equal(read(f.workspace, 'file'), 'after');
  data.files[0].preimage = outside; fs.writeFileSync(manifestPath(f), JSON.stringify(data));
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, force: true }), /No restore point available/);
  assert.equal(read(f.workspace, 'file'), 'after');
});

test('missing point, all-undone default, and unchanged permission bits have explicit behavior', async (t) => {
  const f = fixture(t);
  await assert.rejects(undoRun({ hiveDir: f.hiveDir }), /No restore point available/);
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'missing' }), /No restore point available/);
  record(f, 'run'); write(f.workspace, 'file', 'after');
  await undoRun({ hiveDir: f.hiveDir });
  await assert.rejects(undoRun({ hiveDir: f.hiveDir }), /No restore point available/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.workspace, 'file')).mode & 0o777, 0o644);
});

test('a restrictive umask keeps new files private and preserves existing modes through integration and undo', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const modes = { data: 0o640, script: 0o750, owner: 0o700 };
  const permissions = name => fs.statSync(path.join(f.workspace, name)).mode & 0o777;
  for (const [name, mode] of Object.entries(modes)) {
    write(f.workspace, name, 'before');
    fs.chmodSync(path.join(f.workspace, name), mode);
  }
  const original = process.umask(0o077);
  try {
    const m = await manager(t, f);
    await integrate(m, 'm1', dir => {
      for (const name of Object.keys(modes)) write(dir, name, 'after');
      write(dir, 'new', 'created');
      fs.chmodSync(path.join(dir, 'new'), 0o666);
    });
    const integrated = Object.keys(modes).map(permissions);
    assert.equal(permissions('new'), 0o600);
    const result = await undoRun({ hiveDir: f.hiveDir });
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.removed, ['new']);
    assert.deepEqual(Object.keys(modes).map(permissions), Object.values(modes), 'undo');
    assert.deepEqual(integrated, Object.values(modes), 'integration');
  } finally { process.umask(original); }
});

test('a permission error during integration rolls back earlier bytes and modes', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const modes = { a: 0o750, b: 0o640 };
  for (const [name, mode] of Object.entries(modes)) {
    write(f.workspace, name, 'before');
    fs.chmodSync(path.join(f.workspace, name), mode);
  }
  const m = await manager(t, f);
  const chmod = fs.fchmodSync;
  const failure = t.mock.method(fs, 'fchmodSync', (fd, mode) => {
    if (mode === modes.b) throw Error('Cannot apply permissions');
    chmod(fd, mode);
  });
  await assert.rejects(integrate(m, 'm1', dir => {
    for (const name of Object.keys(modes)) write(dir, name, 'after');
  }), /Cannot apply permissions/);
  failure.mock.restore();
  for (const [name, mode] of Object.entries(modes)) {
    assert.equal(read(f.workspace, name), 'before');
    assert.equal(fs.statSync(path.join(f.workspace, name)).mode & 0o777, mode);
  }
  assert.deepEqual(fs.readdirSync(f.workspace).sort(), ['a', 'b']);
});

test('a failed permission restore leaves the target intact and undo retryable', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  record(f, 'run');
  write(f.workspace, 'file', 'after');
  const failure = t.mock.method(fs, 'fchmod', (_fd, _mode, cb) => cb(Object.assign(Error('denied'), { code: 'EPERM' })));
  const result = await undoRun({ hiveDir: f.hiveDir });
  failure.mock.restore();
  assert.equal(result.conflicts[0]?.code, 'blocked');
  assert.equal(read(f.workspace, 'file'), 'after');
  assert.deepEqual(fs.readdirSync(f.workspace), ['file']);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']);
  assert.equal(read(f.workspace, 'file'), 'before');
});

test('failure finalizing the first restore manifest rolls integration back and leaves undo usable', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  const rename = fs.renameSync; let manifests = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === manifestPath(f) && ++manifests === 2) throw Error('Final manifest disk failure'); return rename(from, to); });
  await assert.rejects(integrate(m, 'm1', (dir) => write(dir, 'file', 'agent')), /Final manifest disk failure/);
  mock.mock.restore(); assert.equal(read(f.workspace, 'file'), 'base');
  assert.equal((await m.git(['rev-parse', 'refs/heads/integrated'])).toString().trim(), m.integratedRef);
  assert.deepEqual(listRestorePoints(f.hiveDir), []);
  await assert.rejects(undoRun({ hiveDir: f.hiveDir }), /No restore point available/);
});

test('only boolean true is an explicit force override', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'human');
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, force: 'false' }), /Invalid force/);
  assert.equal(read(f.workspace, 'file'), 'human');
});

test('incomplete rollback records successful reversions and keeps concurrent user edits conflicting', async (t) => {
  const f = fixture(t); write(f.workspace, 'a', 'A'); write(f.workspace, 'b', 'B'); const m = await manager(t, f);
  await integrate(m, 'm1', (dir) => { write(dir, 'a', 'first'); write(dir, 'b', 'first'); });
  const originalGit = m.git.bind(m);
  m.git = (...args) => { if (args[0][0] === 'update-ref' && args[0][1] === 'refs/heads/integrated') { write(f.workspace, 'b', 'human'); return Promise.reject(Error('Ref write failed')); } return originalGit(...args); };
  await assert.rejects(integrate(m, 'm2', (dir) => { write(dir, 'a', 'second'); write(dir, 'b', 'second'); write(dir, 'zzz', 'new'); }), /rollback incomplete/);
  m.git = originalGit; assert.equal(read(f.workspace, 'a'), 'first');
  assert.equal(manifest(f).files.find((e) => e.path === 'a').lastWritten.size, 5);
  const undone = await undoRun({ hiveDir: f.hiveDir }); assert.deepEqual(undone.conflicts.map((c) => c.path), ['b']);
  assert.equal(read(f.workspace, 'a'), 'A'); assert.equal(read(f.workspace, 'b'), 'human');
});

// Fix round 2 regressions.
test('fix2: unreadable entries are visible, ignored by selection and left by pruning', async (t) => {
  const f = fixture(t);
  write(f.hiveDir, 'restore-points/corrupt/manifest.json', '{bad');
  write(f.hiveDir, 'restore-points/new-version/manifest.json', '{"v":2}');
  write(f.hiveDir, 'restore-points/stray', 'file');
  fs.mkdirSync(path.join(f.hiveDir, 'restore-points/empty'));
  for (let i = 0; i < 12; i++) record(f, 'valid-' + String(i).padStart(2, '0'));
  const points = listRestorePoints(f.hiveDir);
  for (const runId of ['corrupt', 'new-version', 'stray', 'empty']) {
    assert.deepEqual(points.find((p) => p.runId === runId), { runId, unreadable: true, createdAt: null, workspace: null, files: null, undoneAt: null, remaining: null });
    assert.ok(fs.existsSync(path.join(f.hiveDir, 'restore-points', runId)));
  }
  assert.equal(points.filter((p) => !p.unreadable).length, 10);
  write(f.workspace, 'file', 'after');
  assert.equal((await undoRun({ hiveDir: f.hiveDir })).runId, 'valid-11');
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'corrupt' }), /unreadable/i);
});

test('fix2: rollback removes an empty point and undo reports only changed paths', async (t) => {
  const f = fixture(t); record(f, 'previous'); write(f.workspace, 'file', 'after');
  const tx = prepareRestorePoint({ ...f, runId: 'rolled-back', changes: ['file'], before: new Map([['file', entry('after')]]), initial: new Map([['file', entry('after')]]), after: new Map([['file', entry('candidate')]]) });
  tx.rollback();
  assert.deepEqual(listRestorePoints(f.hiveDir).map((p) => p.runId), ['previous']);
  assert.equal((await undoRun({ hiveDir: f.hiveDir })).runId, 'previous');
  record(f, 'same', 'file', entry('before'), entry('before'));
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, runId: 'same' })).restored, []);
});

test('fix2: newest first even with force; partial point stays current and conflicts have codes', async (t) => {
  const f = fixture(t); record(f, 'old'); record(f, 'new');
  for (const [runId, createdAt] of [['old', '2026-01-01T00:00:00Z'], ['new', '2026-01-02T00:00:00Z']]) {
    const p = manifest(f, runId); p.createdAt = createdAt; fs.writeFileSync(manifestPath(f, runId), JSON.stringify(p));
  }
  for (const force of [false, true]) await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'old', force }), /Newer runs must be undone first: new/);
  write(f.workspace, 'file', 'different');
  const partial = await undoRun({ hiveDir: f.hiveDir });
  assert.deepEqual(partial.conflicts, [{ path: 'file', reason: 'File no longer matches what the run wrote', code: 'changed' }]);
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1);
  assert.equal(listRestorePoints(f.hiveDir)[0].undoneAt, null);
  const p = manifest(f, 'new'); fs.unlinkSync(path.join(path.dirname(manifestPath(f, 'new')), p.files[0].preimage));
  assert.equal((await undoRun({ hiveDir: f.hiveDir, force: true })).conflicts[0].code, 'unrestorable');
  assert.ok(manifest(f, 'new').undoneAt);
});

test('fix2: undo owns its lease throughout the workspace lock and always releases it', async (t) => {
  const { acquireRunLease, readRunLease } = await import('../../src/core/run-lease.js');
  const { withWorkspaceLock } = await import('../../src/core/worktree.js');
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  let unlock, entered;
  const ready = new Promise((r) => { entered = r; });
  const blocker = withWorkspaceLock(f.workspace, async () => { entered(); await new Promise((r) => { unlock = r; }); });
  await ready;
  const undo = undoRun({ hiveDir: f.hiveDir });
  try {
    assert.ok(readRunLease(f.hiveDir), 'undo must hold the run lease while waiting');
    assert.throws(() => acquireRunLease(f.hiveDir, { runId: 'race' }), { code: 'EEXIST' });
  } finally { unlock(); await blocker; await undo; }
  assert.equal(readRunLease(f.hiveDir), null);
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'missing' }), /No restore point/);
  assert.equal(readRunLease(f.hiveDir), null);
});

test('fix2: a sibling live or unprovable run blocks undo, but a gone sibling does not', async (t) => {
  const { acquireRunLease, releaseRunLease } = await import('../../src/core/run-lease.js');
  const f = fixture(t), sibling = path.join(f.root, 'sibling'); record(f, 'run'); write(f.workspace, 'file', 'after');
  const lease = acquireRunLease(sibling, { runId: 'other' });
  for (const pid of [null, process.pid]) {
    if (pid) write(sibling, 'control/heartbeat.json', JSON.stringify({ v: 1, runId: 'other', pid, at: new Date().toISOString() }));
    await assert.rejects(undoRun({ hiveDir: f.hiveDir, siblings: [sibling], force: true }), /A run is active in another chat of this project/);
  }
  releaseRunLease(sibling, lease.token);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, siblings: [sibling] })).conflicts, []);
});

test('fix2: workspace inspection never executes git and detects ancestor repositories and gitfiles', async (t) => {
  const f = fixture(t); fs.mkdirSync(path.join(f.workspace, '.git'));
  t.mock.method(childProcess, 'execFile', () => { throw Error('Workspace git must never execute'); });
  assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null });
  const nested = path.join(f.workspace, 'nested'); fs.mkdirSync(nested);
  assert.deepEqual(await workspaceState(nested), { git: true, dirty: null, untracked: null });
  fs.rmdirSync(path.join(f.workspace, '.git')); write(f.workspace, '.git', 'gitdir: not-followed');
  assert.deepEqual(await workspaceState(f.workspace), { git: true, dirty: null, untracked: null });
});

test('fix2: foreign-host sibling with a locally absent PID is still unprovable', async (t) => {
  const { acquireRunLease, releaseRunLease } = await import('../../src/core/run-lease.js');
  const f = fixture(t), sibling = path.join(f.root, 'foreign'); record(f, 'run'); write(f.workspace, 'file', 'after');
  const lease = acquireRunLease(sibling, { runId: 'other' });
  write(sibling, 'control/owner.json', JSON.stringify({ ...lease, host: 'another-host' }));
  write(sibling, 'control/heartbeat.json', JSON.stringify({ v: 1, runId: 'other', pid: 2147483647, at: '2000-01-01T00:00:00.000Z' }));
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, siblings: [sibling] }), /A run is active in another chat of this project/);
  write(sibling, 'control/owner.json', JSON.stringify(lease));
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, siblings: [sibling] })).conflicts, []);
  releaseRunLease(sibling, lease.token);
});

test('fix2: a damaged backup is unrestorable even when current content also changed', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'different');
  const p = manifest(f); fs.unlinkSync(path.join(path.dirname(manifestPath(f)), p.files[0].preimage));
  for (const force of [false, true]) assert.equal((await undoRun({ hiveDir: f.hiveDir, runId: 'run', force })).conflicts[0].code, 'unrestorable');
});

// Final review regressions.
test('fix3 item2: unrestorable files settle a point, remain reported, and do not block older points', async (t) => {
  for (const large of [false, true]) {
    const f = fixture(t); record(f, 'older', 'older');
    record(f, 'newer', 'file', large ? { ...entry(''), data: Buffer.alloc(MAX_PREIMAGE_BYTES + 1) } : entry('before'));
    for (const [id, date] of [['older', '2026-01-01'], ['newer', '2026-01-02']]) { const p = manifest(f, id); p.createdAt = date; fs.writeFileSync(manifestPath(f, id), JSON.stringify(p)); }
    if (!large) { const p = manifest(f, 'newer'); fs.unlinkSync(path.join(path.dirname(manifestPath(f, 'newer')), p.files[0].preimage)); }
    write(f.workspace, 'file', 'after'); write(f.workspace, 'older', 'after');
    const result = await undoRun({ hiveDir: f.hiveDir, runId: 'newer' });
    assert.equal(result.conflicts[0].code, 'unrestorable');
    const p = listRestorePoints(f.hiveDir).find((p) => p.runId === 'newer');
    assert.ok(p.undoneAt); assert.equal(p.remaining, 0);
    assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, runId: 'newer' })).conflicts, result.conflicts);
    assert.equal((await undoRun({ hiveDir: f.hiveDir })).runId, 'older');
  }
});

test('fix3 item2: directory removal failures warn without keeping a point open', async (t) => {
  for (const code of ['EPERM', 'EBUSY']) {
    const f = fixture(t); record(f, 'run', 'nested/file', null); write(f.workspace, 'nested/file', 'after');
    const remove = fs.rmdirSync;
    const mock = t.mock.method(fs, 'rmdirSync', (file, ...args) => { if (file === path.join(f.workspace, 'nested')) throw Object.assign(Error(code), { code }); return remove(file, ...args); });
    const result = await undoRun({ hiveDir: f.hiveDir }); mock.mock.restore();
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.warnings, [`Cannot safely remove directory: nested (${code}).`]);
    assert.ok(listRestorePoints(f.hiveDir)[0].undoneAt); assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 0);
  }
});

test('fix3 item2: older refusal explains kept changed files and the force escape', async (t) => {
  const f = fixture(t); record(f, 'old'); record(f, 'new');
  const p = manifest(f, 'old'); p.createdAt = '2000-01-01'; fs.writeFileSync(manifestPath(f, 'old'), JSON.stringify(p));
  write(f.workspace, 'file', 'human'); await undoRun({ hiveDir: f.hiveDir });
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'old' }), { message: 'Newer runs must be undone first: new. A run stays open while files changed after it are kept; undo it with --force or leave both.' });
});

test('fix3 item3: newer unreadable directory blocks force only and names the entry', async (t) => {
  const f = fixture(t); record(f, 'good'); write(f.workspace, 'file', 'human');
  const bad = path.join(f.hiveDir, 'restore-points/unreadable'); fs.mkdirSync(bad); write(bad, 'manifest.json', '{bad');
  fs.utimesSync(bad, new Date('2099-01-01'), new Date('2099-01-01'));
  await assert.rejects(undoRun({ hiveDir: f.hiveDir, runId: 'good', force: true }), { message: 'Cannot force undo while newer restore point unreadable is unreadable.' });
  assert.equal(read(f.workspace, 'file'), 'human');
  assert.equal((await undoRun({ hiveDir: f.hiveDir, runId: 'good' })).conflicts[0].code, 'changed');
  fs.utimesSync(bad, new Date(0), new Date(0));
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, runId: 'good', force: true })).restored, ['file']);
});

test('fix3 item4: first integration rollback cannot prune a committed older point', async (t) => {
  const f = fixture(t); for (let i = 0; i < 10; i++) record(f, 'old-' + i);
  const before = listRestorePoints(f.hiveDir).map((p) => p.runId);
  write(f.workspace, 'file', 'base'); const m = await manager(t, f, 'new');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(f.workspace, 'file')) throw Error('Workspace write failed'); return rename(from, to); });
  await assert.rejects(integrate(m, 'm1', (dir) => write(dir, 'file', 'candidate')), /Workspace write failed/);
  mock.mock.restore();
  assert.deepEqual(listRestorePoints(f.hiveDir).map((p) => p.runId), before);
  await integrate(m, 'm1', (dir) => write(dir, 'file', 'candidate'));
  assert.equal(listRestorePoints(f.hiveDir).length, 10);
});

test('fix3 item2: explicit settled retry reports conflicts without touching recreated directories', async (t) => {
  const f = fixture(t); record(f, 'run', 'nested/file', null); write(f.workspace, 'nested/file', 'after');
  await undoRun({ hiveDir: f.hiveDir }); fs.mkdirSync(path.join(f.workspace, 'nested'));
  const before = fs.readFileSync(manifestPath(f));
  await undoRun({ hiveDir: f.hiveDir, runId: 'run' });
  assert.ok(fs.existsSync(path.join(f.workspace, 'nested')));
  assert.deepEqual(fs.readFileSync(manifestPath(f)), before);
});

// Retryable undo failures.
test('fix4: blocked writes stay open, ignore force and retry exact original bytes', async (t) => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const f = fixture(t), original = Buffer.from([0, 255, 13, 10, 128, 65]);
    record(f, 'run', 'file', { ...entry(''), data: original }); write(f.workspace, 'file', 'after');
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(f.workspace, 'file')) throw Object.assign(Error('private contents must not appear'), { code }); return rename(from, to); });
    for (const force of [false, true]) {
      const result = await undoRun({ hiveDir: f.hiveDir, runId: 'run', force });
      assert.deepEqual(result, { runId: 'run', restored: [], removed: [], conflicts: [{ path: 'file', reason: `Could not restore the file (${code}); check the path and permissions, close programs using it and undo again`, code: 'blocked' }], warnings: [] });
      const p = manifest(f); assert.equal(p.undoneAt, null); assert.equal(p.files[0].undoneAt, null); assert.equal(p.files[0].undoUnrestorable, undefined); assert.equal(p.files[0].undoPending, true);
      assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1);
      assert.equal(read(f.workspace, 'file'), 'after'); assert.deepEqual(fs.readdirSync(f.workspace), ['file']);
    }
    mock.mock.restore();
    assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']);
    assert.deepEqual(fs.readFileSync(path.join(f.workspace, 'file')), original);
    assert.ok(manifest(f).undoneAt); assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 0);
  }
});

test('fix4: blocked unlink stays open with force and retries removal of a created file', async (t) => {
  const f = fixture(t); record(f, 'run', 'file', null); write(f.workspace, 'file', 'after');
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', (file, ...args) => { if (file === path.join(f.workspace, 'file')) throw Object.assign(Error('locked'), { code: 'EBUSY' }); return unlink(file, ...args); });
  for (const force of [false, true]) {
    const result = await undoRun({ hiveDir: f.hiveDir, runId: 'run', force });
    assert.deepEqual(result, { runId: 'run', restored: [], removed: [], conflicts: [{ path: 'file', reason: 'Could not restore the file (EBUSY); check the path and permissions, close programs using it and undo again', code: 'blocked' }], warnings: [] });
    const p = manifest(f); assert.equal(p.undoneAt, null); assert.equal(p.files[0].undoneAt, null); assert.equal(p.files[0].undoUnrestorable, undefined); assert.equal(p.files[0].undoPending, true);
    assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1); assert.equal(read(f.workspace, 'file'), 'after'); assert.deepEqual(fs.readdirSync(f.workspace), ['file']);
  }
  mock.mock.restore();
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).removed, ['file']);
  assert.deepEqual(fs.readdirSync(f.workspace), []); assert.ok(manifest(f).undoneAt); assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 0);
});

test('fix4: a failed completion save cannot mark a file undone and retries from original bytes', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const rename = fs.renameSync; let saves = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === manifestPath(f) && ++saves === 2) throw Object.assign(Error('locked'), { code: 'EBUSY' }); return rename(from, to); });
  const result = await undoRun({ hiveDir: f.hiveDir }); mock.mock.restore();
  assert.equal(result.conflicts[0].code, 'blocked'); assert.equal(read(f.workspace, 'file'), 'before');
  const p = manifest(f); assert.equal(p.undoneAt, null); assert.equal(p.files[0].undoneAt, null); assert.equal(p.files[0].undoPending, true); assert.equal(p.files[0].undoUnrestorable, undefined);
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1);
  assert.deepEqual(await undoRun({ hiveDir: f.hiveDir }), { runId: 'run', restored: [], removed: [], conflicts: [], warnings: [] });
  assert.ok(manifest(f).undoneAt); assert.equal(manifest(f).files[0].undoPending, undefined);
});

test('fix4: a repaired unsafe path is retried without force or leaking exception contents', async (t) => {
  const f = fixture(t), outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); write(outside, 'file', 'outside');
  record(f, 'run', 'nested/file'); fs.symlinkSync(outside, path.join(f.workspace, 'nested'), 'junction');
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.deepEqual(result.conflicts, [{ path: 'nested/file', reason: 'Could not restore the file: Link/reparse path rejected; check the path and permissions, close programs using it and undo again', code: 'blocked' }]);
  assert.equal(read(outside, 'file'), 'outside'); assert.equal(listRestorePoints(f.hiveDir)[0].undoneAt, null); assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1);
  fs.unlinkSync(path.join(f.workspace, 'nested')); write(f.workspace, 'nested/file', 'after');
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['nested/file']); assert.equal(read(f.workspace, 'nested/file'), 'before');
});

test('fix4: a blocked pending integration accepts its recorded pending state on retry', async (t) => {
  const f = fixture(t);
  prepareRestorePoint({ ...f, runId: 'run', changes: ['file'], before: new Map([['file', entry('before')]]), initial: new Map([['file', entry('before')]]), after: new Map([['file', entry('after')]]) });
  write(f.workspace, 'file', 'after');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(f.workspace, 'file')) throw Object.assign(Error('locked'), { code: 'EBUSY' }); return rename(from, to); });
  assert.equal((await undoRun({ hiveDir: f.hiveDir })).conflicts[0].code, 'blocked'); mock.mock.restore();
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']); assert.equal(read(f.workspace, 'file'), 'before');
});

// Release-blocking regressions.
for (const fault of ['EBUSY', 'EACCES', 'EPERM', 'EMFILE', 'Restore artifact changed']) test(`fix5: backup read ${fault} stays blocked and retries original bytes`, async (t) => {
  const f = fixture(t), original = Buffer.from([0, 255, 13, 10, 128, 65]);
  record(f, 'run', 'file', { ...entry(''), data: original }); write(f.workspace, 'file', 'after');
  const blob = path.join(path.dirname(manifestPath(f)), manifest(f).files[0].preimage), open = fs.open;
  let once = true;
  const mock = t.mock.method(fs, 'open', (file, ...args) => {
    if (file === blob && once) { once = false; throw Object.assign(Error(fault), fault.startsWith('E') ? { code: fault } : {}); }
    return open(file, ...args);
  });
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.equal(result.conflicts[0].code, 'blocked');
  assert.equal(manifest(f).files[0].undoUnrestorable, undefined); assert.equal(manifest(f).undoneAt, null);
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 1);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']); mock.mock.restore();
  assert.deepEqual(fs.readFileSync(path.join(f.workspace, 'file')), original); assert.ok(manifest(f).undoneAt);
});

for (const damage of ['missing', 'hash', 'directory', 'oversized']) test(`fix5: ${damage} backup remains unrestorable`, async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const blob = path.join(path.dirname(manifestPath(f)), manifest(f).files[0].preimage);
  if (damage === 'missing' || damage === 'directory') fs.unlinkSync(blob);
  if (damage === 'directory') fs.mkdirSync(blob);
  if (damage === 'hash') fs.writeFileSync(blob, 'BEFORE');
  if (damage === 'oversized') fs.truncateSync(blob, MAX_PREIMAGE_BYTES + 1);
  assert.equal((await undoRun({ hiveDir: f.hiveDir })).conflicts[0].code, 'unrestorable');
  assert.ok(manifest(f).undoneAt); assert.equal(read(f.workspace, 'file'), 'after');
});

test('fix5: 300-file undo keeps the 50 ms timer responsive and restores every byte', { timeout: 180000 }, async (t) => {
  const f = fixture(t), before = new Map(), after = new Map();
  for (let i = 0; i < 300; i++) { const name = `file-${i}`; before.set(name, entry(`original-${i}`)); after.set(name, entry(`written-${i}`)); write(f.workspace, name, `written-${i}`); }
  prepareRestorePoint({ ...f, runId: 'run', changes: [...before.keys()], before, initial: before, after }).commit();
  const gaps = []; let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); gaps.push(now - last); last = now; }, 50);
  let result;
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    result = await undoRun({ hiveDir: f.hiveDir });
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally { clearInterval(timer); }
  const sorted = [...gaps].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  const p95 = percentile(0.95), p99 = percentile(0.99), gap = sorted.at(-1);
  t.diagnostic(JSON.stringify({ timerGaps: gaps, p95, p99, max: gap }));
  assert.equal(result.restored.length, 300); assert.deepEqual(result.conflicts, []); assert.ok(manifest(f).undoneAt);
  for (const [name, e] of before) assert.deepEqual(fs.readFileSync(path.join(f.workspace, name)), e.data);
  // Measured p95 ~52 ms alone/loaded: 200 ms catches repeated stalls; 2 s tolerates isolated scheduler hiccups.
  assert.ok(gaps.length >= 20, 'undo must supply enough timer samples for p95');
  assert.ok(p95 < 200, `timer p95 ${p95.toFixed(2)} ms must stay below 200 ms`);
  assert.ok(gap < 2000, `maximum timer gap ${gap.toFixed(2)} ms must stay below 2000 ms`);
});

test('fix5: remaining excludes never-restorable files before undo', async (t) => {
  const f = fixture(t); record(f, 'run', 'large', { ...entry(''), data: Buffer.alloc(MAX_PREIMAGE_BYTES + 1) });
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 0);
  assert.equal(manifest(f).undoneAt, null);
  await undoRun({ hiveDir: f.hiveDir, runId: 'run' }); assert.ok(manifest(f).undoneAt);
});

for (const selection of ['default', 'older', 'explicit']) test(`fix5: ${selection} treats missing final timestamp as settled`, async (t) => {
  const f = fixture(t); record(f, 'old', 'older'); record(f, 'new');
  const old = manifest(f, 'old'); old.createdAt = '2000-01-01'; fs.writeFileSync(manifestPath(f, 'old'), JSON.stringify(old));
  const p = manifest(f, 'new'); p.files[0].undoUnrestorable = 'Invalid pre-image'; fs.writeFileSync(manifestPath(f, 'new'), JSON.stringify(p));
  write(f.workspace, 'older', 'after');
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 0);
  const result = await undoRun({ hiveDir: f.hiveDir, ...(selection === 'default' ? {} : { runId: selection === 'older' ? 'old' : 'new' }) });
  assert.equal(result.runId, selection === 'explicit' ? 'new' : 'old');
  if (selection === 'explicit') assert.ok(manifest(f, 'new').undoneAt);
  else assert.equal(read(f.workspace, 'older'), 'before');
});

for (const cause of ['hardlink', 'directory', 'parent', 'manifest']) test(`fix5: blocked ${cause} names a safe cause and retry action`, async (t) => {
  const f = fixture(t); record(f, 'run', 'nested/file'); write(f.workspace, 'nested/file', 'after');
  if (cause === 'hardlink') fs.linkSync(path.join(f.workspace, 'nested/file'), path.join(f.root, 'alias'));
  if (cause === 'directory') { fs.unlinkSync(path.join(f.workspace, 'nested/file')); fs.mkdirSync(path.join(f.workspace, 'nested/file')); }
  if (cause === 'parent') { fs.rmSync(path.join(f.workspace, 'nested'), { recursive: true }); write(f.workspace, 'nested', 'parent file'); }
  if (cause === 'manifest') {
    const rename = fs.renameSync; let once = true;
    t.mock.method(fs, 'renameSync', (from, to) => { if (to === manifestPath(f) && once) { once = false; throw Error('Restore manifest limit exceeded'); } return rename(from, to); });
  }
  const c = (await undoRun({ hiveDir: f.hiveDir, force: true })).conflicts[0];
  assert.equal(c.code, 'blocked'); assert.match(c.reason, /undo again/);
  assert.match(c.reason, { hardlink: /hardlink/i, directory: /not a regular file|directory/i, parent: /parent|ENOTDIR/i, manifest: /manifest limit/i }[cause]);
  assert.ok(!c.reason.includes(f.root)); assert.ok(!c.reason.includes('parent file'));
});

test('fix5: pruning enumeration failure cannot roll back a committed integration', async (t) => {
  const f = fixture(t); write(f.workspace, 'file', 'base'); const m = await manager(t, f);
  const readdir = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (dir, ...args) => { if (dir === path.join(f.hiveDir, 'restore-points')) throw Object.assign(Error('scanner'), { code: 'EACCES' }); return readdir(dir, ...args); });
  await integrate(m, 'm1', (dir) => write(dir, 'file', 'committed'));
  mock.mock.restore(); assert.equal(read(f.workspace, 'file'), 'committed');
  assert.equal(manifest(f).files[0].pending, undefined);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']); assert.equal(read(f.workspace, 'file'), 'base');
});

test('fix5: conflict continues and directory removals each yield an event-loop turn', async (t) => {
  const f = fixture(t), before = new Map(), after = new Map();
  for (let i = 0; i < 4; i++) { before.set(`conflict-${i}`, entry(`before-${i}`)); after.set(`conflict-${i}`, entry('after')); }
  for (let i = 0; i < 4; i++) after.set(`dir-${i}/new`, entry('after'));
  prepareRestorePoint({ ...f, runId: 'run', changes: [...after.keys()], before, initial: before, after }).commit();
  for (const [name] of after) write(f.workspace, name, name.startsWith('conflict') ? 'human' : 'after');
  const open = fs.open, remove = fs.rmdirSync; let reading = false, removing = false, reads = 0, removals = 0;
  t.mock.method(fs, 'open', (file, ...args) => {
    if (String(file).includes(path.sep + 'preimages' + path.sep)) {
      assert.equal(reading, false, 'conflict continue must yield before the next file'); reads++;
      reading = true; setImmediate(() => { reading = false; });
    }
    return open(file, ...args);
  });
  t.mock.method(fs, 'rmdirSync', (file, ...args) => {
    if (String(file).startsWith(f.workspace + path.sep)) {
      assert.equal(removing, false, 'directory pass must yield before the next directory'); removals++;
      removing = true; setImmediate(() => { removing = false; });
    }
    return remove(file, ...args);
  });
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.equal(reads, 4); assert.equal(removals, 4);
  assert.deepEqual(result.conflicts.map((c) => c.code), Array(4).fill('changed')); assert.deepEqual(result.warnings, []);
  assert.equal(result.removed.length, 4);
});

function tree(root) {
  return fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map((e) => e.isDirectory() ? [e.name, tree(path.join(root, e.name))] : [e.name, fs.readFileSync(path.join(root, e.name)).toString('hex')]);
}

test('fix6 A: file to directory integrates and one undo restores the exact tree', async (t) => {
  const f = fixture(t); write(f.workspace, 'a', 'original'); const before = tree(f.workspace), m = await manager(t, f);
  await integrate(m, 'm1', (dir) => { fs.unlinkSync(path.join(dir, 'a')); write(dir, 'a/b', 'created'); });
  assert.equal(read(f.workspace, 'a/b'), 'created'); assert.equal(listRestorePoints(f.hiveDir)[0].files, 2);
  assert.deepEqual(manifest(f).files.map((e) => e.path), ['a', 'a/b']);
  const preview = await previewUndo({ ...f, history: [{ runId: 'run', number: 1 }] });
  assert.deepEqual(preview.attempts[0].files, [{ path: 'a/b', action: 'remove' }, { path: 'a', action: 'restore' }]);
  assert.deepEqual(await undoRun({ hiveDir: f.hiveDir }), { runId: 'run', restored: ['a'], removed: ['a/b'], conflicts: [], warnings: [] });
  assert.deepEqual(tree(f.workspace), before);
});

test('fix6 A: directory to file keeps the released integration refusal and tree', async (t) => {
  const f = fixture(t); write(f.workspace, 'a/b', 'original'); const before = tree(f.workspace), m = await manager(t, f);
  await assert.rejects(integrate(m, 'm1', (dir) => { fs.rmSync(path.join(dir, 'a'), { recursive: true }); write(dir, 'a', 'created'); }), /Not an independent regular file: a/);
  assert.deepEqual(tree(f.workspace), before); assert.deepEqual(listRestorePoints(f.hiveDir), []);
});

test('fix6 A: reverse-shaped point removes the created file before recreating original parents', async (t) => {
  const f = fixture(t); write(f.workspace, 'a/b', 'original'); const before = tree(f.workspace);
  const initial = new Map([['a/b', entry('original')]]), after = new Map([['a', entry('created')]]);
  prepareRestorePoint({ ...f, runId: 'run', changes: ['a', 'a/b'], before: initial, initial, after }).commit();
  fs.rmSync(path.join(f.workspace, 'a'), { recursive: true }); write(f.workspace, 'a', 'created');
  assert.deepEqual(manifest(f).files.map((e) => e.path), ['a', 'a/b']);
  assert.deepEqual(await undoRun({ hiveDir: f.hiveDir }), { runId: 'run', restored: ['a/b'], removed: ['a'], conflicts: [], warnings: [] });
  assert.deepEqual(tree(f.workspace), before);
});

for (const damage of ['link', 'preimages-file']) test(`fix6 A: ${damage} backup is permanently unrestorable`, async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const blob = path.join(path.dirname(manifestPath(f)), manifest(f).files[0].preimage); fs.unlinkSync(blob);
  if (damage === 'link') { fs.mkdirSync(path.join(f.root, 'outside')); fs.symlinkSync(path.join(f.root, 'outside'), blob, 'junction'); }
  else { fs.rmdirSync(path.dirname(blob)); fs.writeFileSync(path.dirname(blob), 'not a directory'); }
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).conflicts, [{ path: 'file', reason: 'Invalid pre-image', code: 'unrestorable' }]);
  assert.ok(manifest(f).undoneAt); assert.equal(read(f.workspace, 'file'), 'after');
});

test('fix6 B: listing separates open, undone and unrestorable files before and after undo', async (t) => {
  const f = fixture(t), large = { ...entry(''), data: Buffer.alloc(MAX_PREIMAGE_BYTES + 1) };
  const initial = new Map([['large', large], ['one', entry('before')], ['two', entry('before')]]), after = new Map([...initial.keys()].map((name) => [name, entry('after')]));
  prepareRestorePoint({ ...f, runId: 'run', changes: [...initial.keys()], before: initial, initial, after }).commit();
  for (const name of initial.keys()) write(f.workspace, name, name === 'two' ? 'human' : 'after');
  const counts = () => { const { files, remaining, undone, unrestorable } = listRestorePoints(f.hiveDir)[0]; return { files, remaining, undone, unrestorable }; };
  assert.deepEqual(counts(), { files: 3, remaining: 2, undone: 0, unrestorable: 1 });
  await undoRun({ hiveDir: f.hiveDir }); assert.deepEqual(counts(), { files: 3, remaining: 1, undone: 1, unrestorable: 1 });
  await undoRun({ hiveDir: f.hiveDir, force: true }); assert.deepEqual(counts(), { files: 3, remaining: 0, undone: 2, unrestorable: 1 });
});

test('fix6 B: default undo reports and settles a point with no backups', async (t) => {
  const f = fixture(t); record(f, 'run', 'large', { ...entry(''), data: Buffer.alloc(MAX_PREIMAGE_BYTES + 1) });
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).conflicts, [{ path: 'large', reason: 'Pre-image exceeds 16777216 bytes', code: 'unrestorable' }]);
  assert.ok(manifest(f).undoneAt);
});

test('fix7: a changed child must be resolved before undo can restore the file above its directory', async (t) => {
  const f = fixture(t), initial = new Map([['a', entry('original')]]), after = new Map([['a/b', entry('created')]]);
  prepareRestorePoint({ ...f, runId: 'run', changes: ['a', 'a/b'], before: initial, initial, after }).commit();
  write(f.workspace, 'a/b', 'human');
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.equal(result.conflicts.find((c) => c.path === 'a/b').code, 'changed');
  const blocked = result.conflicts.find((c) => c.path === 'a');
  assert.equal(blocked.code, 'blocked');
  assert.equal(blocked.reason, 'Could not restore the file; resolve the changed conflict below this directory first');
  assert.doesNotMatch(blocked.reason, /undo again/);
  assert.equal(read(f.workspace, 'a/b'), 'human');
  assert.equal(listRestorePoints(f.hiveDir)[0].remaining, 2);
});

// Undo flushes must leave the event loop available without weakening the journal.
test('undo awaits asynchronous flushes and keeps the pending journal retryable on flush failure', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const flush = fs.fsync; let calls = 0, ticked = false;
  const mock = t.mock.method(fs, 'fsync', (fd, callback) => {
    if (calls++ > 0) return flush(fd, callback);
    setTimeout(() => { ticked = true; }, 10);
    setTimeout(() => callback(Object.assign(Error('disk failure'), { code: 'EIO' })), 40);
  });
  const result = await undoRun({ hiveDir: f.hiveDir });
  mock.mock.restore();
  assert.ok(calls > 0, 'undo must use asynchronous flushes'); assert.ok(ticked);
  assert.equal(result.conflicts[0].code, 'blocked');
  assert.equal(read(f.workspace, 'file'), 'after'); assert.equal(manifest(f).files[0].undoneAt, null);
  assert.equal(fs.fsync, flush);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']);
  assert.equal(read(f.workspace, 'file'), 'before');
});

test('undo rechecks user content after an asynchronous workspace flush before renaming', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const open = fs.open, flush = fs.fsync, workspaceFds = new Set(); let edited = false;
  t.mock.method(fs, 'open', (file, ...args) => {
    const callback = args.pop();
    return open(file, ...args, (error, fd) => {
      if (String(file).startsWith(f.workspace + path.sep) && path.basename(String(file)).startsWith('.scranton-')) workspaceFds.add(fd);
      else workspaceFds.delete(fd);
      callback(error, fd);
    });
  });
  const mock = t.mock.method(fs, 'fsync', (fd, callback) => {
    if (workspaceFds.has(fd) && !edited) { edited = true; write(f.workspace, 'file', 'human'); }
    flush(fd, callback);
  });
  const result = await undoRun({ hiveDir: f.hiveDir }); mock.mock.restore();
  assert.ok(edited); assert.equal(result.conflicts[0].code, 'changed');
  assert.equal(read(f.workspace, 'file'), 'human');
  assert.equal(manifest(f).files[0].undoPending, true); assert.equal(manifest(f).undoneAt, null);
  assert.deepEqual(fs.readdirSync(f.workspace), ['file']);
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir, force: true })).restored, ['file']);
  assert.equal(read(f.workspace, 'file'), 'before');
});

test('undo yields during delayed path metadata and rejects a backup changed during an async read', async (t) => {
  const f = fixture(t); record(f, 'run'); write(f.workspace, 'file', 'after');
  const blob = path.join(path.dirname(manifestPath(f)), manifest(f).files[0].preimage);
  const lstat = fs.lstat, open = fs.open, readAsync = fs.read;
  let delayed = false, ticked = false, changed = false, backupFd;
  t.mock.method(fs, 'lstat', (file, ...args) => {
    if (file !== blob || delayed) return lstat(file, ...args);
    delayed = true;
    setTimeout(() => { ticked = true; }, 10);
    setTimeout(() => lstat(file, ...args), 80);
  });
  t.mock.method(fs, 'open', (file, ...args) => {
    const callback = args.pop();
    return open(file, ...args, (error, fd) => {
      if (file === blob) backupFd = fd;
      callback(error, fd);
    });
  });
  t.mock.method(fs, 'read', (fd, ...args) => {
    const callback = args.pop();
    return readAsync(fd, ...args, (error, ...values) => {
      if (fd === backupFd && !changed) { changed = true; fs.writeFileSync(blob, 'tampered'); }
      callback(error, ...values);
    });
  });
  const result = await undoRun({ hiveDir: f.hiveDir });
  assert.ok(delayed && ticked && changed);
  assert.equal(result.conflicts[0].code, 'blocked');
  assert.match(result.conflicts[0].reason, /artifact changed/);
  assert.equal(read(f.workspace, 'file'), 'after');
  assert.equal(manifest(f).files[0].undoUnrestorable, undefined);
  fs.writeFileSync(blob, 'before');
  assert.deepEqual((await undoRun({ hiveDir: f.hiveDir })).restored, ['file']);
  assert.equal(read(f.workspace, 'file'), 'before');
});
