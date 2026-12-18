// Compare streamed and indexed reads to an independent, whole-file oracle.
// The optional argument is an alternate checkout or the app's Resources/app.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = resolve(process.argv[2] || '.', 'src/core/tools');
const { runTool } = await import(pathToFileURL(join(source, 'index.js')));
const { createReadIndex } = await import(pathToFileURL(join(source, 'read-index.js')));
const base = resolve('.scratch/read-pages');
fs.mkdirSync(base, { recursive: true });
const root = fs.mkdtempSync(join(base, 'verify-'));
let seed = 984337;
const random = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
const report = { node: process.version, os: process.platform, seed, files: 0, requests: 0, parts: 0, warm: 0, writer: 0, errors: 0 };
const equal = (actual, expected, label) => assert.ok(actual === expected, label);

// Byte positions derived by encoding complete Unicode characters.
function segment(text, offset, maximum) {
  let pos = 0, start, end, result = '';
  for (const char of text) {
    pos += Buffer.byteLength(char);
    if (pos <= offset) continue;
    start ??= pos - Buffer.byteLength(char);
    if (pos - start > maximum) break;
    end = pos;
    result += char;
  }
  return end && { start, result };
}

function check(lines, lf, page, args, limits, label) {
  const part = args.byteOffset !== undefined;
  const start = args.offset - 1;
  const ok = start < lines.length || (!part && start === lines.length && lf);
  if (!ok) {
    assert.ok(page.isError && page.content.includes('beyond end'), label);
    return;
  }
  const bytes = limits.readMaxBytes;
  const info = page.details.truncation;
  if (part) {
    const expected = segment(lines[start], args.byteOffset, Math.min(bytes, args.byteLimit));
    if (!expected) {
      assert.ok(page.isError && /bytes|character/.test(page.content), label);
      return;
    }
    assert.ok(!page.isError, label);
    equal(info.byteOffset, expected.start, label);
    equal(info.content, expected.result, label);
    equal(info.totalBytes, Buffer.byteLength(lines[start]), label);
    const next = expected.start + Buffer.byteLength(expected.result);
    if (next < info.totalBytes) assert.ok(page.content.includes('byteOffset=' + next + ' '), label);
    else if (start + 1 === lines.length) assert.ok(page.content.includes(lf ? 'Final newline present' : 'No final newline'), label);
    return;
  }
  const end = Math.min(lines.length, start + (args.limit ?? lines.length));
  const selected = lines.slice(start, end);
  const full = selected.join('\n') + (lf && end === lines.length && selected.length ? '\n' : '');
  const expected = [];
  let length = 0;
  for (const line of selected) {
    length += Buffer.byteLength(line) + Number(expected.length > 0);
    if (expected.length >= limits.readMaxLines || length > bytes) break;
    expected.push(line);
  }
  const data = selected.length <= limits.readMaxLines && Buffer.byteLength(full) <= bytes ? full : expected.join('\n');
  assert.ok(!page.isError, label);
  equal(info.outputLines, expected.length, label);
  equal(info.totalLines, selected.length, label);
  equal(info.totalBytes, Buffer.byteLength(full), label);
  equal(info.content, data, label);
  if (expected.length && start + expected.length < lines.length) {
    assert.ok(page.content.includes('offset=' + (args.offset + expected.length) + ' '), label);
  } else if (selected.length && !expected.length) assert.ok(page.content.includes('byteOffset=0'), label);
}

const open = fs.promises.open;
let read = 0, short;
fs.promises.open = async (...argv) => {
  const handle = await open(...argv);
  const inner = handle.read.bind(handle);
  handle.read = async (buffer, at, n, pos) => {
    const result = await inner(buffer, at, Math.min(short, n), pos);
    read += result.bytesRead;
    return result;
  };
  return handle;
};

async function verify(raw) {
  const path = 'example';
  report.files++;
  const size = Buffer.byteLength(raw);
  const lines = raw.replace(/^\ufeff/, '').split('\n');
  const lf = raw.endsWith('\n');
  if (lf) lines.pop();
  fs.writeFileSync(join(root, path), raw);
  const digest = createHash('sha256').update(raw).digest('hex');
  const readIndex = createReadIndex({ now: () => Date.now() + 5000 });
  const reader = { root, allow: ['read'] };
  short = Infinity;
  assert.equal((await runTool('read', { path }, { ...reader, readIndex })).isError, false);
  for (let i = 0; i < 180; i++) {
    short = i % 23 ? Infinity : 3209;
    const offset = i % 7 === 0 ? 1 : i % 11 === 0 ? lines.length : 1 + random(lines.length + 2);
    const length = Buffer.byteLength(lines[offset - 1] || '');
    const part = i % 3 !== 0;
    const byteOffset = [0, Math.max(0, length - 1), length, random(length + 4), 65535, 262143][i % 7 % 6];
    const args = { path, offset, ...(part ? { byteOffset, byteLimit: [1, 3, 10, 1024, 51200][i % 5] }
      : i % 4 ? { limit: 1 + random(11) } : {}) };
    const limits = { readMaxLines: 1 + random(24), readMaxBytes: [1, 4, 16, 51200, 65536, 65537, 4096][i % 7] };
    const label = JSON.stringify({ fixture: report.files, i, args, limits });
    const direct = await runTool('read', args, { ...reader, limits });
    read = 0;
    const hot = await runTool('read', args, { ...reader, readIndex, limits });
    assert.deepEqual(hot, direct, label);
    if (read < size) report.warm++;
    check(lines, lf, hot, args, limits, label);
    if (i % 13 === 0) {
      const writer = await runTool('read', args, { ...reader, limits, readIndex, reads: new Map(), allow: ['read', 'write'] });
      assert.equal(writer.content, hot.content, label);
      assert.equal(writer.details.observed?.digest, hot.isError ? undefined : digest, label);
      report.writer++;
    }
    if (part) report.parts++;
    if (hot.isError) report.errors++;
    report.requests++;
  }
}

try {
  for (const shift of [-3, -1, 0, 1, 3]) {
    const lines = ['\ufeff' + 'a'.repeat(65532 + shift), 'ü🪵'.repeat(32768), '', '\r', 'skipped', 'λ'];
    for (const lf of ['', '\n']) await verify(lines.join('\n') + lf);
  }
  await verify('x'.repeat(262143) + '\n' + 'end');
  await verify('🪵e\u0301'.repeat(50000));
  await verify('ab\n\n\r\n'.repeat(45000));
  await verify(('α'.repeat(64) + '😊line\r\n').repeat(4800));
  for (let i = 0; i < 5; i++) {
    const lines = Array.from({ length: 60 }, () => 'ä🤖b'.repeat(random(1800)) + (random(3) ? '' : '\r'));
    await verify(lines.join('\n') + (i % 2 ? '\n' : ''));
  }
  if (['darwin', 'linux'].includes(process.platform)) assert.ok(report.warm >= report.requests * 0.9);
  console.log(JSON.stringify(report, null, 2));
} finally {
  fs.promises.open = open;
  fs.rmSync(root, { force: true, recursive: true });
}
