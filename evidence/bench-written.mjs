// Run from the repository root with one or more source trees. The last
// implementation is the candidate and must match the independent Set.
import assert from 'node:assert/strict';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serialize } from 'node:v8';

const paths = process.argv.slice(2);
if (!paths.length) paths.push('.');
const variants = [];
for (const path of paths) {
  const { reduceAll } = await import(pathToFileURL(resolve(path, 'visualizer/public/js/state.js')));
  variants.push({ name: basename(resolve(path)), reduceAll });
}

function workload(total, tracked) {
  const events = [], expected = new Set();
  const common = { v: 1, ts: '2026-01-01T00:00:00Z', runId: 'count', agent: 'dwight', instanceId: 'dwight-m1' };
  function add(record) {
    events.push({ ...common, seq: events.length + 1, ...record });
  }
  function write(i, outcome = 'ok') {
    const targetFile = 'src/folder-' + i % 23 + '/f' + i + '.js';
    const tool = i % 3 ? 'write' : 'edit';
    const toolCallId = (events.length + 1).toString(16).padStart(24, '0');
    add({ type: 'agent_tool', tool, targetFile, detail: targetFile, ...(tracked && { toolCallId }) });
    if (tracked) add({ type: 'agent_status', status: 'working', toolResult: { toolCallId, tool, outcome } });
    if (outcome === 'ok') expected.add(targetFile);
  }
  for (let i = 0; i < total; i++) {
    write(i);
    if (tracked && i % 7 === 0) write(i + total, 'failed');
  }
  for (let i = 0; i < total; i += 5) write(i);
  if (tracked) write(-1, 'denied');
  return { events, expected: expected.size };
}

const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const samples = 7;
const results = [];
for (const [total, tracked] of [[250, false], [6000, false], [6000, true], [50000, false]]) {
  const { events, expected } = workload(total, tracked);
  const rows = variants.map(({ name }) => ({ name, ms: [] }));
  for (let trial = -1; trial < samples; trial++) for (let offset = 0; offset < variants.length; offset++) {
    const i = (trial + 1 + offset) % variants.length;
    const start = performance.now();
    const s = variants[i].reduceAll(events);
    const ms = performance.now() - start;
    assert.ok(s.written.length <= 500);
    assert.equal(s.applied, events.length);
    const row = rows[i];
    if (trial === -1) {
      row.count = s.writtenCount;
      row.indexBytes = serialize([s.written, s.writtenBlocks, s.writtenTail]).length;
    } else {
      assert.equal(s.writtenCount, row.count);
      row.ms.push(+ms.toFixed(3));
    }
    if (i === variants.length - 1) {
      assert.equal(s.writtenCount, expected);
      assert.ok(!s.writtenLimited);
    }
  }
  for (const row of rows) row.medianMs = median(row.ms);
  results.push({ expected, tracked, events: events.length, rows });
}
console.log(JSON.stringify({ samples, results }, null, 2));
