// The dashboard's run line, alert and inboxes as their island draws them (visualizer/src/dashboard/) from
// dashboard.js: the state pill and its tone, the key figures, "More figures" and the alert with its role. Other tests read the store through fixtures/dashboard-probe.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { createDashboard } from '../../visualizer/public/js/dashboard.js';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

const T0 = Date.UTC(2026, 10, 12, 9, 0, 0);
function journal() {
  let seq = 0;
  return (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(T0 + seq * 1000).toISOString(), runId: 'r1', type, ...fields });
}

test('pill, figures, More figures, the alert and the inboxes', { skip: islandsSkip }, async () => {
  const { act, mountDashboard } = await loadIsland('dashboard/index.jsx');
  const store = createDashboard();
  // exact figures first: Settings' motion off (motion.js); the count-up itself is checked at the end
  document.documentElement.dataset.motion = 'off';
  const run = (fn) => act(async () => { await fn(); await sleep(20); });
  await act(async () => { mountDashboard({ runline: host('runline-island'), alert: host('alert-island') }, { store }); });
  await run(() => store.setMode('live'));
  assert.equal($('runline').el.hidden, true, 'a quiet stream needs no run line until a run exists');

  const e = journal();
  const events = [
    e('run_started', { request: 'Build <b>it</b>', workspace: 'C:\\ws' }),
    e('plan_ready', { milestones: [{ id: 'm1', title: 'Storage' }, { id: 'm2', title: 'CLI', dependsOn: ['m1'] }] }),
    e('milestone_started', { milestoneId: 'm1', title: 'Storage', index: 0, total: 2 }),
    e('agent_usage', { agent: 'dwight', instanceId: 'dwight-m1', usage: { input: 900, output: 100, cost: 0.01 } }),
    e('hive_write', { from: 'michael', to: 'dwight', kind: 'task_assignment', summary: 'Start with <i>storage</i>', file: 'dwight/inbox.md' }),
  ];
  await run(() => store.render(reduceAll(events)));
  assert.equal($('runline').el.hidden, false);
  const pill = $('run-status').el;
  assert.deepEqual([pill.dataset.status, pill.dataset.tone, pill.querySelector('.pill-text').textContent], ['running', 'run', 'Running']);
  assert.equal($('conn-label').textContent, 'Connected');
  assert.deepEqual([$('kpi-milestones').textContent, $('kpi-milestones-sub').textContent], ['0/2', 'passed']);
  assert.deepEqual([...document.querySelectorAll('#kpi-milestone-bar i')].map((i) => i.dataset.fill), ['half', 'none']);
  assert.equal($('kpi-current').textContent, 'm1 · Storage');
  assert.equal($('kpi-cost').textContent, '$0.010');
  assert.equal($('kpi-tokens').textContent, '1.0k');

  assert.equal($('run-more').el.hidden, true);
  await run(() => $('run-more-toggle').el.click());
  assert.deepEqual([$('run-more').el.hidden, $('run-more-toggle').el.getAttribute('aria-expanded')], [false, 'true']);
  assert.equal($('run-request').textContent, 'Build <b>it</b>', 'the request is text');
  assert.equal($('run-id').el.title, 'Run r1 in C:\\ws');

  assert.equal($('alert').missing, true, 'no alert while the run goes');
  await run(() => store.render(reduceAll([...events, e('hitl_request', { milestoneId: 'm1', reason: 'Why?', options: ['retry'] })])));
  assert.deepEqual([$('alert').el.getAttribute('role'), $('alert').el.dataset.tone, $('alert').el.dataset.kind], ['alert', 'critical', 'human']);
  assert.equal($('alert-title').textContent, 'Paused - human input required in the orchestrator terminal');
  await run(() => store.setHumanWhere('here'));
  assert.equal($('alert-title').textContent, 'Paused - human input required');

  // the inboxes are in the Messages tab: activity-panel-island.test.js
  // with motion, the cost runs from the figure before and settles on the new one
  document.documentElement.dataset.motion = 'lively';
  await run(() => store.render(reduceAll([...events, e('agent_usage', { agent: 'dwight', instanceId: 'dwight-m1', usage: { input: 100, output: 0, cost: 0.03 } })])));
  await act(async () => { await sleep(750); });
  assert.equal($('kpi-cost').textContent, '$0.040');
  delete document.documentElement.dataset.motion;

});

test('a scripted Team replay labels tokens and never presents demo costs as a charge', { skip: islandsSkip }, async () => {
  const { act, mountDashboard } = await loadIsland('dashboard/index.jsx');
  const store = createDashboard();
  await act(async () => { mountDashboard({ runline: host('runline-island'), alert: host('alert-island') }, { store }); });
  const render = async (execution, amount) => {
    const e = journal();
    const events = [
      e('run_started', { request: 'Test', execution }),
      e('agent_usage', { agent: 'dwight', usage: { input: 900, output: 100, cost: amount } }),
    ];
    await act(async () => store.render(reduceAll(events)));
    const cost = $('kpi-cost').textContent;
    assert.equal(cost, store.snapshot().figs.cost.text);
    return [$('kpi-tokens').el.closest('dd').previousElementSibling.textContent, $('kpi-tokens').textContent, cost];
  };
  assert.deepEqual(await render({ simulated: true }, 12), ['Demo tokens', '1.0k', 'Simulated']);
  assert.deepEqual(await render({}, 0.02), ['Tokens', '1.0k', '$0.020']);
  assert.deepEqual(await render({ fake: true }, 0), ['Demo tokens', '1.0k', 'Simulated']);
});
