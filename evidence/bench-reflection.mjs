// Compare reflection I/O and request packing on identical local histories.
// Arguments are source roots. The index in each record follows command order.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
if (!roots.length) roots.push('.');
const samples = Number(process.env.SAMPLES || 11);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 101);
const builds = await Promise.all(roots.map(async (root, index) => {
  const load = (file) => import(pathToFileURL(resolve(root, 'src/core', file)));
  const { createDreamingReflectionSources } = await load('dreaming-reflection-sources.js');
  const { modelInput, systemPrompt } = await load('dreaming/reflection.js');
  return { index, createDreamingReflectionSources, modelInput, systemPrompt };
}));
function measure(label, fn) {
  const timings = builds.map(() => []), summary = [];
  for (let n = 0; n <= samples; n++) for (const build of n % 2 ? builds.toReversed() : builds) {
    const start = performance.now(), result = fn(build), elapsed = performance.now() - start;
    if (n) {
      timings[build.index].push(elapsed);
      assert.deepEqual(result, summary[build.index]);
    }
    summary[build.index] = result;
  }
  for (const { index } of builds) {
    const times = timings[index].sort((a, b) => a - b);
    console.log(JSON.stringify({ index, label, samples, ...summary[index], medianMs: times[Math.floor(samples / 2)], p95Ms: times[Math.ceil(samples * 0.95) - 1] }));
  }
}
const scratch = resolve('.scratch/dreaming-benchmark');
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(join(scratch, 'reflection-'));
try {
  for (const [runs, length] of [[4, 1024], [7, 1930000], [10, 1930000], [129, 1024]]) {
    const dataDir = join(folder, String(runs)), hiveDir = join(dataDir, 'projects/sample/chats/chat/hive');
    fs.mkdirSync(hiveDir, { recursive: true });
    fs.writeFileSync(join(hiveDir, '../chat.json'), JSON.stringify({ id: 'chat', projectId: 'sample', hiveDir }));
    for (let i = 0; i < runs; i++) {
      const runId = String(i).padStart(3, '0'), file = join(hiveDir, 'runs', runId, 'events.jsonl');
      const date = new Date(Date.UTC(2026, 2, 1, i));
      fs.mkdirSync(join(hiveDir, 'runs', runId), { recursive: true });
      const events = [{ type: 'run_started', request: 'Test ' + i }, { type: 'agent_tool', detail: 'x'.repeat(length) }, { type: 'run_finished', status: 'success' }];
      fs.writeFileSync(file, events.map((event, j) => JSON.stringify({ v: 1, ts: date.toISOString(), runId, seq: j + 1, ...event })).join('\n') + '\n');
      fs.utimesSync(file, date, date);
    }
    const original = fs.readSync;
    measure('history-' + runs, ({ createDreamingReflectionSources }) => {
      const adapter = createDreamingReflectionSources({ dataDir, projectId: 'sample', env: {} });
      let bytes = 0;
      fs.readSync = function (...args) { const n = original.apply(this, args); bytes += n; return n; };
      try {
        const { signals, limitations } = adapter.collectReflection();
        const selected = signals.filter((s) => s.role === 'user').map((s) => Number(s.text.split(' ')[1]));
        return { selected, recall: selected.filter((n) => n >= runs - 4).length, bytes, limited: Boolean(limitations.length) };
      } finally { fs.readSync = original; }
    });
  }
  const memory = Array.from({ length: 16 }, (_, i) => ({ id: 'm' + i, type: 'feedback', title: 'Checks', text: 'Keep offline. '.repeat(28) }));
  for (const [label, piece, count] of [['short', 'Run checks. ', 8], ['long', 'Run checks. ', 102], ['escaped', '"\n\\😀'.repeat(2), 122]]) {
    const signals = Array.from({ length: 8 }, (_, i) => ({ id: 'signal' + i, role: 'user', text: piece.repeat(count), sources: Array(3).fill({}) }));
    const stringify = JSON.stringify;
    measure('request-' + label, ({ modelInput, systemPrompt }) => {
      let probes = 0;
      JSON.stringify = function (value, ...args) {
        if (value?.signals && value?.memory) probes++;
        return stringify.call(this, value, ...args);
      };
      try {
        const { user, input } = modelInput(memory, { signals });
        assert.ok(systemPrompt.length + user.length <= 16000);
        const shown = JSON.parse(user);
        assert.equal(shown.signals.length, signals.length);
        assert.equal(shown.memory.length, memory.length);
        return { probes, signalChars: input.signals.reduce((n, s) => n + s.text.length, 0), wireChars: systemPrompt.length + user.length };
      } finally { JSON.stringify = stringify; }
    });
  }
} finally { fs.rmSync(folder, { recursive: true, force: true }); }
