import assert from 'node:assert/strict';
import test from 'node:test';
import { indexDiff, diffOf, previewLines } from '../../visualizer/public/js/diff.js';

const one = 'diff --git a/src/a b/test.py b/src/a b/test.py\r\n--- a/src/a b/test.py\r\n+++ b/src/a b/test.py\r\n@@ -71,2 +76,2 @@\r\n context\r\n--- removed header\r\n+++ added header\r\n\\ No newline at end of file\r\n';
const two = 'diff --git "a/h\\303\\266he.txt" "b/h\\303\\266he.txt"\n@@ -1 +1 @@\n-alt\n+neu';

test('paths, signs and line numbers respect hunk lengths, Git quoting and original byte boundaries', () => {
  const d = indexDiff(one + two);
  assert.deepEqual(d.stats, [
    { path: 'src/a b/test.py', action: 'M', added: 1, removed: 1 },
    { path: 'höhe.txt', action: 'M', added: 1, removed: 1 },
  ]);
  assert.deepEqual(d.files.map(f => d.text.slice(f.from, f.to)), [one, two]);
  assert.deepEqual(previewLines(d, d.files[0], 4, 20).map(l => [l.kind, l.before, l.after]), [
    ['ctx', 71, 76], ['del', 72, null], ['add', null, 77], ['note', null, null],
  ]);
  assert.equal(previewLines(d, d.files[1], 3, 5)[0].text, '+neu');
});

test('rename, copy, binary and mode-only records do not become an unexplained empty file', () => {
  const d = indexDiff([
    'diff --git a/a b/b', 'rename from a', 'rename to b',
    'diff --git a/b b/f c', 'copy from b', 'copy to f c',
    'diff --git a/x.png b/x.png', 'Binary files a/x.png and b/x.png differ',
    'diff --git a/only b/only', 'old mode 100644', 'new mode 100755', '',
  ].join('\n'));
  assert.deepEqual(d.files.map(f => [f.path, f.action, f.binary]), [
    ['b', 'R', false], ['f c', 'C', false], ['x.png', 'M', true], ['only', 'M', false],
  ]);
  assert.equal(d.files.at(-1).end, d.count);
});

test('a later file is reachable after 5,000 additions and paging reconstructs all line classifications', () => {
  const d = indexDiff('diff --git a/big b/big\n@@ -0,0 +1,5000 @@\n' + '+here\n'.repeat(5000) + two);
  assert.equal(d.files.length, 2);
  assert.equal(d.added, 5001);
  assert.equal(d.removed, 1);
  const rows = [];
  for (const f of d.files) {
    for (let at = 0; at < f.end - f.start; at += 240) rows.push(...previewLines(d, f, at, 240));
  }
  assert.deepEqual(rows.map(({ kind, text }) => ({ kind, text })), d.lines);
  assert.equal(rows[5001].after, 5000);
  assert.equal(rows.at(-1).text, '+neu');
});

test('partial content remains inspectable and the cache follows content rather than status', () => {
  const artifact = { key: 'same', content: '@@ -1 +1 @@\n-early\n+early' };
  const initial = diffOf(artifact);
  assert.ok(initial.files[0].unnamed);
  assert.equal(initial.lines.at(-1).text, '+early');
  assert.ok(diffOf(artifact) === initial);
  artifact.content = one;
  assert.ok(diffOf(artifact) !== initial);
  assert.equal(diffOf(artifact).files[0].path, 'src/a b/test.py');
});
