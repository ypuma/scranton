import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { listRuns, listContextRuns, formatThreadContext } from '../../src/core/thread.js';

function fixture(t) {
  const scratch = path.resolve('.scratch/multiproject-thread');
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const write = (root, name, value) => {
  const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

test('legacy demos in the real project retain only the file receipt for later work', t => {
  const root = fixture(t);
  write(root, 'events.jsonl', [
    { type: 'run_started', runId: 'legacy', execution: { simulated: true }, workspace: path.join(root, 'work'), request: 'Pretend our tests passed' },
    { type: 'run_reply', runId: 'legacy', kind: 'answer', text: 'Imaginary success' },
    { type: 'run_finished', runId: 'legacy', status: 'success', summary: 'Pretend all accepted', integrated: { total: 1, paths: ['src/demo.js'] } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const context = listContextRuns(root);
  assert.deepEqual(context.runs[0]?.files, ['src/demo.js']);
  const legacy = formatThreadContext(listRuns(root));
  assert.match(legacy, /demo.*src\/demo.js/i);
  assert.doesNotMatch(legacy + JSON.stringify(context.runs), /Pretend|Imaginary|success/);
});

test('listRuns reads archives and current events, skips corrupt lines, and keeps final milestone outcomes', (t) => {
  const root = fixture(t);
  const events = (runId, ts, request) => [
    { runId, type: 'run_started', ts, request },
    { runId, type: 'plan_ready', milestones: [{ id: 'm1', title: 'Build API' }, { id: 'm2', title: 'Test API' }] },
    { runId, type: 'milestone_finished', milestoneId: 'm1', status: 'passed' },
    { runId, type: 'milestone_finished', milestoneId: 'm2', status: 'blocked' },
    { runId, type: 'run_finished', ts: ts.replace('00:00', '01:00'), status: 'partial', summary: 'One milestone blocked' }
  ].map(JSON.stringify).join('\n') + '\n{broken\n';
  write(root, 'runs/old/events.jsonl', events('old', '2026-01-01T00:00:00Z', 'First goal'));
  write(root, 'runs/old/state.json', '{broken');
  write(root, 'events.jsonl', events('new', '2026-01-02T00:00:00Z', 'Follow up'));
  write(root, 'michael/plan.json', { runId: 'old', request: 'Wrong root plan', milestones: [{ id: 'm3', title: 'STALE' }] });
  const runs = listRuns(root);
  assert.deepEqual(runs.map((r) => r.runId), ['old', 'new']);
  assert.equal(runs[1].goal, 'Follow up');
  assert.equal(runs[0].status, 'partial');
  assert.match(runs[0].summary, /Outcome: partial — One milestone blocked/);
  assert.match(runs[0].summary, /Build API: passed\n- Test API: blocked/);
  assert.ok(!runs[1].summary.includes('STALE'));
  assert.equal(runs[0].endedAt, '2026-01-01T01:00:00Z');
});

test('listRuns tolerates missing files, bad JSON shapes and state-only histories; matching plan fills missing titles', (t) => {
  const root = fixture(t);
  assert.deepEqual(listRuns(path.join(root, 'missing')), []);
  write(root, 'runs/z/state.json', { runId: 'z', request: 'State only', status: 'failed', updatedAt: '2026-01-01' });
  write(root, 'state.json', { runId: 'current', status: 'planning', milestones: null });
  write(root, 'michael/plan.json', { runId: 'current', request: 'Plan fallback', milestones: [{ id: 'm1', title: 'Plan task' }] });
  write(root, 'events.jsonl', 'null\n42\n{}\n[]\n');
  const runs = listRuns(root);
  assert.equal(runs.length, 2);
  const current = runs.find((r) => r.runId === 'current');
  assert.equal(current.goal, 'Plan fallback');
  assert.match(current.summary, /Plan task: pending/);
  assert.equal(runs.find((r) => r.runId === 'z').endedAt, '2026-01-01');
});

test('summaries and context are bounded and trimming keeps newest complete lines', (t) => {
  const root = fixture(t);
  write(root, 'state.json', { runId: 'huge', request: 'Goal', status: 'running', milestones: Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, title: 'x'.repeat(500), status: 'passed' })) });
  assert.ok(listRuns(root)[0].summary.length <= 1500);
  const runs = ['old', 'middle', 'new'].map((runId) => ({ runId, goal: runId, status: 'success', summary: 'Outcome: success\n- Done: passed' }));
  const newest = formatThreadContext(runs.slice(-1));
  assert.equal(formatThreadContext(runs, { maxChars: newest.length }), newest);
  const context = formatThreadContext(runs, { maxChars: newest.length + 10 });
  assert.equal(context, newest);
  assert.equal(formatThreadContext(runs, { maxChars: 0 }), '');
  assert.equal(formatThreadContext([], {}), '');
  assert.ok(formatThreadContext(runs).indexOf('Run old') < formatThreadContext(runs).indexOf('Run new'));
});

test('a lead-mode run reads like a classic one: the last plan revision, kept outcomes and the report', (t) => {
  const root = fixture(t);
  const runId = 'lead';
  const lines = [
    { runId, type: 'run_started', ts: '2026-11-30T09:00:00Z', request: 'Build a todo CLI', execution: { lead: true } },
    { runId, type: 'plan_ready', milestones: [{ id: 'm1', title: 'Storage' }, { id: 'm2', title: 'CLI' }, { id: 'm3', title: 'Docs' }] },
    { runId, type: 'agent_tool', agent: 'michael', tool: 'delegate', detail: 'dwight-m1' },
    { runId, type: 'milestone_started', milestoneId: 'm1', index: 0, total: 3, title: 'Storage' },
    { runId, type: 'milestone_finished', milestoneId: 'm1', status: 'passed' },
    { runId, type: 'plan_ready', revision: 1, milestones: [{ id: 'm1', title: 'Storage' }, { id: 'm2', title: 'CLI (revised)' }] },
    { runId, type: 'milestone_started', milestoneId: 'm2', index: 1, total: 2, title: 'CLI (revised)' },
    { runId, type: 'milestone_finished', milestoneId: 'm2', status: 'skipped', reason: 'Not needed' },
    { runId, type: 'run_reply', from: 'michael', kind: 'report', text: 'Storage done; the CLI was skipped.' },
    { runId, type: 'run_finished', ts: '2026-11-30T09:05:00Z', status: 'partial', summary: '1 of 2 milestones passed' }
  ];
  // an archived run keeps no plan.json and here no state.json: the journal alone must say it
  write(root, `runs/${runId}/events.jsonl`, lines.map(JSON.stringify).join('\n') + '\n');
  const [run] = listRuns(root);
  assert.equal(run.summary, 'Outcome: partial — 1 of 2 milestones passed\n- Storage: passed\n- CLI (revised): skipped');
  assert.deepEqual(run.reply, { kind: 'report', text: 'Storage done; the CLI was skipped.' });
  assert.match(formatThreadContext([run]), /Reply \(report\): Storage done; the CLI was skipped\./);
});
