import test from 'node:test';
import assert from 'node:assert/strict';
import { fileObservations, includePage, overwriteGuard } from '../../../src/core/tools/file-observations.js';

const page = (start, count = 1, total = 512, digest = 'A') => ({ path: 'f', digest, total, start, count });
const result = observed => ({ details: { observed } });
const target = { size: 512 };

test('line ranges are immutable across checkpoints, reset on new contents and never merge across a hole', () => {
  const first = includePage(undefined, page(3, 10));
  const tail = includePage(first, page(14, 499));
  const front = includePage(tail, page(1, 8));
  assert.deepEqual(first.pages, [[3, 12]]);
  assert.deepEqual(tail.pages, [[3, 12], [14, 512]]);
  assert.deepEqual(front.pages, [[1, 12], [14, 512]]);
  assert.equal(includePage(front, page(13)), 'A');
  assert.deepEqual(includePage(front, page(13, 1, 512, 'B')).pages, [[13, 13]]);
  assert.equal(includePage(front, { digest: null }), null);
  assert.equal(includePage(null, page(1, 0, 0)), 'A');
});

test('coverage overflow only forgets pages, never invents them, and a sequential pass recovers', () => {
  let prev;
  for (let i = 1; i < 512; i += 2) {
    prev = includePage(prev, page(i));
    assert.ok(prev.pages.length <= 64);
    assert.ok(prev.pages.every(([first, last]) => first === last && first % 2));
  }
  assert.equal(prev.pages.length, 64);
  for (let i = 1; i < 512; i += 32) prev = includePage(prev, page(i, 32));
  assert.equal(prev, 'A');
});

test('v1 maintains its original replay rules and unversioned workflows do not gain steps', () => {
  for (const version of [undefined, 1, 2]) {
    const files = fileObservations({ allow: ['read', 'write'], fileReviewVersion: version });
    const batch = files.batch();
    batch.observe('read', result(page(1)));
    assert.equal(Boolean(overwriteGuard(batch, 'f', {}, target, 'A')), version === 2);
    assert.equal(Boolean(overwriteGuard(batch, 'f', {}, target, 'B')), Boolean(version));
    files.compact();
    assert.equal(Boolean(overwriteGuard(files.batch(), 'f', {}, target, 'A')), version === 2);
    assert.equal(Boolean(overwriteGuard(files.batch(), 'f', { replaceUnread: true }, target, 'B')), Boolean(version));
  }
});

test('read-only roles retain neither revision history nor coverage', () => {
  const files = fileObservations({ allow: ['read'], fileReviewVersion: 2 });
  const a = files.batch();
  assert.equal(a.observe('read', result(page(1))), undefined);
  assert.equal(a.reads, null);
  files.compact();
  assert.equal(files.batch().reads, null);
});

const piece = (line, from, count = 1) => ({ ...page(line, 0), fragment: { from, count, bytes: 512 } });
const hint = value => overwriteGuard({ reads: new Map([['f', value]]), coverage: true }, 'f', {}, target, 'A')?.error;

test('a full observation table still makes progress when the suggested first byte or line is short', () => {
  let lines, bytes;
  for (let i = 4; i <= 256; i += 4) {
    lines = includePage(lines, page(i, 2));
    bytes = includePage(bytes, piece(1, i, 2));
  }
  assert.equal(bytes.fragments[0].spans.length, 64);
  assert.equal(lines.pages.length, 64);
  assert.match(hint(lines), /offset=1,/);
  assert.match(hint(bytes), /offset=1, byteOffset=0,/);
  lines = includePage(lines, page(1));
  bytes = includePage(bytes, piece(1, 0));
  assert.match(hint(lines), /offset=2,/);
  assert.match(hint(bytes), /offset=1, byteOffset=1,/);
  for (let i = 1; i < 512; i++) {
    lines = includePage(lines, page(i + 1));
    bytes = includePage(bytes, piece(1, i));
  }
  assert.equal(lines, 'A');
  assert.match(hint(bytes), /offset=2,/);
  assert.equal(includePage(bytes, page(2, 511)), 'A');
});

test('fragments and oversized notices are immutable, JSON-stable and bounded across lines', () => {
  const first = includePage(null, { ...page(1, 0), oversized: true });
  assert.deepEqual(first, JSON.parse(JSON.stringify(first)));
  const seen = includePage(first, piece(1, 0));
  let prev = seen;
  for (let i = 2; i < 256; i++) {
    prev = includePage(prev, piece(i, 10));
    prev = includePage(prev, piece(i, 73));
    prev = includePage(prev, { ...page(i + 256, 0), oversized: true });
    assert.ok(prev.fragments.reduce((sum, f) => sum + Math.max(f.spans.length, 1), 0) <= 64);
    assert.ok(prev.fragments.every(f => f.line > 256 ? !f.spans.length : f.spans.every(([a, b]) => a === b && [0, 10, 73].includes(a))));
  }
  assert.match(hint(first), /byteOffset=0,/);
  assert.match(hint(seen), /byteOffset=1,/);
  assert.match(hint(prev), /offset=1, use/);
  assert.notEqual(includePage(prev, page(2, 511)), 'A');
  assert.equal(includePage(prev, page(1, 512)), 'A');
});
