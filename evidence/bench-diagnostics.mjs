// Compare pre-existing and candidate diagnostic paths on identical text.
// All payloads and keys are generated. One process, alternating call order.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const [before, after = path.resolve(import.meta.dirname, '..'), samples = '21'] = process.argv.slice(2);
assert.ok(before, 'First argument must be a comparison checkout');
const load = async root => (await import(pathToFileURL(path.resolve(root, 'src/core/diagnostic-secrets.js')))).maskDiagnostic;
const paths = [await load(before), await load(after)];
assert.notEqual(paths[0], paths[1]);
const rows = [];
function summary(values) {
  values.sort((a, b) => a - b);
  return { median: values[Math.floor(values.length / 2)], p95: values[Math.ceil(values.length * 0.95) - 1] };
}
const duration = Number(samples);
assert.ok(Number.isInteger(duration) && duration > 0);
for (const length of [8192, 1024 * 1024]) {
  const ordinary = 'tests/integration/commands.test.js ✓ Device list updated [27 ms]\n';
  for (const count of [1, 10, 40]) {
    const keys = Array.from({ length: count }, (_, i) => createHash('sha256').update('fake' + i).digest('hex'));
    const timing = [[], []];
    const part = keys.at(-1);
    const input = (part + '\n' + ordinary.repeat(Math.ceil(length / ordinary.length))).slice(0, length);
    const expected = input.replace(part, '[redacted]');
    for (let i = -3; i < duration; i++) {
      for (const index of (i % 2 ? [0, 1] : [1, 0])) {
        const start = performance.now();
        const result = paths[index](input, keys);
        const ms = performance.now() - start;
        if (result !== expected) assert.fail('Unexpected diagnostic mismatch');
        if (i >= 0) timing[index].push(ms);
      }
    }
    rows.push({ chars: length, keys: count, beforeMs: summary(timing[0]), afterMs: summary(timing[1]) });
  }
}
console.log(JSON.stringify({ samples: duration, rows }));
