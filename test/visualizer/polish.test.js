import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDashboard } from '../../visualizer/public/js/dashboard.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { installTree } from './fixtures/tree-dom.js';
import { dashboardProbe } from './fixtures/dashboard-probe.js';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');

// the run line, the alert and the inboxes are an island: their ids are answered from the dashboard's snapshot
function dashboardHarness() {
  const page$ = installTree();
  const dashboard = createDashboard();
  return { $: dashboardProbe(dashboard, page$), dashboard };
}

const paused = (breaker = true) => reduceAll([
  { type: 'run_started', runId: 'r', seq: 1, request: 'Test', maxFailedCycles: 3 },
  ...(breaker ? [{ type: 'circuit_breaker', runId: 'r', seq: 2, state: 'tripped', failedCycles: 3, maxFailedCycles: 3 }] : []),
  { type: 'hitl_request', runId: 'r', seq: 3, milestoneId: 'm1', reason: 'The checks failed. Inspect the output.', options: ['feedback', 'retry', 'skip', 'abort'] },
]);

test('only a pending human alert is eligible for consolidation; reason and terminal fallback survive', () => {
  const { $, dashboard } = dashboardHarness();
  for (const breaker of [true, false]) {
    dashboard.render(paused(breaker));
    assert.equal($('alert').dataset.kind, 'human');
    assert.equal($('alert').hidden, false, 'without an answer card the alert is still available');
    assert.match($('alert-title').textContent, /in the orchestrator terminal/);
    assert.equal($('alert-detail').textContent, 'The checks failed. Inspect the output.');
    dashboard.setHumanWhere('here');
    assert.doesNotMatch($('alert-title').textContent, /terminal/);
    dashboard.setHumanWhere('exited');
    assert.equal($('alert').dataset.kind, 'attention', 'an exited run must never be consolidated away');
    dashboard.setHumanWhere('terminal');
  }
  const css = read('styles.css');
  // the answer panel is an island that draws #hitl only while a decision is open
  assert.match(css, /\.main:has\(#hitl\) #alert-island \.alert\[data-kind="human"\] \{ display: none; \}/);
});

test('the transcript establishes a containing block for absolute accessible labels without clipping focus or changing follow logic', () => {
  const css = read('styles.css');
  const rule = css.match(/\.chatview-scroll \{([^}]+)\}/)?.[1] ?? '';
  assert.match(rule, /position: relative;/);
  assert.match(rule, /min-height: 0;/);
  assert.match(rule, /overflow: hidden auto;/);
  assert.doesNotMatch(rule, /(?:^|;)\s*(?:contain|clip-path|height):/);
});

test('setup help is disclosed, not its settings or safety messages', () => {
  // the New run drawer is an island: its help folds are closed Collapsibles holding text only (Supported accounts
  // and providers folds in the Accounts island, round2-polish.test.js)
  const view = readFileSync(new URL('../../visualizer/src/run/run-drawer.jsx', import.meta.url), 'utf8');
  const help = [...view.matchAll(/<Collapsible defaultIsOpen=\{false\} trigger=\{<Text weight="semibold">([^<]+)<\/Text>\}>([\s\S]*?)<\/Collapsible>/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.equal(help.length, 3);
  assert.ok(help.some((s) => s.includes('How stages run') && s.includes('stages run in ascending order')));
  assert.ok(help.some((s) => s.includes('Model selection help') && s.includes('id="models-note"')));
  assert.ok(help.some((s) => s.includes('Execution details')));
  for (const s of help) assert.doesNotMatch(s, /<(?:TextInput|Selector|TextArea|Button|CheckboxInput|RadioList)\b|id="exec-note"|id="f-trusted"/);
  assert.match(view, /<TextArea id="f-request"[\s\S]*?rows=\{5\}/);
  assert.match(view, /no sandbox: agent commands run on this computer with your user rights/);
});
