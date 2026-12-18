import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createState, parseJsonl, reduce, reduceAll } from '../../visualizer/public/js/state.js';

const demo = parseJsonl(readFileSync(new URL('../../visualizer/public/demo/sample-events.jsonl', import.meta.url), 'utf8'));

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) freeze(v);
  }
  return value;
}

function extra() {
  const agent = 'dwight', instanceId = 'dwight-m1', milestoneId = 'm1';
  return [
    { type: 'plan_ready', revision: 1, milestones: [{ id: 'm1', title: 'Revised' }] },
    { type: 'chat_message', id: 'one', from: 'human', to: instanceId, text: 'Keep both' },
    { type: 'chat_delivery', id: 'one', delivery: 'delivered' },
    { type: 'chat_message', id: 'one', from: 'human', to: instanceId, text: 'Echo' },
    { type: 'access_request', path: 'example', mode: 'write' },
    { type: 'access_decision', path: 'example', mode: 'read', decision: 'granted' },
    { type: 'outside_write', path: 'example' },
    { type: 'outside_write', path: 'example' },
    { type: 'agent_usage', usage: { input: 20, output: 5 } },
    { type: 'agent_usage', usage: { input: 30, output: 8 } },
    { type: 'agent_finished', usage: { input: 51, output: 13 } },
    { type: 'gate_result', agent: 'angela', result: 'failed' },
    { type: 'progress_check', tokens: 61, verdict: 'stalled' },
    { type: 'circuit_breaker', state: 'tripped', failedCycles: 2 },
    { type: 'hitl_request', options: ['abort', 'retry'] },
    { type: 'hitl_response', decision: 'retry' },
    { type: 'circuit_breaker', state: 'reset', milestoneId: null },
    { type: 'future-event' },
    { type: 'run_reply', text: 'done' },
    { type: 'milestone_finished', status: 'passed' },
    { type: 'run_finished', status: 'success' },
  ].map((event, i) => ({ agent, instanceId, milestoneId, runId: demo[0].runId, seq: i + 30, ...event }));
}

test('live events never mutate an earlier snapshot or event, including indirect writes', () => {
  for (const events of [demo, [...demo.slice(0, 25), ...extra()]]) {
    const snapshots = [freeze(createState())];
    for (const event of events) snapshots.push(freeze(reduce(snapshots.at(-1), freeze(event))));
    assert.deepEqual(reduceAll(events), snapshots.at(-1));
    for (let i = 0; i <= events.length; i++) {
      const current = reduceAll(events.slice(i), snapshots[i]);
      assert.deepEqual(current, snapshots.at(-1), 'resume from prefix ' + i);
    }
  }
});

test('a tool event preserves unrelated history, other lanes and log row identities', () => {
  const state = freeze(reduceAll(demo.slice(0, 25)));
  const next = reduce(state, { runId: state.runId, seq: 26, type: 'agent_tool', tool: 'write',
    targetFile: 'src/new.js', agent: 'dwight', instanceId: 'dwight-m1' });
  for (const key of ['chat', 'milestones', 'usage', 'access', 'roles', 'mailboxes']) assert.ok(state[key] === next[key], key);
  assert.ok(state.log !== next.log && state.log.at(-1) === next.log.at(-2));
  assert.ok(state.instances['dwight-m1'] !== next.instances['dwight-m1']);
  assert.ok(state.instances['dwight-m2'] === next.instances['dwight-m2']);
  assert.ok(state.agents.angela === next.agents.angela);
  assert.equal(next.written.at(-1), 'src/new.js');
  assert.ok(!state.written.includes('src/new.js'));
});

test('malformed, stale, gapped and reset events behave identically across batch boundaries', () => {
  const prev = freeze(reduceAll(demo.slice(0, 25)));
  const skip = [null, {}, ...demo.slice(10, 23)];
  assert.ok(reduceAll(skip, prev) === prev);
  const batch = [...skip, ...demo.slice(70, 76), { ...demo[0], runId: 'other' },
    { ...demo[1], runId: 'other' }, { ...demo[2], runId: 'other' }];
  const expected = batch.reduce(reduce, prev);
  assert.equal(expected.runId, 'other');
  assert.equal(expected.lastSeq, 3);
  assert.deepEqual(reduceAll(batch, prev), expected);
  assert.equal(prev.lastSeq, 25);
});
