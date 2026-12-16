import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures, score, summarize } from '../../scripts/compare-engines.mjs';

test('the same public CSV example accepts both edits while the held-out cases reject the incomplete edit', async () => {
  for (const fixture of fixtures) {
    const { default: before } = await import('data:text/javascript,' + encodeURIComponent('export default ' + fixture.before));
    const { default: after } = await import('data:text/javascript,' + encodeURIComponent('export default ' + fixture.edit));
    const [args, expected] = fixture.visible;
    assert.notDeepEqual(before(...args), expected);
    assert.deepEqual(after(...args), expected);
    assert.deepEqual(score(fixture, after), { passed: fixture.control ? 1 : 4, total: 4 });
  }
});

function samples() {
  return [1, 2].flatMap(sample => fixtures.flatMap(fixture => ['team', 'pipeline'].map(engine => ({
    fixture: fixture.id, engine, sample, elapsedMs: sample * 25, calls: sample, passed: fixture.control ? 1 : 4, total: 4
  }))));
}

test('the comparison keeps controls separate, sums actual calls and reports time by repository and engine', () => {
  const rows = samples();
  const summary = summarize(rows, 2);
  assert.equal(summary.length, 8);
  assert.deepEqual(summary[0], { fixture: 'csv', engine: 'team', samples: 2, minMs: 25, maxMs: 50, medianMs: 37.5,
    calls: 3, passed: 8, total: 8, control: false });
  assert.equal(summary.filter(row => row.control).length, 2);
  assert.equal(summary.at(-1).passed, 2);
});

test('reject incomplete samples, failed hidden cases, missing usage and accidentally passing controls', () => {
  const rows = samples();
  assert.throws(() => summarize(rows.slice(1), 2));
  assert.throws(() => summarize([rows[0], ...rows.slice(0, -1)], 2));
  for (const edit of [{ calls: undefined }, { elapsedMs: NaN }, { passed: 3 }, { total: 0 }]) {
    assert.throws(() => summarize([{ ...rows[0], ...edit }, ...rows.slice(1)], 2));
  }
  assert.throws(() => summarize(rows.map(r => ({ ...r, passed: r.total })), 2), /csv-control hidden checks/);
});
