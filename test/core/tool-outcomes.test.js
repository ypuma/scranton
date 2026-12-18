import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fixture } from './agent/helpers.js';
import { createScriptedProvider } from '../../src/core/llm/index.js';
import { listContextRuns } from '../../src/core/thread.js';
import { runFake, assertContract, tempDir } from './helpers.js';
import { initialState, reduce as serverReduce } from '../../src/core/state.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { teamRunView } from '../../visualizer/public/js/activity-model.js';
import { createSidePanel } from '../../visualizer/public/js/side-panel.js';
import { thoughtColumns } from '../../visualizer/public/js/thoughts.js';

test('a real scripted Team run links each tool to exactly one status without adding events or raw output', async t => {
  const run = await runFake(t);
  assertContract(run.events, run.state);
  const calls = new Map(), written = new Set();
  for (const e of run.events) {
    if (e.type === 'agent_tool') {
      assert.match(e.toolCallId ?? '', /^[0-9a-f]{24}$/);
      assert.ok(!calls.has(e.toolCallId));
      calls.set(e.toolCallId, e);
    }
    if (e.toolResult) {
      const result = e.toolResult, start = calls.get(result.toolCallId);
      assert.ok(start && !start.seen);
      assert.equal(e.type, 'agent_status');
      assert.equal(e.status, 'thinking');
      assert.equal(e.instanceId, start.instanceId);
      assert.equal(result.tool, start.tool);
      assert.ok(['ok', 'failed', 'denied', 'invalid', 'expired', 'timeout', 'conflict', 'unknown'].includes(result.outcome));
      assert.ok(Number.isSafeInteger(result.durationMs) && result.durationMs >= 0);
      assert.ok(Object.keys(result).every(k => ['toolCallId', 'tool', 'outcome', 'exitCode', 'durationMs', 'truncated'].includes(k)));
      if (['edit', 'write'].includes(result.tool) && result.outcome === 'ok') written.add(start.targetFile);
      start.seen = true;
    }
  }
  assert.ok(calls.size >= 6 && [...calls.values()].every(e => e.seen));
  assert.ok(written.size > 0);
  assert.equal(reduceAll(run.events).writtenCount, written.size);
});

test('dispatcher forwards bounded metadata for read limits, rejection, approval expiry and failed preconditions', async t => {
  const calls = [
    ['read', { path: 'example', limit: 1 }],
    ['write', { path: 'malformed' }],
    ['write', { path: 'withheld', content: 'must not run' }],
    ['edit', { path: 'example', oldText: 'missing', newText: 'never' }],
  ].map(([name, args], i) => ({ name, arguments: args, id: 'private-' + i }));
  const llm = createScriptedProvider([{ toolCalls: calls }, { text: 'Ready [TASK_COMPLETE]' }]);
  const ends = [];
  const s = await fixture(t, { llm, approvals: { tools: ['write'], timeoutSeconds: .03 },
    agentConfig: { tools: ['read', 'edit', 'write'] }, onToolEnd: result => ends.push(result) });
  const file = path.join(s.dir, 'example');
  fs.writeFileSync(file, 'secret-line\nnext');
  assert.equal((await s.start({ invocationKey: 'results' }).done).ok, true);
  assert.equal(ends.length, 4);
  assert.equal(ends[0].truncated, true);
  assert.deepEqual(ends.map(e => e.reason), [undefined, 'invalid', 'expired', undefined]);
  assert.deepEqual(ends.map(e => e.isError), [false, true, true, true]);
  assert.doesNotMatch(JSON.stringify(ends), /secret-line|must not run|private-|example|missing|never/);
  assert.equal(await readFile(file, 'utf8'), 'secret-line\nnext');
  assert.equal(fs.existsSync(path.join(s.dir, 'withheld')), false);
  await s.start({ invocationKey: 'results' }).done;
  assert.equal(ends.length, 4);
});

const id = n => String(n).padStart(24, '0');
const start = (n, tool, targetFile, lane = 1) => ({ type: 'agent_tool', toolCallId: id(n), tool,
  detail: targetFile, targetFile, instanceId: 'dwight-m' + lane });
const finish = (n, tool, outcome, lane = 1, extra = {}) => ({ type: 'agent_status', status: 'thinking',
  instanceId: 'dwight-m' + lane, toolResult: { toolCallId: id(n), tool, outcome, durationMs: 42, ...extra } });
const journal = events => [
  { type: 'run_started', request: 'Test' },
  { type: 'instance_started', instanceId: 'dwight-m1' }, { type: 'instance_started', instanceId: 'dwight-m2' },
  ...events,
].map((e, i) => ({ agent: 'dwight', runId: 'run-fixture', seq: i + 1, ts: new Date(i * 500).toISOString(), ...e }));

test('one valid write among denied, failed, uncertain and unfinished edits across lanes reaches future context', t => {
  const events = journal([
    start(1, 'edit', 'failed'), start(2, 'write', 'ok', 2),
    finish(1, 'edit', 'failed'), finish(2, 'write', 'ok', 2),
    start(3, 'write', 'refused'), finish(3, 'write', 'denied'),
    start(4, 'edit', 'conflict'), finish(4, 'edit', 'conflict'),
    start(5, 'write', 'unknown'), finish(5, 'write', 'unknown'),
    start(6, 'edit', 'unfinished'),
    { type: 'run_finished', status: 'failed' },
  ]);
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const current = reduceAll(events);
  assert.deepEqual(current.written, ['ok']);
  assert.deepEqual(listContextRuns(dir).runs[0].files, ['ok']);
  const server = events.reduce(serverReduce, initialState());
  for (const state of [server, current]) {
    const lanes = state.instances;
    assert.deepEqual(lanes['dwight-m1'].touchedFiles ?? [], []);
    assert.deepEqual(lanes['dwight-m2'].touchedFiles.map(f => f.path), ['ok']);
    assert.equal(lanes['dwight-m2'].lastTool.result.outcome, 'ok');
    assert.equal(lanes['dwight-m1'].lastTool.result.outcome, 'unknown');
  }
  const lines = current.log.filter(r => r.type === 'agent_tool');
  assert.deepEqual(lines.map(r => r.result?.outcome), ['failed', 'ok', 'denied', 'conflict', 'unknown', 'unknown']);
  assert.deepEqual(lines.map(r => r.tone), ['bad', 'good', 'warn', 'warn', 'warn', 'warn']);
  for (const state of [current, null]) {
    const entries = teamChatAdapter({ events, state });
    assert.match(entries.at(-1).context, /1 file written/);
    assert.ok(entries.some(e => e.kind === 'activity' && /denied/i.test(e.text)));
  }
  const notes = thoughtColumns({ tools: events });
  assert.match(notes.flatMap(x => x.items).map(x => x.text).join('\n'), /denied/i);
});

test('an unrelated, stale or duplicate result cannot complete or relabel a different call', () => {
  const calls = journal([
    start(1, 'write', 'a'), finish(1, 'write', 'ok', 2), finish(1, 'edit', 'ok'),
    finish(1, 'write', 'failed'), finish(1, 'write', 'ok'),
    start(2, 'write', 'b'), finish(1, 'write', 'ok'),
  ]);
  const pending = reduceAll(calls);
  assert.deepEqual(pending.written, []);
  assert.equal(pending.log.find(e => e.type === 'agent_tool').result.outcome, 'failed');
  assert.equal(pending.instances['dwight-m1'].lastTool.result, undefined);
  const settled = reduceAll([{ ...finish(2, 'write', 'ok'), agent: 'dwight', runId: pending.runId, seq: 99 }], pending);
  assert.deepEqual(settled.written, ['b']);
  assert.deepEqual(pending.written, []);
  assert.equal(pending.instances['dwight-m1'].lastTool.result, undefined);
  assert.equal(pending.log.filter(e => e.type === 'agent_tool').at(-1).result, undefined);
});

test('mixed archives retain legacy writes and do not infer a modern result from a status or a truncated log', () => {
  const events = journal([
    { type: 'agent_tool', tool: 'write', detail: 'legacy' },
    start(1, 'edit', 'clipped'), { type: 'agent_status', status: 'working', instanceId: 'dwight-m1' },
    ...Array.from({ length: 501 }, () => ({ type: 'log', level: 'info', message: 'polling' })),
  ]);
  const before = reduceAll(events);
  assert.deepEqual(before.written, ['legacy']);
  const after = reduceAll([{ ...finish(1, 'edit', 'ok'), agent: 'dwight', runId: before.runId, seq: 600 }], before);
  assert.deepEqual(after.written, ['legacy', 'clipped']);
  assert.equal(after.log.length, 500);
});

test('historical, live and server projections separate integrated paths from uncommitted tools', () => {
  for (const paths of [[], ['old.js', 'new.js']]) {
    const integrated = { total: paths.length, paths };
    const events = journal([start(1, 'edit', 'private.js'), finish(1, 'edit', 'ok'),
      { type: 'run_finished', status: 'partial', integrated }]);
    const state = reduceAll(events);
    const rv = teamRunView({ state });
    assert.deepEqual(rv.integrated, integrated);
    assert.deepEqual(events.reduce(serverReduce, initialState()).integrated, integrated);
    for (const view of [state, null]) {
      const row = teamChatAdapter({ events, state: view }).at(-1);
      assert.match(row.context, paths.length ? /2 files integrated/ : /0 files integrated/);
      assert.doesNotMatch(row.context, /file written/);
    }
    const side = createSidePanel();
    side.render(rv, { known: false, content: '' });
    const data = side.snapshot();
    assert.equal(data.asides.changes, paths.length ? '2 files' : '');
    assert.deepEqual(data.changes.integrated.map(f => f.path), paths);
    assert.deepEqual(data.changes.reported.map(f => f.path), ['private.js']);
    assert.match(data.changes.note, paths.length ? /2 files integrated/ : /No net changes/);
  }
});
