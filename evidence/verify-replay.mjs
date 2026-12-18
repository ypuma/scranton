// Compare every intermediate state to a trusted prior checkout, plus arbitrary reconnect boundaries.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '../visualizer/public/js/state.js';
import { sample, tools } from './replay-workload.mjs';

assert.ok(process.argv[2], 'Pass the root of a trusted reference checkout.');
const prior = await import(pathToFileURL(path.resolve(process.argv[2], 'visualizer/public/js/state.js')));
assert.notEqual(prior.reduce, current.reduce, 'Use separate checkouts');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const seed = 0x5ca7;
let bits = seed;
function next(n) {
  bits = (Math.imul(1664525, bits) + 1013904223) >>> 0;
  return Math.floor(bits * n / (2 ** 32));
}
function freeze(o) {
  if (!o || typeof o !== 'object' || Object.isFrozen(o)) return o;
  for (const value of Object.values(o)) freeze(value);
  return Object.freeze(o);
}

function varied(runs, length) {
  const events = [];
  const lanes = ['dwight', 'michael', 'angela', 'custom', 'constructor'];
  const roles = lanes.slice(3).map(id => ({ id, kind: 'gate', name: 'Group ' + id }));
  const extra = [
    { type: 'plan_ready', revision: 1, milestones: [{ id: 'm1', title: 'Revised' }, { id: 'm2', title: 'Parallel' }] },
    { type: 'access_request', mode: 'write' }, { type: 'access_decision', decision: 'granted', mode: 'read' },
    { type: 'access_decision', decision: 'denied', mode: 'write' }, { type: 'outside_write' },
    { type: 'chat_message', delivery: 'queued' }, { type: 'chat_delivery', delivery: 'delivered' },
    { type: 'chat_command_rejected', reason: 'Too late' },
    { type: 'hitl_request', options: ['abort', 'retry'], reason: 'Manual' }, { type: 'hitl_response', decision: 'retry' },
    { type: 'circuit_breaker', state: 'tripped', failedCycles: 2, cause: 'budget' },
    { type: 'circuit_breaker', state: 'reset', milestoneId: null },
    { type: 'progress_check', tokens: 200, verdict: 'stalled' },
    { type: 'agent_message' }, { type: 'agent_usage', usage: { input: 199, output: 100, cost: .005 } },
    { type: 'agent_finished', keyword: 'BLOCKED', usage: { input: 351, output: 131, cost: .013 } },
    { type: 'gate_result', result: 'failed' }, { type: 'cycle_result', result: 'failed' },
    { type: 'milestone_integrated' }, { type: 'run_reply', kind: 'answer' },
    { type: 'future-type' }, { type: 'agent_tool', tool: 'read' }, { type: 'agent_tool', tool: 'edit' },
    { type: 'agent_status', status: 'working' },
  ];
  for (let run = 0; run < runs; run++) {
    const runId = 'mixed-' + run;
    let seq = 0;
    for (const e of sample.slice(0, 25)) events.push({ ...e, runId, seq: ++seq, roles });
    for (let i = 0; i < length; i++) {
      const row = i < extra.length ? extra[i]
        : next(3) ? extra[next(extra.length)] : sample[1 + next(sample.length - 2)];
      const milestoneId = 'm' + (next(4) + 1);
      const agent = lanes[next(lanes.length)];
      const instanceId = agent + '-' + milestoneId;
      const file = 'folder/some-' + next(17) + '.js';
      if (next(8) === 0) events.push(events.at(-1), null, { seq: 'bad' });
      seq += next(10) === 0 ? 2 : 1;
      events.push({ from: 'human', to: agent, id: 'chat-' + next(7), text: 'مرحبا\u202E✳ ' + i,
        sessionId: 'session' + next(8), targetFile: file, path: file, agent, instanceId, milestoneId, ...row,
        ts: new Date(1700000000000 + seq * 100).toISOString(), runId, seq });
    }
    events.push({ ...sample.at(-1), runId, seq: ++seq });
  }
  return events;
}

const observed = new Set();
function check(events) {
  let a = prior.createState(), b = freeze(current.createState()), grouped = b;
  const journal = createHash('sha256');
  let offset = 0, span = next(150) + 1;
  for (const [index, raw] of events.entries()) {
    if (raw?.type) observed.add(raw.type);
    const e = freeze(raw);
    a = prior.reduce(a, e);
    b = freeze(current.reduce(b, e));
    const label = 'event #' + index + ' ' + e?.type;
    assert.deepEqual(b, a, label);
    const hash = digest(a);
    assert.equal(digest(b), hash, label + ' serialized order');
    journal.update(hash);
    if (index + 1 === events.length || index + 1 - offset === span) {
      grouped = freeze(current.reduceAll(events.slice(offset, index + 1), grouped));
      assert.equal(digest(grouped), hash, label + ' reconnect');
      offset = index + 1;
      span = 1 + next(150);
    }
  }
  assert.deepEqual(current.reduceAll(events), a);
  assert.ok(events.length);
  return { prefixes: events.length, inputHash: digest(events), hash: journal.digest('hex') };
}

const result = { seed, demo: check(sample), mixed: check(varied(12, 340)), busy: check(tools(5000)) };
console.log(JSON.stringify({ ...result, types: [...observed].sort() }, null, 2));
