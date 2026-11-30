import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTerminalLog } from '../../src/core/log.js';

function logLine(event) {
  let text = '';
  createTerminalLog({ stream: { isTTY: false, write: (s) => (text += s) }, env: { NO_COLOR: '1' } })(event);
  return text;
}

test('console log times are local HH:MM:SS, not UTC', (t) => {
  const previous = process.env.TZ;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  process.env.TZ = 'Asia/Kolkata'; // UTC+05:30, never equal to UTC
  const ts = '2025-03-01T20:55:04.123Z';
  if (new Date(ts).getTimezoneOffset() !== -330) return t.skip('cannot switch the time zone at runtime here');
  assert.equal(logLine({ type: 'log', ts, level: 'info', message: 'hello' }), '02:25:04 info: hello\n');
});

test('console log times follow the machine time zone', () => {
  const ts = '2025-07-01T20:55:04.000Z';
  const d = new Date(ts);
  const two = (n) => String(n).padStart(2, '0');
  const expected = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  assert.equal(logLine({ type: 'log', ts, level: 'info', message: 'x' }), `${expected} info: x\n`);
});

test('mail lines can be hidden and progress checks read as one line with role names', () => {
  let text = '';
  const log = createTerminalLog({ stream: { write: (s) => (text += s) }, env: { NO_COLOR: '1' }, mail: false });
  log({ type: 'hive_write', ts: '2025-01-01T00:00:00Z', from: 'dwight', to: 'angela', kind: 'handoff', summary: 'done' });
  assert.equal(text, '');
  log({ type: 'progress_check', ts: '2025-01-01T00:00:00Z', milestoneId: 'm2', cycle: 1, verdict: 'progress', source: 'michael', rule: null, reason: 'Narrowed.', stalledCycles: 0, maxStalledCycles: 2, tokens: 9200, tokenBudget: 500000 });
  assert.match(text, /check {3}m2 cycle 1: progress - Narrowed\. \(Planner; stalled 0\/2; 9,200\/500,000 tokens\)\n$/);
  assert.doesNotMatch(text, /michael/);
});

test('lead mode: a plan revision prints "Plan revised", orchestration tools without detail print no trailing space, finishes say why', () => {
  const ts = '2025-07-01T20:55:04.000Z';
  const milestones = [{ id: 'm1', title: 'Storage' }, { id: 'm2', title: 'CLI (revised)' }];
  const first = logLine({ type: 'plan_ready', ts, milestones });
  const revised = logLine({ type: 'plan_ready', ts, revision: 1, milestones });
  assert.match(first, / Plan: 2 milestones\n/);
  assert.match(revised, / Plan revised: 2 milestones\n.*  m1  Storage\n.*  m2  CLI \(revised\)\n$/);
  assert.match(logLine({ type: 'agent_tool', ts, agent: 'michael', tool: 'plan_set', detail: '' }), / plan_set\n$/);
  assert.match(logLine({ type: 'agent_tool', ts, agent: 'michael', tool: 'delegate', detail: 'dwight-m1' }), / delegate dwight-m1\n$/);
  assert.match(logLine({ type: 'milestone_finished', ts, milestoneId: 'm3', status: 'skipped', reason: 'Prerequisite m2 did not pass' }), / m3 skipped - Prerequisite m2 did not pass\n$/);
  assert.match(logLine({ type: 'milestone_finished', ts, milestoneId: 'm1', status: 'passed' }), / m1 passed\n$/);
});
