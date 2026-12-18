import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runTool } from '../../../src/core/tools/index.js';
import { createReadIndex } from '../../../src/core/tools/read-index.js';

const block = 16 * 1024;
const text = 'λ'.repeat(20) + '🪵'.repeat(9) + 'english\r\n';
const content = '\ufeff' + text.repeat(6400);
const bytes = Buffer.byteLength(content);
const ordinary = { offset: 3200 }, clipped = { offset: 3200, limit: 3 };
const posix = { skip: !['darwin', 'linux'].includes(process.platform) };

function setup(t, options = {}) {
  const parent = path.resolve('.scratch/tools-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'indexed-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, 'test');
  fs.writeFileSync(file, content);
  const counters = { bytes: 0 };
  const make = ({ value = 5000 } = {}) => createReadIndex({ now: () => Date.now() + value, ...options });
  const index = make();
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    handle.read = async (buffer, from, length, at) => {
      const result = await read(buffer, from, Math.min(counters.short || Infinity, length), at);
      counters.bytes += result.bytesRead;
      counters.onRead?.(at);
      return result;
    };
    return handle;
  });
  const call = (args = {}, extra = {}) => {
    counters.bytes = 0;
    return runTool('read', { path: 'test', ...args }, { root, allow: ['read'], readIndex: index, ...extra });
  };
  return { root, file, call, make, counters };
}

test('repeated reads use a bounded number of bytes and expose identical text, notices and details', posix, async t => {
  const { call, counters } = setup(t);
  const first = await call(ordinary);
  assert.equal(first.isError, false);
  assert.equal(counters.bytes, bytes);
  assert.match(first.content, /^λ/);
  assert.deepEqual(await call(ordinary), first);
  assert.ok(counters.bytes <= 80 * 1024);
  assert.ok(counters.bytes >= first.details.truncation.outputBytes);
  counters.short = 769;
  for (const args of [ordinary, clipped, { offset: 1, limit: 1 }, { offset: 6400, limit: 1 },
    { offset: 6401 }, { offset: 6402 }, { offset: 6300, limit: 20 },
    { offset: 3671, byteOffset: 49, byteLimit: 7 }, { offset: 6400, byteOffset: 80 },
    { offset: 169, byteOffset: Number.MAX_SAFE_INTEGER }]) {
    const expected = await call(args, { readIndex: null });
    assert.equal(counters.bytes, bytes);
    const hot = await call(args);
    assert.deepEqual(hot, expected, JSON.stringify(args));
    assert.ok(counters.bytes <= 96 * 1024, counters.bytes);
  }
});

test('same-length changes, replacement, revoked access, links and non-files cannot reuse an old result', posix, async t => {
  const { file, call, counters } = setup(t);
  assert.equal((await call(clipped)).isError, false);
  const changed = content.replaceAll('λ', 'ü').replaceAll('english', 'changed');
  const times = fs.statSync(file);
  fs.writeFileSync(file, changed);
  fs.utimesSync(file, times.atime, times.mtime);
  const after = await call(clipped);
  assert.match(after.content, /^ü/);
  assert.equal(counters.bytes, bytes);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, content);
  assert.match((await call(clipped)).content, /^λ/);
  assert.equal(counters.bytes, bytes);
  assert.match((await call(clipped, { allow: [] })).content, /not allowed/);
  assert.equal(counters.bytes, 0);
  fs.unlinkSync(file);
  fs.symlinkSync(file + '.old', file);
  assert.match((await call(clipped)).content, /link/i);
  assert.equal(counters.bytes, 0);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match((await call(clipped)).content, /regular file/i);
});

test('every page is read and hashed from scratch for writers, including after a warm read', async t => {
  const { call, counters } = setup(t);
  await call(clipped);
  for (const args of [ordinary, clipped, { offset: 4225, byteOffset: 4 }]) {
    const page = await call(args, { reads: new Map(), allow: ['read', 'write'] });
    assert.equal(page.isError, false);
    assert.equal(counters.bytes, bytes);
    assert.equal(page.details.observed.digest, createHash('sha256').update(content).digest('hex'));
  }
});

test('fresh, future or small revisions are always scanned', async t => {
  const { call, file, counters, make } = setup(t);
  for (const value of [-10000, 0, 1000]) {
    const readIndex = make({ value });
    for (let i = 0; i < 2; i++) {
      assert.equal((await call(clipped, { readIndex })).isError, false);
      assert.equal(counters.bytes, bytes);
    }
  }
  fs.writeFileSync(file, text.repeat(2000));
  for (let i = 0; i < 2; i++) {
    await call(ordinary);
    assert.equal(counters.bytes, Buffer.byteLength(text) * 2000);
  }
});

test('an aborted or concurrently replaced page cannot publish an index or return data', posix, async t => {
  const { call, file, counters } = setup(t);
  const controller = new AbortController();
  counters.onRead = () => controller.abort(new Error('Interrupt the page'));
  assert.match((await call(clipped, { signal: controller.signal })).content, /Interrupt/);
  counters.onRead = null;
  assert.equal((await call(clipped)).isError, false);
  assert.equal(counters.bytes, bytes);
  counters.onRead = () => {
    counters.onRead = null;
    fs.renameSync(file, file + '.saved');
    fs.writeFileSync(file, content);
  };
  assert.match((await call(ordinary)).content, /changed/);
  assert.ok(counters.bytes <= 80 * 1024);
  assert.equal((await call(ordinary)).isError, false);
  assert.equal(counters.bytes, bytes);
  const signal = new AbortController();
  counters.onRead = () => signal.abort(new Error('Interrupted'));
  assert.match((await call(ordinary, { signal: signal.signal })).content, /Interrupted/);
});

for (const options of [{ maxFiles: 2 }, { maxBytes: 2 * Math.ceil(bytes / block) * 4 }]) {
  test('old entries are evicted in access order, ' + JSON.stringify(options), posix, async t => {
    const { call, file, counters } = setup(t, options);
    for (const id of ['a', 'b', 'c']) fs.writeFileSync(file + id, content);
    for (const [id, warm] of [['a', false], ['b', false], ['a', true], ['c', false], ['a', true], ['b', false]]) {
      const result = await call({ ...clipped, path: 'test' + id });
      assert.equal(result.isError, false);
      assert.equal(counters.bytes < bytes, warm, id);
    }
  });
}

test('cold and warm pages agree on whether a final line ends in LF even when the LF is clipped', posix, async t => {
  const { call, file, counters } = setup(t);
  for (const ending of ['\n', '']) {
    fs.writeFileSync(file, 'a\n'.repeat(150000) + 'hello' + ending);
    for (const args of [{ offset: 150001 }, { offset: 150001, byteOffset: 2 }]) {
      const expected = await call(args, { readIndex: null, limits: { readMaxBytes: 5 } });
      for (let i = 0; i < 2; i++) {
        const out = await call(args, { limits: { readMaxBytes: 5 } });
        assert.deepEqual(out, expected);
        if (i) assert.ok(counters.bytes < 96 * 1024);
        if (ending) assert.match(out.content, /final newline present/i);
        else if (args.byteOffset) assert.match(out.content, /no final newline/i);
        else assert.equal(out.content, 'hello');
      }
    }
  }
});
