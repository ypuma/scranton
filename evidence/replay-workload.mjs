// Deterministic Contract v1 workload shared by the replay comparison and timing harness.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Both versions see the same strict input, independent of either UI parser.
export const sample = readFileSync(new URL('../visualizer/public/demo/sample-events.jsonl', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.ok(sample.length >= 25 && sample.every(e => typeof e?.type === 'string'));

export function tools(n) {
  const events = sample.slice(0, 25);
  while (events.length < n) {
    const seq = events.length + 1;
    const instance = seq % 2 + 1;
    const target = 'src/module-' + (seq % 157) + '.js';
    const step = seq % 10;
    const event = step < 3 ? { type: 'agent_status', status: step ? 'working' : 'thinking', activity: 'File ' + target }
      : step < 7 ? { type: 'agent_tool', tool: ['read', 'edit', 'write', 'read'][step - 3], targetFile: target, detail: target }
      : step === 7 ? { type: 'log', level: 'info', message: 'Checked ' + target }
      : step === 8 ? { type: 'agent_usage', usage: { input: 100, output: 37, cost: 0.0007 } }
      : { type: 'agent_message', text: 'Step ' + seq + ' complete' };
    events.push({ v: 1, runId: sample[0].runId, seq, ts: new Date(Date.parse(sample[24].ts) + seq * 30).toISOString(),
      agent: 'dwight', instanceId: 'dwight-m' + instance, milestoneId: 'm' + instance, ...event });
  }
  return events;
}
