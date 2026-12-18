// Compare three overwrite decisions to an independent bitset for every non-empty
// sequence of at most four page responses on either revision of a four-line file.
// The tiny state space includes a zero-line result at every possible offset.
// This is an offline decision check. Costs and provider behavior are out of scope.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] ?? '.');
const source = pathToFileURL(resolve(root, 'src/core/tools/file-observations.js'));
const { includePage, overwriteGuard, fileObservations, restoreFileText } = await import(source);
const lines = 4;
const all = (1 << lines) - 1;
const pages = [];
for (const digest of ['A', 'B']) {
  for (let start = 1; start <= lines; start++) {
    for (let count = 0; count <= lines - start + 1; count++) {
      let mask = 0;
      for (let i = 0; i < count; i++) mask |= 1 << (start + i - 1);
      pages.push({ digest, start, count, mask, total: lines, clipped: start + count <= lines });
    }
  }
}

const failures = () => ({ unseenAllowed: 0, completeRefused: 0 });
const policies = { matchingDigest: failures(), lastPageNotTruncated: failures(), mergedPages: failures() };
const report = { lines, maximumReads: 4, pages: pages.length, sequences: 0, complete: 0, staleOverridesBlocked: 0, policies };
const reads = new Map(), ctx = { reads, coverage: true }, stat = { size: 99 };
function score(actual, expected, counter) {
  if (actual && !expected) counter.unseenAllowed++;
  if (!actual && expected) counter.completeRefused++;
}

function verify(depth, revision, mask, prior) {
  for (const page of pages) {
    const next = includePage(prior, page);
    const bits = (revision === page.digest ? mask : 0) | page.mask;
    const complete = bits === all;
    report.sequences++;
    if (complete) report.complete++;
    reads.set('f', next);
    const guard = overwriteGuard(ctx, 'f', {}, stat, page.digest);
    score(true, complete, policies.matchingDigest);
    score(!page.clipped, complete, policies.lastPageNotTruncated);
    score(!guard, complete, policies.mergedPages);
    if (!complete) {
      let first = 1;
      while (bits & (1 << (first - 1))) first++;
      assert.ok(guard?.error.includes('offset=' + first));
    }
    assert.equal(overwriteGuard(ctx, 'f', { replaceUnread: true }, stat, page.digest), undefined);
    const stale = overwriteGuard(ctx, 'f', { replaceUnread: true }, stat, 'other');
    assert.equal(stale?.conflict, true);
    report.staleOverridesBlocked++;
    if (depth < report.maximumReads) verify(depth + 1, page.digest, bits, next);
  }
}
verify(1, null, 0);
assert.deepEqual(policies.mergedPages, failures());
assert.ok(policies.matchingDigest.unseenAllowed && policies.lastPageNotTruncated.unseenAllowed &&
  policies.lastPageNotTruncated.completeRefused);
assert.equal(report.sequences, pages.length + pages.length ** 2 + pages.length ** 3 + pages.length ** 4);
// Byte-level oracle. Each of two lines contains exactly three data bytes.
// Include every contiguous range, a full read and oversized-line notices.
const pieces = [];
for (const digest of ['A', 'B']) {
  pieces.push({ digest, total: 2, start: 1, count: 2, mask: 63 });
  for (const start of [1, 2]) {
    const line = { digest, total: 2, start };
    pieces.push({ ...line, count: 0, oversized: true, mask: 0 });
    for (let from = 0; from < 3; from++) for (let count = 1; count <= 3 - from; count++) {
      const mask = ((1 << count) - 1) << (3 * (start - 1) + from);
      pieces.push(count === 3 ? { ...line, count: 1, mask }
        : { ...line, count: 0, fragment: { from, count, bytes: 3 }, mask });
    }
  }
}

const parts = { responses: pieces.length, sequences: 0, complete: 0, byteHints: 0, staleOverridesBlocked: 0 };
function fragments(depth, revision, mask, noticed, prior) {
  for (const piece of pieces) {
    const same = revision === piece.digest;
    const bits = (same ? mask : 0) | piece.mask;
    const hints = (same ? noticed : 0) | (!piece.count ? 1 << piece.start : 0);
    const value = includePage(prior, piece);
    reads.set('f', value);
    const guard = overwriteGuard(ctx, 'f', {}, stat, piece.digest);
    parts.sequences++;
    if (bits === 63) {
      parts.complete++;
      assert.equal(guard, undefined);
    } else {
      let missing = 0;
      while (bits & (1 << missing)) missing++;
      const line = 1 + Math.floor(missing / 3);
      const byte = hints & (1 << line);
      if (byte) parts.byteHints++;
      const cursor = 'offset=' + line + (byte ? ', byteOffset=' + missing % 3 : '') + ', use';
      assert.ok(guard?.error.includes(cursor), 'Expected ' + cursor + ' for mask ' + bits + ', got ' + guard?.error);
    }
    assert.equal(overwriteGuard(ctx, 'f', { replaceUnread: true }, stat, piece.digest), undefined);
    assert.equal(overwriteGuard(ctx, 'f', { replaceUnread: true }, stat, 'other')?.conflict, true);
    parts.staleOverridesBlocked++;
    if (depth < report.maximumReads) fragments(depth + 1, piece.digest, bits, hints, value);
  }
}
fragments(1, null, 0, 0);
assert.equal(parts.sequences, pieces.length + pieces.length ** 2 + pieces.length ** 3 + pieces.length ** 4);
// A summary can keep one exchange. A later pressure event can retire it.
// Replay the recorded deltas separately. Only the two later reads survive.
const retirements = { paths: 0, allowed: 0, lostCoverage: 0 };
for (const seed of [null, 'A', 'B']) for (const first of pieces) for (const second of pieces) for (const last of pieces) {
  const prior = seed ? [['f', seed]] : [], replay = new Map(prior);
  const files = fileObservations({ allow: ['write'], fileReviewVersion: 2, compactionPolicyVersion: 1, fileReads: prior });
  const read = page => {
    const observation = files.batch().observe('read', { details: { observed: { ...page, path: 'f' } } });
    restoreFileText(replay, { observation }, 2);
  };
  read(first);
  restoreFileText(replay, { fileReads: files.compact('retain'), forgetFileText: true }, 2);
  read(second);
  read(last);
  const latest = last.mask | (second.digest === last.digest ? second.mask : 0);
  const both = latest | (first.digest === second.digest && second.digest === last.digest ? first.mask : 0);
  assert.equal(!overwriteGuard({ ...ctx, reads: replay }, 'f', {}, stat, last.digest), both === 63);
  restoreFileText(replay, { fileReads: files.compact('retire') }, 2);
  const live = files.batch();
  assert.deepEqual(live.reads.get('f'), replay.get('f'));
  assert.equal(!overwriteGuard(live, 'f', {}, stat, last.digest), latest === 63);
  assert.equal(overwriteGuard(live, 'f', { replaceUnread: true }, stat, 'other')?.conflict, true);
  retirements.paths++;
  if (latest === 63) retirements.allowed++;
  else if (both === 63) retirements.lostCoverage++;
}
assert.ok(retirements.allowed > 0 && retirements.lostCoverage > 0);
assert.equal(retirements.paths, 3 * pieces.length ** 3);

// How much information does an exact overwrite decision need? Fix a
// non-empty, unchanged file, with six independent one-line pages. A
// prefix reads R in one exchange, retains it, and then reads L. A suffix
// either retires R or keeps it, then reads any subset of the six pages.
// Exercise the actual tracker. The oracle uses plain sets encoded as masks.
function distinguishPages(n) {
  const size = 1 << n, full = size - 1;
  const prefixes = new Map(), signatures = new Set();
  const errors = { forgetEarly: 0, keepForever: 0, sameResponse: 0 };
  const page = Array.from({ length: n }, (_, i) => ({ details: {
    observed: { path: 'f', digest: 'A', start: i + 1, total: n, count: 1 },
  } }));
  function read(files, mask, replay) {
    const batch = files.batch();
    for (let i = 0; i < n; i++) if (mask & (1 << i)) {
      const observation = batch.observe('read', page[i]);
      if (replay) restoreFileText(replay, { observation }, 2);
    }
    return batch;
  }
  const input = { fileReviewVersion: 2, compactionPolicyVersion: 1, allow: ['write'], fileReads: [] };
  const permitted = batch => !overwriteGuard(batch, 'f', {}, stat, 'A');
  let suffixes = 0, replays = 0;
  for (let retained = 0; retained < size; retained++) for (let later = 0; later < size; later++) {
    const current = retained | later;
    let signature = '';
    for (const drop of [false, true]) for (let more = 0; more < size; more++) {
      const files = fileObservations(input);
      const replay = more === 0 ? new Map() : null;
      read(files, retained, replay);
      const kept = files.compact('retain');
      if (replay) restoreFileText(replay, { forgetFileText: true, fileReads: kept }, 2);
      read(files, later, replay);
      if (drop) {
        const removed = files.compact('retire');
        if (replay) restoreFileText(replay, { fileReads: removed }, 2);
      }
      if (replay) {
        assert.deepEqual(files.batch().reads, replay);
        replays++;
      }
      const visible = drop ? later : current;
      const before = visible === full, after = (visible | more) === full;
      // A call scheduled alongside the last read must still use the
      // previous coverage. The next response can use the new pages.
      const during = permitted(read(files, more));
      const next = permitted(files.batch());
      assert.equal(during, before);
      assert.equal(next, after);
      signature += next ? '1' : '0';
      if (after && (later | more) !== full) errors.forgetEarly++;
      if (!after && (current | more) === full) errors.keepForever++;
      if (after && !before) errors.sameResponse++;
      suffixes++;
    }
    const key = later * size + current;
    if (prefixes.has(key)) assert.equal(prefixes.get(key).signature, signature);
    else {
      prefixes.set(key, { later, current, signature });
      signatures.add(signature);
    }
  }

  // Exhibit a distinguishing continuation for every pair. Pick a view
  // where the masks differ. Read all pages outside the mask containing
  // a page missing from the other. Only one history can now overwrite.
  const classes = [...prefixes.values()];
  let pairs = 0;
  for (let i = 0; i < classes.length; i++) for (let j = 0; j < i; j++) {
    const a = classes[i], b = classes[j];
    const drop = a.later !== b.later;
    const x = drop ? a.later : a.current, y = drop ? b.later : b.current;
    const more = full ^ ((x & ~y) ? x : y);
    const suffix = (drop ? size : 0) + more;
    assert.notEqual(a.signature[suffix], b.signature[suffix]);
    pairs++;
  }
  assert.ok(Object.values(errors).every(count => count > 0));
  assert.equal(classes.length, 3 ** n);
  assert.equal(signatures.size, classes.length);
  assert.equal(pairs, classes.length * (classes.length - 1) / 2);
  assert.equal(suffixes, size ** 3 * 2);
  assert.equal(replays, 2 * size ** 2);
  return { pages: n, prefixes: size ** 2, suffixesPerPrefix: size * 2, decisions: 2 * suffixes, replays,
    classes: signatures.size, distinguishedPairs: pairs, minimumBits: Math.ceil(Math.log2(classes.length)), errors };
}

// Outside the small model, demonstrate what happens when the interval
// budget is exceeded. Exactness may be lost only in the conservative direction.
function interleaved(total) {
  let value;
  const add = start => { value = includePage(value, { digest: 'A', start, total, count: 1 }); };
  for (const start of [2, 1]) for (let i = start; i <= total; i += 2) add(i);
  if (value === 'A') return { total, extraReads: 0 };
  const error = overwriteGuard({ reads: new Map([['f', value]]), coverage: true }, 'f', {}, stat, 'A')?.error;
  const offset = Number(error?.match(/offset=(\d+)/)?.[1]);
  assert.ok(Number.isInteger(offset) && offset > 0 && offset <= total);
  add(offset);
  assert.equal(value, 'A');
  return { total, extraReads: 1, offset };
}

// Both views may need the entire interval budget at the same time.
// Retain the odd pages, then read all but the last odd page and page 128.
// Keeping the exchange merges 127 and 128. Dropping it leaves 128 alone.
function bothViews() {
  const total = 128;
  let decisions = 0;
  for (const reflected of [false, true]) for (const drop of [false, true]) {
    const files = fileObservations({ fileReviewVersion: 2, compactionPolicyVersion: 1, allow: ['write'], fileReads: [] });
    const read = lines => {
      const batch = files.batch();
      for (const line of lines) {
        const start = reflected ? total + 1 - line : line;
        batch.observe('read', { details: { observed: { path: 'f', digest: 'A', start, total, count: 1 } } });
      }
      return batch;
    };
    const odds = Array.from({ length: total / 2 }, (_, i) => 2 * i + 1);
    read(odds);
    files.compact('retain');
    read([...odds.slice(0, -1), total]);
    assert.equal(files.batch().reads.get('f').pages.length, 64);
    if (drop) files.compact('retire');
    assert.equal(files.batch().reads.get('f').pages.length, 64);
    const allowed = b => !overwriteGuard(b, 'f', {}, stat, 'A');
    assert.ok(!allowed(read(odds.slice(0, -1).map(n => n + 1))));
    assert.equal(allowed(files.batch()), !drop);
    assert.equal(allowed(read([127])), !drop);
    assert.equal(allowed(files.batch()), true);
    decisions += 4;
  }
  return { pages: total, intervalsPerView: 64, decisions };
}

const distinction = distinguishPages(6);
const overflow = [interleaved(128), interleaved(130)];
assert.deepEqual(overflow.map(r => r.extraReads), [0, 1]);
console.log(JSON.stringify({ ...report, parts, retirements, distinction, dual: bothViews(), overflow }, null, 2));
