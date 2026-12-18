// Independent cell-by-cell oracle for overlapping values and clipped windows.
// All synthetic strings. No environment, files or credentials are read.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [tree = path.resolve(import.meta.dirname, '..'), previous] = process.argv.slice(2);
const load = root => import(pathToFileURL(path.resolve(root, 'src/core/diagnostic-secrets.js')));
const { maskValues, maskDiagnostic } = await load(tree);
const old = previous && await load(previous);
function words(n) {
  return Array.from({ length: 2 ** (n + 1) - 1 }, (_, i) => (i + 1).toString(2).slice(1).replaceAll('0', 'a').replaceAll('1', 'b'));
}
const values = words(4).slice(1);
let checked = 0, whole = 0, mismatches = 0;
for (const text of words(7)) {
  for (const a of values) for (const b of values) {
    const keys = [a, b];
    // A masked cell starts a new marker unless a single occurrence
    // covers both it and its predecessor. Adjacency alone is insufficient.
    const hidden = Array(text.length).fill(false), linked = Array(text.length).fill(false);
    for (let i = 0; i < text.length; i++) {
      for (const key of keys) if (text.startsWith(key, i)) {
        for (let j = 0; j < key.length; j++) {
          hidden[i + j] = true;
          if (j) linked[i + j] = true;
        }
      }
    }
    for (let start = 0; start <= text.length; start++) {
      let result = '';
      for (let end = start; end <= text.length; end++) {
        const actual = maskValues(text, keys, '[redacted]', start, end);
        if (result !== actual) assert.fail(JSON.stringify({ text, keys, start, end, result, actual }));
        checked++;
        if (!start && end === text.length) {
          whole++;
          if (old && old.maskDiagnostic(text, [...keys].sort((a, b) => b.length - a.length)) !== result) mismatches++;
        }
        if (!hidden[end]) result += text[end] ?? '';
        else if (start === end || !linked[end]) result += '[redacted]';
      }
    }
  }
}
assert.equal(whole, 255 * 30 * 30);
// Labelled credentials must survive collisions with every substring,
// including prefixes and suffixes of the label itself. X marks payload.
const payload = 'X'.repeat(19);
let labelled = 0, exposed = 0;
for (const text of [
  'password=' + payload, 'Bearer ' + payload, 'https://u:' + payload + '@localhost',
  'Authorization: Basic ' + payload, 'cookie: a=' + payload, 'sk-' + payload,
  '?signature=' + payload, 'GITHUB_TOKEN="' + payload + ', ' + payload + '"',
  'eyJ' + payload + '.abc.abc',
]) {
  for (let a = 0; a < text.length; a++) for (let b = a + 1; b <= text.length; b++) {
    const keys = [text.slice(a, b)];
    for (const window of [{}, { trimStart: a }, { trimEnd: text.length - b }]) {
      const shown = maskDiagnostic(text, keys, undefined, window);
      if (shown.includes('X')) assert.fail(JSON.stringify({ text, keys, window, shown }));
      if (old?.maskDiagnostic(text, keys, undefined, window).includes('X')) exposed++;
      labelled++;
    }
  }
}
console.log(JSON.stringify({ whole, checked, labelled, ...(old && {
  previousWholeDisagreements: mismatches, previousLabelledExposures: exposed,
}) }));
