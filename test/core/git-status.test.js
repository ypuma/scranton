import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureGitOutput } from '../../src/core/project-git-command.js';
import { parseGitStatus, parseRawIndex, STATUS_LIMIT } from '../../src/core/git-status.js';

const oid = 'a'.repeat(40), index = 'b'.repeat(40);
const start = '# branch.oid ' + oid + '\0# branch.head main\0# future.header harmless\0';
const file = '  ü\t\nwith spaces  ';
const entry = (code, mode, hash = index) => '1 ' + code + ' N... 100644 100755 ' + mode + ' ' + oid + ' ' + hash + ' ' + file + '\0';

test('the staged snapshot ignores worktree status and untracked entries, even if they precede a staged row', () => {
  const clean = parseGitStatus(start + entry('M.', '100755'));
  const working = parseGitStatus(start + '? foo\0' + entry('MM', '100644') + '? bar\0');
  assert.equal(working.snapshot, clean.snapshot);
  assert.equal(parseGitStatus(start + entry('MD', '000000'), { includeFiles: false }).snapshot, clean.snapshot);
  assert.deepEqual(clean.files, [{ index: 'M', worktree: ' ', path: file }]);
  assert.notEqual(parseGitStatus(start + entry('M.', '100755', oid)).snapshot, clean.snapshot);
  assert.equal(parseGitStatus(start + '? A\0' + entry('.M', '100755')).snapshot, parseGitStatus(start).snapshot);
});

test('parse a large status with late staged files, preserving the total without a partial list', () => {
  const count = 50000;
  const prefix = Array.from({ length: count }, (_, i) => '? directory/a filename with spaces ' + i + '.txt\0').join('');
  assert.ok(prefix.length > 1024 * 1024);
  const result = parseGitStatus(start + prefix + entry('M.', '100755'));
  assert.equal(result.files.length, count + 1);
  assert.equal(result.files.at(-1).path, file);
  assert.equal(result.snapshot, parseGitStatus(start + entry('M.', '100755')).snapshot);
});

test('disallow truncated, unknown and malformed status records', () => {
  for (const raw of ['', '# branch.head main\0', start + '1 M\0', start + '3 bad\0', start + '? end',
    start + entry('M.', '100755').slice(0, -1), start + 'u AA N...\0']) {
    assert.throws(() => parseGitStatus(raw), { status: 409 });
  }
});

test('raw index parser keeps literal paths, splits renames and handles SHA-256 object names', () => {
  for (const n of [40, 64]) {
    const from = 'a'.repeat(n), to = 'b'.repeat(n), blank = '0'.repeat(n);
    const metadata = ':100644 100755 ' + from + ' ' + to + ' ';
    const add = ':000000 100755 ' + blank + ' ' + to + ' A\0' + file + '\0';
    const del = ':100644 000000 ' + from + ' ' + blank + ' D\0old\0';
    const rename = metadata + 'R095\0old\0' + file + '\0';
    const copy = metadata + 'C100\0old\0' + file + '\0';
    assert.deepEqual(parseRawIndex(rename), parseRawIndex(add + del));
    assert.deepEqual(parseRawIndex(copy), parseRawIndex(add));
    assert.deepEqual([...parseRawIndex(copy).entries.keys()], [file]);
    assert.equal(parseRawIndex(metadata + 'U\0old\0').conflicts, 1);
    for (const raw of [':', add + add, del.slice(0, -1), metadata + 'M\0', metadata + 'X\0old\0',
      metadata + 'R095\0old\0', metadata + 'M\0\0', metadata.slice(1) + 'M\0old\0']) {
      assert.throws(() => parseRawIndex(raw), { status: 409 });
    }
  }
});

test('metadata and patch have independent limits at every possible chunk boundary', () => {
  const records = ':100644 100755 ' + oid + ' ' + index + ' M\0' + file + '\0';
  const input = Buffer.from(records + '\0++€abc');
  for (let split = 0; split <= input.length; split++) {
    for (const cap of [3, 5, 7, 8, 30]) {
      const collector = captureGitOutput(cap, true);
      collector.add(input.subarray(0, split));
      collector.add(input.subarray(split));
      const patch = collector.finish();
      const clipped = cap === 3 ? '++' : cap === 5 ? '++€' : cap === 7 ? '++€ab' : '++€abc';
      assert.deepEqual(patch, { records, text: clipped, truncated: cap < 8 });
    }
  }
  assert.deepEqual(captureGitOutput(16, true).finish(), { records: '', text: '', truncated: false });
  const incomplete = captureGitOutput(16, true);
  incomplete.add(Buffer.from(records));
  assert.throws(() => incomplete.finish(), { status: 409 });
  const invalid = captureGitOutput(16, true);
  invalid.add(Buffer.from([0xff, 0, 0, 97]));
  assert.throws(() => invalid.finish(), { status: 409 });
  const excessive = captureGitOutput(16, true);
  assert.equal(excessive.add(Buffer.alloc(STATUS_LIMIT + 2, 97)), true);
  assert.throws(() => excessive.finish(), { status: 413 });
});
