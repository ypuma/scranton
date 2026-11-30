// Lead mode in the terminal dashboard: a plan revision is its own event line, the milestone table keeps the
// statuses of milestones that persist through it, and the Planner's orchestration tools show with their detail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboard } from '../../src/dashboard/index.js';
import { initialState, reduce } from '../../src/core/state.js';

const RUN = 'run-lead';
const M = (id, title, dependsOn = []) => ({ id, title, description: '', acceptanceCriteria: [], dependsOn });
const list = [
  ['run_started', { request: 'Build a todo CLI', workspace: '/ws', maxFailedCycles: 12, execution: { maxParallel: 1, isolation: 'worktree', lead: true } }],
  ['plan_ready', { milestones: [M('m1', 'Storage'), M('m2', 'CLI', ['m1']), M('m3', 'Docs', ['m2'])] }],
  ['milestone_started', { milestoneId: 'm1', index: 0, total: 3, title: 'Storage' }],
  ['milestone_finished', { milestoneId: 'm1', status: 'passed' }],
  ['plan_ready', { revision: 1, milestones: [M('m1', 'Storage'), M('m2', 'CLI (revised)', ['m1'])] }],
  ['agent_status', { agent: 'michael', instanceId: 'michael', status: 'working', activity: 'Delegating dwight-m2' }],
  ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'delegate', detail: 'dwight-m2', targetFile: null, command: null }],
];
const t0 = Date.parse('2026-11-30T09:00:00Z');
const events = list.map(([type, fields], i) => ({ v: 1, seq: i + 1, ts: new Date(t0 + i * 1000).toISOString(), runId: RUN, type, ...fields }));

test('a revision renders as "plan revised" with its list, and the table keeps m1 passed', () => {
  const state = events.reduce((s, e) => reduce(s, e), initialState());
  const out = renderDashboard(state, events, { width: 140, height: 60, color: false, now: t0 + 10000 });
  assert.match(out, /plan ready {2}3 milestones: Storage, CLI, Docs/);
  assert.match(out, /plan revised {2}2 milestones: Storage, CLI \(revised\)/);
  const table = out.split('\n').find((l) => l.startsWith(' Milestones  ')) ?? '';
  assert.match(table, /✓ Storage/, 'm1 keeps passed through the revision');
  assert.match(table, /CLI \(revised\)/);
  assert.doesNotMatch(table, /Docs/);
  assert.match(out, /delegate {2}dwight-m2/);
  assert.match(out, /Delegating dwight-m2/);
});
