// Run from the repository root with Node 24. Uses only public demo data.
// For comparison pass EVENT_COUNT SAMPLES MODES CHECKOUT. The input stays fixed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sample, tools } from './replay-workload.mjs';

const source = path.resolve(process.argv[5] || '.', 'visualizer/public/js/state.js');
const { createState, reduce, reduceAll } = await import(pathToFileURL(source));
const count = Number(process.argv[2] ?? 5000);
const trials = Number(process.argv[3] ?? 5);
assert.ok(Number.isInteger(count) && count >= 200 && count <= 100000);
assert.ok(Number.isInteger(trials) && trials > 0 && trials < 100);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ms = start => Math.round((performance.now() - start) * 1000) / 1000;
const percentile = (values, at) => values.toSorted((a, b) => a - b)[Math.ceil(at * values.length) - 1];

function measure(events, mode) {
  const samples = [], latency = [];
  let hash;
  const burst = mode === 'events' ? 1 : mode === 'reconnect' ? 64 : events.length;
  const chunks = [];
  for (let i = 0; i < events.length; i += burst) chunks.push(events.slice(i, i + burst));
  for (let j = 0; j < trials; j++) {
    let state = createState();
    const start = performance.now();
    for (const chunk of chunks) {
      const t = performance.now();
      state = mode === 'events' ? reduce(state, chunk[0]) : reduceAll(chunk, state);
      latency.push(ms(t));
    }
    samples.push(ms(start));
    assert.equal(state.lastSeq, events.at(-1).seq);
    hash ??= digest(state);
    assert.equal(digest(state), hash);
  }
  return { hash, events: events.length, burst, samples, medianMs: percentile(samples, .5), p95BurstMs: percentile(latency, .95) };
}

const stream = tools(count);
reduceAll(sample);
const modes = (process.argv[4] ?? 'events,reconnect,archive').split(',');
assert.ok(modes.length && modes.every(mode => ['events', 'reconnect', 'archive'].includes(mode)));
const results = Object.fromEntries(modes.map(name => [name, measure(stream, name)]));
assert.equal(new Set(Object.values(results).map(r => r.hash)).size, 1);
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  sampleHash: digest(sample), inputHash: digest(stream),
  demo: measure(sample, 'archive'), results, maxRSS: process.resourceUsage().maxRSS }));
