// Compare two supplied revisions. This finite corpus includes deliberately
// invalid input. It never evaluates a long ambiguous glob on the old backend.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [reference, candidate = path.resolve(import.meta.dirname, '..')] = process.argv.slice(2);
assert.ok(reference, 'Pass the root of a reference checkout');
const load = async root => (await import(pathToFileURL(path.resolve(root, 'src/core/tools/glob.js')))).globMatcher;
const original = await load(reference), current = await load(candidate);
assert.notEqual(original, current, 'Use distinct source trees');
const words = (alphabet, length) => {
  const values = [''];
  let from = 0;
  for (let i = 0; i < length; i++) {
    const to = values.length;
    for (let j = from; j < to; j++) for (const char of alphabet) values.push(values[j] + char);
    from = to;
  }
  return values;
};
const patterns = words('ab./*?[]{},!', 4);
for (const part of ['*.ts', 'a', 'a?', '[äA]', '[!b-l]', '[z-a]', '{a,b?}', '🙂', 'Ä', '*a**', 'a\\b', '{x,{b,}}']) {
  for (const prefix of ['', '**/', 'a/', './', '*/', '*/**/', '{a,b}/']) {
    patterns.push(prefix + part, prefix + '{' + part + ',b}', prefix + '*' + part + '/**');
  }
}
const names = [...words('aB./', 3), 'Ä', 'ÄA', 'a/b', '🙂', 'a/b🙂', 'A/b.txt', 'src/a.ts', 'a\\b', 'abc/q/z.ts', 'a/b/c/d', 'B.]', 'a\n'];
const compile = (factory, pattern, flags) => {
  try { return factory(pattern, flags); } catch { return null; }
};
let accepted = 0, rejected = 0, matches = 0, checks = 0;
for (const basename of [true, false]) for (const nocase of [false, true]) {
  const flags = { nocase, basename };
  for (const pattern of patterns) {
    const a = compile(original, pattern, flags), b = compile(current, pattern, flags);
    assert.equal(!!a, !!b, 'Compilation disagreed for ' + JSON.stringify({ pattern, flags }));
    if (!a) { rejected++; continue; }
    accepted++;
    for (const name of names) {
      const expected = a(name), actual = b(name);
      if (expected !== actual) assert.fail(JSON.stringify({ pattern, name, flags, expected, actual }));
      checks++;
      if (actual) matches++;
    }
  }
}
console.log(JSON.stringify({ node: process.version, patterns: patterns.length, names: names.length, flags: 4, accepted, rejected, checks, matches }));
