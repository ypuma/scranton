import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runTool, toolDefinitions } from '../../../src/core/tools/index.js';

function setup(t, value, options = {}) {
  const base = path.resolve('.scratch/tools-tests');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'reading-')), file = path.join(root, 'test');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.writeFileSync(file, value);
  const call = (args = {}, extra = {}) => runTool('read', { path: 'test', ...args }, { root, allow: ['read'], ...options, ...extra });
  return { root, file, call };
}
const digest = text => createHash('sha256').update(text).digest('hex');

test('an oversized line offers a bounded read-only continuation with no need for a shell', async t => {
  const { call } = setup(t, 'ordinary\n' + 'x'.repeat(70000) + '\nnext');
  const line = await call({ offset: 2 });
  assert.equal(line.isError, false);
  assert.match(line.content, /Line 2 exceeds.*offset=2, byteOffset=0/);
  assert.doesNotMatch(line.content, /shell|xxx/);
  assert.equal(line.details.truncated, true);
  const [definition] = toolDefinitions(['read']);
  assert.equal(definition.parameters.properties.byteOffset.minimum, 0);
  assert.equal(definition.parameters.properties.byteLimit.minimum, 1);
});

for (const [label, value, line, expected] of [
  ['BOM and CRLF', '\ufeffü😀x日本\r\nnext', 1, 'ü😀x日本\r'],
  ['last line', 'short\n中😀\tend', 2, '中😀\tend'],
  ['CR-only', 'a\rb\rc\r', 1, 'a\rb\rc\r'],
  ['UTF-8 across chunks', 'head\n' + 'ä😀a'.repeat(40010) + '\nlast\n', 2, 'ä😀a'.repeat(40010)]
]) test('reassemble one byte-paged line without splitting text, ' + label, async t => {
  const { call } = setup(t, value, { reads: new Map() });
  const total = Buffer.byteLength(expected);
  let byteOffset = 0, text = '';
  const byteLimit = total > 10000 ? 8001 : 4;
  do {
    const page = await call({ offset: line, byteOffset, byteLimit });
    assert.ok(!page.isError, page.content.slice(-180));
    const { truncation, observed } = page.details;
    assert.equal(observed.digest, digest(value));
    assert.equal(truncation.outputBytes, Buffer.byteLength(truncation.content));
    assert.ok(truncation.outputBytes > 0 && truncation.outputBytes <= byteLimit);
    assert.ok(truncation.content.isWellFormed());
    assert.doesNotMatch(truncation.content, /[\n\ufffd]/);
    assert.equal(truncation.totalBytes, total);
    assert.ok(page.content.startsWith(truncation.content));
    assert.equal(truncation.byteOffset, byteOffset);
    text += truncation.content;
    byteOffset += truncation.outputBytes;
    if (byteOffset < total) {
      assert.ok(page.content.includes('offset=' + line + ', byteOffset=' + byteOffset));
      assert.equal(page.details.truncated, true);
    } else {
      assert.doesNotMatch(page.content, /byteOffset=/);
      if (line < observed.total) assert.ok(page.content.includes('offset=' + (line + 1)));
    }
  } while (byteOffset < total);
  assert.equal(text, expected);
});

test('a continuation aligns mid-codepoint starts, refuses non-progress and cannot cross lines', async t => {
  const { call } = setup(t, 'abc😀üa\nsecret second line');
  for (const byteOffset of [3, 4, 5, 6]) {
    const page = await call({ byteOffset, byteLimit: 4 });
    assert.equal(page.isError, false);
    assert.equal(page.details.truncation.content, '😀');
    assert.equal(page.details.truncation.byteOffset, 3);
    assert.match(page.content, /byteOffset=7/);
  }
  for (const [args, pattern] of [
    [{ byteOffset: 3, byteLimit: 2 }, /character|UTF-8/],
    [{ byteOffset: 10 }, /10 bytes/],
    [{ byteOffset: 77 }, /10 bytes/],
    [{ byteOffset: Number.MAX_SAFE_INTEGER }, /10 bytes/],
    [{ byteOffset: -1 }, /at least 0/],
    [{ byteOffset: 1, byteLimit: 0 }, /at least 1/],
    [{ byteOffset: 0, limit: 3 }, /one line/],
    [{ byteLimit: 10 }, /byteOffset/],
    [{ offset: 3, byteOffset: 0 }, /beyond end/]
  ]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.match(result.content, pattern);
    assert.doesNotMatch(result.content, /secret second/);
  }
});

test('byte paging respects hard limits, original file validation and approval argument types', async t => {
  const { call, file } = setup(t, 'abcdef');
  const page = await call({ byteOffset: 1, byteLimit: 9999 }, { limits: { readMaxBytes: 2 } });
  assert.equal(page.isError, false);
  assert.equal(page.details.truncation.content, 'bc');
  for (const bytes of [Buffer.from('abc\0def'), Buffer.from([255,216,255,1,2]), Buffer.from([252,88,89])]) {
    fs.writeFileSync(file, bytes);
    const bad = await call({ byteOffset: 0 });
    assert.equal(bad.isError, true);
    assert.match(bad.content, /binary|image|UTF-8/i);
  }
  assert.equal((await call({ byteOffset: '0' })).isError, true);
  assert.equal((await call({ path: '../test', byteOffset: 0 })).isError, true);
});

test('short reads during the first chunk cannot bypass BOM, binary checks or byte counts', async t => {
  const { file, call } = setup(t, '\ufeff😀abc\nnext');
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    handle.read = (buffer, offset, length, at) => read(buffer, offset, Math.min(1, length), at);
    return handle;
  });
  const page = await call({ limit: 1 });
  assert.ok(page.content.startsWith('😀abc'), JSON.stringify(page.content));
  assert.equal((await call({ byteOffset: 2, byteLimit: 4 })).details.truncation.content, '😀');
  fs.writeFileSync(file, 'ab\0xyz');
  assert.match((await call()).content, /binary/i);
});

for (const newline of ['', '\n']) test('the final byte page discloses a final newline, present=' + Boolean(newline), async t => {
  const { call } = setup(t, 'x'.repeat(70000) + newline, { reads: new Map() });
  const result = await call({ byteOffset: 51200 });
  assert.equal(result.isError, false);
  assert.equal(result.details.truncation.totalBytes, 70000);
  assert.equal(result.details.truncation.content, 'x'.repeat(18800));
  assert.equal(result.details.observed.fragment.count, 18800);
  assert.match(result.content.slice(-85), newline ? /final newline present/i : /no final newline/i);
});

test('the byte budget can exclude a final LF without concealing it from a writer', async t => {
  const { call } = setup(t, 'first\nsecond\n', { reads: new Map(), limits: { readMaxBytes: 6 } });
  const full = await call({ offset: 2 });
  assert.equal(full.details.observed.count, 1);
  assert.equal(full.details.truncation.content, 'second');
  assert.match(full.content, /final newline present/i);
  const clipped = await call({ offset: 2 }, { limits: { readMaxBytes: 5 } });
  assert.equal(clipped.details.observed.count, 0);
  assert.match(clipped.content, /byteOffset=0/);
});

for (const line of [2, 7, 12]) test('invalid UTF-8 points at absolute line ' + line + ' without credit', async t => {
  const text = Buffer.from('ok\n'.repeat(12));
  text[(line - 1) * 3] = 0xff;
  const { call } = setup(t, text, { reads: new Map() });
  for (const args of [{ offset: 2 }, { offset: line, byteOffset: 0 }]) {
    const bad = await call(args);
    assert.equal(bad.isError, true);
    assert.ok(bad.content.includes('Line ' + line + ' '), bad.content);
    assert.match(bad.content, /UTF-8/);
    assert.equal(bad.details.observed, undefined);
    if (args.offset < line) {
      assert.ok(bad.content.includes('offset=2, limit=' + (line - 2)));
      const earlier = await call({ offset: 2, limit: line - 2 });
      assert.equal(earlier.isError, false);
      assert.equal(earlier.details.observed.count, line - 2);
    } else assert.doesNotMatch(bad.content, /limit=/);
  }
});
