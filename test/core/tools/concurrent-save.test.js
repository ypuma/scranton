import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runTool } from '../../../src/core/tools/index.js';
import { prepareTool } from '../../../src/core/tools/schema.js';
import { planMutation } from '../../../src/core/tools/files.js';

function setup(t, exists = true) {
  const base = path.resolve('.scratch/tools-tests');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'save-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, 'test');
  if (exists) fs.writeFileSync(file, 'original');
  const controller = new AbortController();
  const writes = [];
  const ctx = { root, signal: controller.signal, allow: ['write', 'edit'], onWrite: path => writes.push(path) };
  async function run(tool, guarded = true) {
    const input = { path: 'test', ...(tool === 'edit' ? { oldText: 'original', newText: 'changed' } : { content: 'changed' }) };
    const plan = guarded ? await planMutation(tool, prepareTool(tool, input, ctx.allow), ctx) : undefined;
    return runTool(tool, input, { ...ctx, mutationIntent: plan });
  }
  return { file, root, run, writes, controller };
}

for (const mode of ['edit', 'write', 'create']) {
  for (const phase of ['staging', 'retry']) test(mode + ' preserves a simultaneous editor save during ' + phase, async t => {
    const { run, file, writes, root } = setup(t, mode !== 'create');
    const write = fs.writeFileSync, rename = fs.renameSync;
    let saves = 0;
    function save() { write(file, 'from IDE'); saves++; }
    if (phase === 'staging') {
      t.mock.method(fs, 'writeFileSync', (fd, ...args) => {
        const value = write(fd, ...args);
        if (typeof fd === 'number' || String(fd).endsWith('.tmp')) save();
        return value;
      });
    } else {
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === file && !saves) {
          save();
          throw Object.assign(new Error('busy fixture'), { code: 'EBUSY' });
        }
        return rename(from, to);
      });
    }
    const result = await run(mode === 'edit' ? 'edit' : 'write');
    assert.equal(saves, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'from IDE');
    assert.equal(result.isError, true);
    assert.equal(result.details.conflict, true);
    assert.deepEqual(writes, []);
    assert.deepEqual(fs.readdirSync(root), ['test']);
  });
}

test('busy rename retries yield to an abort and preserve the original', async t => {
  const { run, file, root, controller, writes } = setup(t);
  const rename = fs.renameSync;
  let tries = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && !tries++) {
      setImmediate(() => controller.abort());
      throw Object.assign(new Error('busy fixture'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  const result = await run('write');
  assert.equal(tries, 1);
  assert.match(result.content, /abort/i);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(root), ['test']);
});

test('busy retry still commits when unchanged and holds the per-file queue', async t => {
  const { run, file, root, writes } = setup(t);
  const rename = fs.renameSync;
  let tries = 0, later;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && !tries++) {
      later = runTool('write', { path: 'test', content: 'later' }, { root, allow: ['write'] });
      throw Object.assign(new Error('busy fixture'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  const first = await run('edit'), second = await later;
  assert.ok(!first.isError && !second.isError);
  assert.deepEqual(writes, [file]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'later');
  assert.deepEqual(fs.readdirSync(root), ['test']);
});

for (const stage of ['retry', 'cancel']) test('a substituted temporary file survives ' + stage, async t => {
  const { run, file, controller, writes } = setup(t);
  const rename = fs.renameSync;
  let staged;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== file || staged) return rename(from, to);
    staged = from;
    fs.writeFileSync(from + '.new', 'foreign');
    rename(from + '.new', from);
    if (stage === 'cancel') controller.abort();
    throw Object.assign(new Error('busy fixture'), { code: 'EBUSY' });
  });
  const result = await run('write');
  assert.equal(result.isError, true);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign');
});

for (const stage of ['in place', 'replaced']) test('a streamed read reports a file changed ' + stage, async t => {
  const { file, root } = setup(t);
  fs.writeFileSync(file, 'A'.repeat(256 * 1024) + '\nfrom A');
  const open = fs.promises.open;
  let changes = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    handle.read = async (...call) => {
      const result = await read(...call);
      if (!changes++) {
        const to = stage === 'in place' ? file : file + '.save';
        fs.writeFileSync(to, 'B'.repeat(256 * 1024) + '\nfrom B');
        fs.utimesSync(to, 1000000000, 1000000000);
        if (to !== file) fs.renameSync(to, file);
      }
      return result;
    };
    return handle;
  });
  const result = await runTool('read', { path: 'test', offset: 2 }, { root, allow: ['read'] });
  assert.ok(changes);
  assert.equal(result.isError, true);
  assert.match(result.content, /changed during read/i);
});

for (const name of ['edit', 'write']) test(name + ' can replace a long filename without appending to the basename', { skip: process.platform === 'win32' }, async t => {
  const { root } = setup(t, false);
  const target = 'x'.repeat(232) + '.txt', file = path.join(root, target);
  fs.writeFileSync(file, 'original');
  const args = { path: target, ...(name === 'edit' ? { edits: [{ oldText: 'original', newText: 'changed' }] } : { content: 'changed' }) };
  const ctx = { root, allow: [name] };
  const mutationIntent = await planMutation(name, args, ctx);
  const result = await runTool(name, args, { ...ctx, mutationIntent });
  assert.equal(result.isError, false, result.content);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
  assert.deepEqual(fs.readdirSync(root), [target]);
});

test('a failed write notification cannot misreport an already-committed replacement', async t => {
  const { root, file } = setup(t);
  const result = await runTool('write', { path: 'test', content: 'committed' }, {
    root, allow: ['write'], onWrite() { throw Error('private observer data'); },
  });
  assert.equal(fs.readFileSync(file, 'utf8'), 'committed');
  assert.equal(result.isError, false);
  assert.match(result.content, /wrote.*notification/i);
  assert.doesNotMatch(result.content, /private observer data/);
  assert.equal(result.details.files[0].path, file);
  assert.equal(result.details.notificationFailed, true);
});

test('digest-only planning for a large overwrite yields and responds to an abort', async t => {
  const { root, file, controller } = setup(t);
  fs.truncateSync(file, 8 * 1024 ** 2);
  const abort = setImmediate(() => controller.abort());
  const plan = await planMutation('write', { path: 'test', content: 'replacement' }, { root, signal: controller.signal });
  clearImmediate(abort);
  assert.match(plan.error ?? '', /aborted/i);
  assert.equal(fs.statSync(file).size, 8 * 1024 ** 2);
});

test('an original swapped during intent capture never becomes the expected revision', async t => {
  const { root, file } = setup(t);
  const open = fs.promises.open;
  let changed = false;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (!changed && args[0] === file) {
      changed = true;
      fs.writeFileSync(file + '.new', 'updated!');
      fs.renameSync(file + '.new', file);
    }
    return handle;
  });
  const result = await planMutation('write', { path: 'test', content: 'replacement' }, { root });
  assert.equal(changed, true);
  assert.match(result.error ?? '', /changed/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated!');
});

test('an unsuccessful flush leaves the original in place and removes only our own stage', async t => {
  const { file, root, run, writes } = setup(t);
  t.mock.method(fs, 'fsync', (_fd, callback) => callback(Object.assign(Error('could not sync'), { code: 'EIO' })));
  const result = await run('write');
  assert.equal(result.isError, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(root), ['test']);
  assert.deepEqual(writes, []);
});

test('the staged file is flushed before rename and a directory flush cannot undo a commit', async t => {
  const { file, run } = setup(t);
  const calls = [], rename = fs.renameSync, sync = fs.fsync;
  t.mock.method(fs, 'fsync', (fd, cb) => {
    if (fs.fstatSync(fd).isDirectory()) {
      calls.push('directory');
      return cb(Error('not supported'));
    }
    calls.push('file');
    return sync(fd, cb);
  });
  t.mock.method(fs, 'renameSync', (...args) => { calls.push('rename'); return rename(...args); });
  const result = await run('edit');
  assert.equal(result.isError, false);
  assert.deepEqual(calls, process.platform === 'win32' ? ['file', 'rename'] : ['file', 'rename', 'directory']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
  if (process.platform !== 'win32') assert.equal(result.details.directorySyncFailed, true);
});

for (const partial of [false, true]) test('legacy staged files are recovered only with a full hash match, partial ' + partial, async t => {
  const { root, file } = setup(t);
  const args = { path: 'test', content: 'replacement' };
  const ctx = { root, allow: ['write'] };
  const { file: destination, before, after, nonce } = await planMutation('write', args, ctx);
  const stage = file + '.' + nonce + '.tmp';
  fs.writeFileSync(stage, partial ? 'repl' : args.content);
  const result = await runTool('write', args, { ...ctx, mutationIntent: { file: destination, before, after, nonce } });
  assert.equal(result.isError, partial);
  assert.equal(fs.readFileSync(file, 'utf8'), partial ? 'original' : args.content);
  if (partial) {
    assert.equal(result.details.conflict, true);
    assert.equal(fs.readFileSync(stage, 'utf8'), 'repl');
  } else assert.equal(fs.existsSync(stage), false);
});

test('a prepared overwrite still compares final bytes even if a changed file has matching metadata', async t => {
  const { root, file, writes } = setup(t);
  const { revisionId } = await import('../../../src/core/tools/file-revision.js');
  const args = { path: 'test', content: 'replacement' };
  const ctx = { root, allow: ['write'], onWrite: path => writes.push(path) };
  const mutationIntent = await planMutation('write', args, ctx);
  fs.writeFileSync(file, 'changed!');
  // Simulate a filesystem unable to distinguish the two metadata snapshots.
  mutationIntent.revision = revisionId(fs.lstatSync(file));
  const result = await runTool('write', args, { ...ctx, mutationIntent });
  assert.equal(result.isError, true);
  assert.equal(result.details.conflict, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed!');
  assert.deepEqual(fs.readdirSync(root), ['test']);
  assert.deepEqual(writes, []);
});

test('a different temporary file installed during flush cannot be committed or cleaned up', async t => {
  const { file, root, run, writes } = setup(t);
  const sync = fs.fsync;
  let stage;
  t.mock.method(fs, 'fsync', (fd, cb) => {
    if (!stage) {
      stage = path.join(root, fs.readdirSync(root).find(n => n.endsWith('.tmp')));
      fs.writeFileSync(stage + '.new', 'someone else');
      fs.renameSync(stage + '.new', stage);
    }
    sync(fd, cb);
  });
  const result = await run('write');
  assert.equal(result.isError, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.equal(fs.readFileSync(stage, 'utf8'), 'someone else');
  assert.deepEqual(writes, []);
});

for (const name of ['write', 'edit']) test(name + ' retains the reviewed bytes when metadata cannot identify a newer save', async t => {
  const { root, file } = setup(t);
  const { revisionId } = await import('../../../src/core/tools/file-revision.js');
  const { reviewTarget } = await import('../../../src/core/tools/files.js');
  const args = { path: 'test', ...(name === 'edit' ? { edits: [{ oldText: 'orig', newText: 'final' }] } : { content: 'replacement' }) };
  const ctx = { root, allow: ['read', name], canRead: true, reads: new Map() };
  const review = await reviewTarget(name, args, ctx);
  assert.ok(!review.error, review.error);
  // A concurrent save after approval that shares coarse metadata.
  fs.writeFileSync(file, 'origIDE!');
  review.reviewed = revisionId(fs.lstatSync(file));
  const mutationIntent = await planMutation(name, args, { ...ctx, ...review });
  const result = mutationIntent.error ? mutationIntent : await runTool(name, args, { ...ctx, mutationIntent });
  assert.equal(result.conflict || result.details?.conflict, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'origIDE!');
  assert.deepEqual(fs.readdirSync(root), ['test']);
});
