// Independent exhaustive oracles for the two bounded optimization problems.
// No provider, registry or credential access. VERIFY_APP_ROOT selects a build.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const from = (file) => pathToFileURL(resolve(process.env.VERIFY_APP_ROOT ?? '.', 'src/core/dreaming', file));
const { reviewableOperations } = await import(from('capacity.js'));
const { modelInput, systemPrompt, boundedRedact, redact } = await import(from('reflection.js'));
let seed = 0x7af03;
const pick = (n) => Math.floor((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) * n / 4294967296);
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const row = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const chunk = (n) => ['界', 'x', '😀', '\\z', '\n', '"', '\t', '\ud800', '\udc01'][pick(9)].repeat(n).slice(0, n);
const sets = Number(process.env.SETS ?? 1024), requests = Number(process.env.REQUESTS ?? 256);
assert.ok([sets, requests].every((n) => Number.isInteger(n) && n > 0 && n <= 20000));

// Independent of byte deltas, incremental reservations or branch pruning.
// Represent subsets as integers, with earlier operations as the highest bits.
let enumerated = 0, feasible = 0, repaired = 0, limitedByStorage = 0;
for (let run = 0; run < sets; run++) {
  const memory = row(1 + pick(16), (i) => ({ id: 'm' + i, text: chunk(15 + pick(360)), evidence: chunk(30 + pick(150)) }));
  while (bytes(memory) > 16384) memory.pop();
  const candidates = row(12, (i) => {
    const targets = new Set(row(pick(4) === 0 ? 2 : pick(3) === 0 ? 1 : 0, () => memory[pick(memory.length)]));
    const before = [...targets], targetIds = before.map((n) => n.id);
    const id = pick(4) ? 'a' + pick(17) : memory[pick(memory.length)].id;
    const after = before.length && pick(2) ? null : { id, text: chunk(15 + pick(395)), evidence: chunk(pick(1000)) };
    return { before, targetIds, after, i };
  });
  const full = 2 + pick(30000), partial = full - 55;
  let expected = [], staged = [];
  for (let mask = 0; mask < 4096; mask++) {
    enumerated++;
    const chosen = candidates.filter((_, i) => mask & (2048 >> i));
    const targets = chosen.flatMap((op) => op.targetIds);
    if (new Set(targets).size !== targets.length) continue;
    const result = memory.filter((n) => !targets.includes(n.id)).concat(chosen.map((op) => op.after).filter(Boolean));
    if (result.length > 16 || new Set(result.map((n) => n.id)).size !== result.length || bytes(result) > 16384) continue;
    feasible++;
    if (chosen.length >= expected.length) expected = chosen;
    const allowance = chosen.length === candidates.length ? full : partial;
    if (chosen.length >= staged.length && bytes(chosen) <= allowance) staged = chosen;
  }
  const actual = reviewableOperations(memory, candidates);
  assert.deepEqual(actual.map((op) => op.i), expected.map((op) => op.i), 'capacity case ' + run);
  const fitted = reviewableOperations(memory, candidates, (amount, n) => 1 + amount <= (n === candidates.length ? full : partial));
  assert.deepEqual(fitted.map((op) => op.i), staged.map((op) => op.i), 'storage case ' + run);
  if (staged.length < expected.length) limitedByStorage++;
  if (actual.length && actual.length < 12) repaired++;
}
console.log(JSON.stringify({ sets, enumerated, feasible, repaired, limitedByStorage }));
assert.ok(repaired > 0);

const pair = /[\ud800-\udbff][\udc00-\udfff]/;
function prefix(text, limit) {
  let s = text.slice(0, limit);
  while (s && (pair.test(text.slice(s.length - 1, s.length + 1)) || redact(s) !== s)) s = s.slice(0, -1);
  return s;
}
let prefixes = 0, unsafe = 0;
for (let i = 0; i < 2500; i++) {
  const text = chunk(pick(40)) + [' 😀 ', ' password=[redacted] ', ' Bearer [redacted] ', ' H123abc ', ' \\😀\t\n'][pick(5)] + chunk(pick(10));
  for (let limit = 0; limit <= text.length; limit++) {
    const expected = prefix(redact(text), limit);
    if (text.slice(0, limit) !== expected) unsafe++;
    assert.equal(boundedRedact(text, limit), expected);
    prefixes++;
  }
}
assert.ok(unsafe > 0);
console.log(JSON.stringify({ prefixes, unsafe }));

// Slow descending scan with actual JSON escaping. Generate independently
// shaped data, including unpaired surrogates, control codes and long quotes.
let scan = 0, limited = 0, maximum = 0;
for (let run = 0; run < requests; run++) {
  const memory = row(1 + pick(16), (i) => ({ id: 'm' + i, type: 'user', title: 'note', text: 'X' + chunk(200 + pick(200)) }));
  while (bytes(memory) > 16384) memory.pop();
  const width = 2 + pick(7);
  const signals = row(width * 4, (i) => {
    const text = chunk(1 + pick(Math.floor(2460 / width))) + ' 😀';
    return { id: 's' + i, runId: 'private' + Math.floor(i / width), role: 'user', text, sources: row(1 + pick(3), () => ({})) };
  });
  const result = modelInput(memory, { signals });
  const projected = JSON.parse(result.user);
  let expected;
  for (let cap = Math.max(...[...memory, ...signals].map((n) => n.text.length)); cap >= 0; cap--) {
    scan++;
    const wire = {
      freeNotes: 16 - memory.length, freeBytes: 16384 - bytes(memory),
      memory: memory.map((n) => ({ ...n, text: prefix(n.text, cap) })),
      signals: signals.map(({ id, role, text, sources }, i) => ({
        ...(i % width === 0 ? { run: i / width + 1 } : {}), id, role, text: prefix(text, cap), refs: sources.length
      }))
    };
    if (systemPrompt.length + JSON.stringify(wire).length <= 16000) { expected = wire; break; }
  }
  assert.deepEqual(projected, expected, 'request ' + run);
  assert.deepEqual(result.input.signals.map((s) => s.text), expected.signals.map((s) => s.text));
  maximum = Math.max(maximum, result.user.length + systemPrompt.length);
  if (result.input.signals.some((s, i) => s.text !== signals[i].text)) limited++;
}
assert.ok(limited > 0);
console.log(JSON.stringify({ requests, scan, limited, maximum }));
