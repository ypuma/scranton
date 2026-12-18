import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runTool } from '../../../src/core/tools/index.js';
import { truncate } from '../../../src/core/tools/truncate.js';

function fixture(t, data = '') {
  const base = path.resolve('.scratch/tools-tests');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'file-')), file = path.join(root, 'test');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.writeFileSync(file, data);
  const call = (tool, args, limits) => runTool(tool, { path: 'test', ...args }, { root, allow: ['read', 'edit', 'write'], limits });
  return { file, call };
}

for (const [label, bytes, pattern] of [
  ['invalid UTF-8', Buffer.from([0xe9, 0x0a, 0x78]), /UTF-8/],
  ['binary', Buffer.from([0x61, 0x00, 0x78]), /binary/i],
]) test('edit refuses ' + label + ' without rewriting unrelated bytes', async t => {
  const { file, call } = fixture(t, bytes);
  const result = await call('edit', { oldText: 'x', newText: 'y' });
  assert.equal(result.isError, true);
  assert.match(result.content, pattern);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('unpaired surrogate input cannot silently change adjacent unicode', async t => {
  const { file, call } = fixture(t, '😀');
  for (const [tool, args] of [['edit', { oldText: '\ud83d', newText: 'a' }], ['write', { content: '\ud83d' }]]) {
    const result = await call(tool, args);
    assert.equal(result.isError, true);
    assert.match(result.content, /unicode/i);
    assert.equal(fs.readFileSync(file, 'utf8'), '😀');
  }
});

test('a batch maps only matched boundaries, including mixed LF, CR and CRLF, emoji and BOM', async t => {
  const { file, call } = fixture(t, '\ufeffα\r\n😀a\r\nb\rc\n末\r\n');
  const result = await call('edit', { edits: [
    { oldText: '末\n', newText: 'd\n' },
    { oldText: 'α\n', newText: 'zero\n' },
    { oldText: 'b\nc', newText: 'b2\nthree' },
    { oldText: '😀a\n', newText: '🌲\nbreak\n' },
  ] });
  assert.equal(result.isError, false, result.content);
  assert.equal(fs.readFileSync(file, 'utf8'), '\ufeffzero\r\n🌲\r\nbreak\r\nb2\rthree\nd\r\n');
});

test('read counts blank lines as consumed and does not invent a final line', async t => {
  const { call } = fixture(t, 'start\n\n\n\nend\n');
  assert.equal(truncate('start\n\nmore', { maxLines: 2, maxBytes: 100 }).outputLines, 2);
  const limits = { readMaxLines: 2 };
  const page1 = await call('read', {}, limits);
  assert.match(page1.content, /^start\n\n\n\[Showing lines 1-2 of 5\. Use offset=3/);
  const page2 = await call('read', { offset: 3 }, limits);
  assert.match(page2.content, /Showing lines 3-4 of 5\. Use offset=5/);
  const page3 = await call('read', { offset: 5, limit: 1 }, limits);
  assert.equal(page3.content, 'end\n');
  const explicit = await call('read', { limit: 5 });
  assert.equal(explicit.content, 'start\n\n\n\nend\n');
  assert.equal(explicit.details.truncation.outputLines, 5);
});

test('blank line before a long line advances; an exact byte boundary at EOF has no false continuation', async t => {
  const { file, call } = fixture(t, '\n' + 'x'.repeat(100000));
  const limits = { readMaxBytes: 16 };
  assert.match((await call('read', {}, limits)).content, /Showing lines 1-1 of 2 \(16B limit\)\. Use offset=2/);
  assert.match((await call('read', { offset: 2 }, limits)).content, /Line 2 exceeds/);
  fs.writeFileSync(file, 'x'.repeat(16) + '\n');
  const last = await call('read', {}, limits);
  assert.equal(last.details.truncation.content, 'x'.repeat(16));
  assert.equal(last.content, 'x'.repeat(16) + '\n\n[End of file. Final newline present.]');
  assert.doesNotMatch(last.content, /offset=/);
  assert.equal(last.details.truncation.outputBytes, 16);
});

test('large reads preserve BOM handling, ranges, byte limits and UTF-8 across chunk boundaries', async t => {
  const row = '🌲'.repeat(5) + 'z'.repeat(72) + '\r';
  const lines = Array.from({ length: 24000 }, (_, n) => row + n);
  const { call } = fixture(t, '\ufeff' + lines.join('\n'));
  for (const at of [1, 660, 674, 1309, 13259, 23998]) {
    const read = await call('read', { offset: at, limit: 3 });
    const tail = at + 2 < lines.length ? '\n\n[' + (lines.length - at - 2) + ' more lines in file. Use offset=' + (at + 3) + ' to continue.]' : '';
    assert.equal(read.content, lines.slice(at - 1, at + 2).join('\n') + tail);
    assert.ok(read.details.truncation.outputBytes <= 50 * 1024);
    assert.equal(read.details.truncation.outputLines, 3);
  }
  assert.match((await call('read', { offset: lines.length + 1 })).content, /24000 lines total/);
});

test('bounded reads produce the same content for every line of a generated text corpus', async t => {
  const { file, call } = fixture(t);
  let seed = 4739;
  const rand = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (let i = 0; i < 80; i++) {
    const lines = Array.from({ length: 1 + rand(60) }, () => ['', '😀', 'empty.', 'ä', 'x'.repeat(21), 'x\r'][rand(6)]);
    const newline = !lines.at(-1) || rand(2);
    const raw = lines.join('\n') + (newline ? '\n' : '');
    fs.writeFileSync(file, raw);
    const start = rand(lines.length), limit = 1 + rand(8), end = Math.min(start + limit, lines.length);
    const expected = lines.slice(start, end).join('\n') + (end === lines.length && newline ? '\n' : '');
    const response = await call('read', { offset: start + 1, limit });
    const notice = end < lines.length ? '\n\n[' + (lines.length - end) + ' more lines in file. Use offset=' + (end + 1) + ' to continue.]' : '';
    assert.equal(response.content, expected + notice, JSON.stringify({ raw, start, end }));
    assert.equal(response.details.truncation.outputLines, end - start);
  }
});
