import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivityStore, createVisibility } from '../../visualizer/public/js/activity-store.js';
import { createFolds } from '../../visualizer/public/js/folds.js';
import { createLanes } from '../../visualizer/public/js/lanes.js';
import { logRow, matchingRows } from '../../visualizer/public/js/log.js';
import { createPipeline } from '../../visualizer/public/js/pipeline.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { createToolActivity, toolActivity, selectCalls } from '../../visualizer/public/js/tool-activity.js';
import { logHarness } from './fixtures/log.js';
import { host, islandsSkip, loadIsland } from './fixtures/islands.js';

function sample(runId = 'r1') {
  const events = [];
  function push(type, fields) {
    const lane = type === 'run_started' ? {} : { agent: 'dwight', instanceId: 'dwight-m1' };
    events.push({ type, runId, ...lane, seq: events.length + 1, ...fields });
  }
  push('run_started', { request: 'Test' });
  push('instance_started');
  push('agent_tool', { tool: 'read', detail: 'legacy.txt' });
  let n = 0;
  function call(tool, detail, outcome, extra) {
    const toolCallId = String(++n).padStart(24, 'a');
    push('agent_tool', { toolCallId, tool, detail });
    if (outcome) push('agent_status', { status: 'thinking', toolResult: { toolCallId, tool, outcome, durationMs: n, ...extra } });
  }
  call('read', 'lib/result.js', 'ok', { truncated: true });
  call('bash', 'node --test', 'failed', { exitCode: 2 });
  call('edit', 'lib/result.js', 'denied');
  call('read', 'docs/result.md');
  return { events, state: reduceAll(events) };
}

test('Tools accounts for pending, legacy, truncated and failed requests without inventing evidence', () => {
  const { events, state } = sample();
  const data = toolActivity(events, state);
  assert.deepEqual([data.pending, data.issues, data.partial, data.legacy], [1, 2, 1, 1]);
  assert.deepEqual(data.groups[0], { name: 'read', count: 3, issues: 0, timed: 1, durationMs: 1 });
  assert.deepEqual(data.rows.map(r => r.state), ['running', 'denied', 'failed', 'ok', 'legacy']);
  const select = (filter, search = '', name = '') => selectCalls(data.rows, { filter, search, name }).map(r => r.seq);
  assert.deepEqual(select('issues'), [8, 6]);
  assert.deepEqual(select('issues', 'LiB  denied', 'edit'), [8]);
  assert.deepEqual(select('issues', 'exit 2 --test'), [6]);
  assert.deepEqual(select('partial', 'dwight-m1   RESULT'), [4]);
  assert.deepEqual(select('all', 'result.', 'read'), [10, 4]);
  assert.deepEqual(select('all', 'denied', 'bash'), []);
  assert.equal(toolActivity(events, state, true).rows[0].state, 'unknown');
  const store = createToolActivity();
  store.set(events, state);
  const a = store.snapshot();
  store.set(events, state);
  assert.ok(store.snapshot() === a);
  store.set(events, state, { ended: true, clipped: true });
  assert.equal(store.snapshot().pending, 0);
  assert.equal(store.snapshot().issues, 3);
  assert.equal(store.snapshot().clipped, true);
});

test('filter events by lane, source, type, outcome and multiple case-independent terms', () => {
  const { state } = sample();
  const rows = state.log.map(e => logRow(e, state));
  const select = (source, query) => matchingRows(rows, source, query).map(r => r.seq);
  assert.deepEqual(select('dwight-m1', 'deVEloPER tool denied lib'), [8]);
  assert.deepEqual(select('dwight-m10', 'tool'), []);
  assert.deepEqual(select('', 'failed  --test'), [6]);
  assert.ok(matchingRows(rows, '', ' ') === rows);
});

test('inspect from a lane, filter and navigate only its events, clear it and switch runs', { skip: islandsSkip }, async () => {
  const h = await logHarness();
  const button = document.createElement('button');
  button.dataset.events = 'dwight-m1';
  document.body.append(button);
  const { state } = sample();
  h.log.render(state);
  h.filter('handoffs');
  const inspect = source => h.act(() => { h.store.inspect(source); });
  inspect('dwight-m1');
  const search = document.getElementById('log-search');
  assert.ok(document.activeElement === search);
  assert.equal(h.table.dataset.filter, 'all');
  assert.deepEqual(h.stops(), [10]);
  assert.equal(h.row(1) === undefined, true);
  h.filter('tools');
  h.focus(h.cell(10));
  h.key('ArrowUp');
  assert.equal(h.focused(), 8);
  inspect('dwight-m1');
  assert.equal(h.table.dataset.filter, 'all');
  assert.equal(h.key('Escape').prevented, true);
  assert.ok(document.activeElement === button);
  assert.ok(h.row(1));
  inspect('no-entries');
  assert.deepEqual(h.stops(), []);
  assert.equal(document.getElementById('log-empty').hidden, false);
  h.log.render(sample('r2').state);
  assert.equal(h.store.snapshot().inspection, null);
  assert.ok(h.row(1));
  button.remove();
});

test('the dashboard suspends hidden modules, remembers filters, refreshes on reopen and clears filters for a new run', { skip: islandsSkip }, async () => {
  const { act, mountDashMain } = await loadIsland('dash/index.jsx');
  const el = host('dash-main-island');
  const $ = sel => el.querySelector(sel);
  const clicks = sel => act(async () => { $(sel).click(); });
  const stores = {
    visible: createVisibility(), boards: createActivityStore(), tools: createToolActivity(),
    folds: createFolds({ storage: { get: () => null, set() {} } }), lanes: createLanes(), flow: createPipeline(),
  };
  const show = run => { const { events, state } = sample(run); stores.tools.set(events, state); stores.lanes.render(state); stores.flow.render(state); };
  act(() => { show('r1'); mountDashMain(el, { stores, actions: {} }); });
  assert.ok(!$('#dash-main'));
  act(() => { stores.visible.set(true); });
  const count = () => el.querySelectorAll('.tool-rows li').length;
  assert.equal(el.querySelectorAll('.dash-layout > [data-fold]').length, 5);
  assert.equal(count(), 0, 'not opened yet');
  await clicks('#fold-tools-toggle');
  assert.equal(count(), 5);
  await clicks('.tools-toolbar button:nth-child(2)');
  assert.equal(count(), 2);
  await clicks('#fold-tools-toggle');
  assert.equal($('#fold-tools').hasAttribute('inert'), true);
  await clicks('#fold-tools-toggle');
  assert.equal(count(), 2);
  act(() => { stores.visible.set(false); });
  act(() => { show('r2'); });
  assert.equal(count(), 2, 'still frozen');
  act(() => { stores.visible.set(true); });
  assert.equal(count(), 5, 'the new run resets the query');
});

test('a shell run after an unsuccessful change is diagnostic, even with exit zero and a later successful read', () => {
  const { events, state } = sample();
  const result = events.find(e => e.toolResult?.tool === 'bash').toolResult;
  Object.assign(result, { outcome: 'ok', exitCode: 0, staleAfter: 2 });
  const a = toolActivity(events, state);
  assert.equal(a.issues, 2);
  assert.equal(a.rows.find(r => r.name === 'bash').state, 'ok');
  assert.deepEqual(selectCalls(a.rows, { filter: 'issues', search: 'earlier change' }).map(r => r.name), ['bash']);
});
