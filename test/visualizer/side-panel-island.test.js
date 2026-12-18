// The side panel as its island draws it (visualizer/src/side/) from side-panel.js: one view at a time, the plan, the
// Changes with the diff's own copyable head above it and paths that wrap between their folders, and the Browser's
// address checks. Page loading stays disabled in the DOM fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSidePanel } from '../../visualizer/public/js/side-panel.js';
import { createViewbarStore } from '../../visualizer/public/js/viewbar-store.js';
import { islandsSkip, loadIsland, host } from './fixtures/islands.js';

test('one view at a time; the plan; Changes with the diff head that copies, paths that wrap; the Browser address', { skip: islandsSkip }, async () => {
  const { act, mountSide } = await loadIsland('side/index.jsx');
  localStorage.clear();
  const viewbar = createViewbarStore();
  let plans = [];
  const side = createSidePanel({ viewbar, onPlan: (has) => plans.push(has) });
  const run = (fn) => act(async () => { await fn(); await sleep(20); });
  await act(async () => { mountSide(host('side-island'), { side }); });
  const $ = (id) => document.getElementById(id);
  assert.equal($('side-panel').hidden, true, 'closed until a view is chosen');

  assert.equal(Boolean($('browser-frame')), false, 'no browsing context until a preview opens');
  // the plan
  const board = { kind: 'milestone', columns: [{ id: 'todo', cards: [{ id: 'm1', title: 'Storage', column: 'todo', state: 'waiting', description: 'Keep todos', criteria: ['saves'] }] }] };
  await run(() => side.render({ runId: 'r1', board, agents: [] }));
  assert.deepEqual(plans, [true]);
  await run(() => side.set('plan', { focus: true }));
  assert.deepEqual([$('side-panel').hidden, $('side-title').textContent, $('side-aside').textContent, $('side-plan').hidden, $('side-changes').hidden], [false, 'Plan', '1 milestone', false, true]);
  assert.ok(document.activeElement === $('side-title'), 'the focus goes to the panel it opened');
  assert.equal($('plan-body').querySelector('.plan-title').textContent, 'Storage');
  assert.equal(viewbar.snapshot().plan.pressed, true, 'its view bar button says it is open');

  // Changes: the diff's head above the diff, not there without one; it copies what is shown now
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s) => { copied.push(s); } } } });
  await run(() => side.set('changes'));
  const rv = { runId: 'r1', board, agents: [{ id: 'dwight-m1', name: 'dwight-m1', files: [{ path: 'src/core/cli.js', kind: 'edit', ts: '2026-11-08T12:00:01Z' }] }] };
  const diff = 'diff --git a/src/core/cli.js b/src/core/cli.js\n@@ -1 +1 @@\n-old\n+new <b>';
  await run(() => side.render(rv, null));
  assert.equal($('side-changes').querySelector('.out-head'), null, 'no head without a diff');
  await run(() => side.render(rv, { key: 'k', content: diff, known: true }));
  const head = $('side-changes').querySelector('.out-head');
  assert.equal(head.nextElementSibling === $('changes-diff'), true, 'right above the diff');
  assert.deepEqual([...head.children].map((n) => [n.tagName, n.textContent]), [['H3', 'Diff'], ['SMALL', '4 lines'], ['BUTTON', 'Copy']]);
  assert.deepEqual([...$('changes-diff').children].map((n) => n.dataset.kind), ['file', 'hunk', 'del', 'add']);
  assert.equal($('changes-diff').querySelectorAll('b').length, 0, 'the diff is text');
  await run(() => head.querySelector('.copy-btn').click());
  assert.deepEqual(copied, [diff]);
  const path = $('changes-files').querySelector('.changes-path');
  assert.deepEqual([path.className, path.title, path.textContent, path.querySelectorAll('wbr').length], ['changes-path mono', 'src/core/cli.js', 'src/core/cli.js', 2]);
  await run(() => side.render(rv, { key: 'k2', content: `${diff}\n+more`, known: true }));
  await run(() => $('side-changes').querySelector('.out-head .copy-btn').click());
  assert.equal(copied.at(-1), `${diff}\n+more`);
  await run(() => side.render(rv, null));
  assert.deepEqual([$('side-changes').querySelector('.out-head') === null, $('changes-diff').hidden], [true, true]);
  const css = readFileSync(new URL('../../visualizer/public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.changes > \.out-head \{[^}]*position: sticky; top: 0;[^}]*background: var\(--bg\); \}/, 'it stays in sight while the diff scrolls under it');

  // the Browser: only a dev server on this computer; the address field says what was wrong
  act(() => { side.input('example.com'); });
  act(() => { side.submit(); });
  assert.deepEqual([side.snapshot().browser.invalid, side.snapshot().browser.status.tone, side.snapshot().browser.shown], [true, 'error', '']);
  act(() => { side.input('localhost:3000'); });
  assert.equal(side.snapshot().browser.invalid, false, 'typing clears the complaint');
  act(() => { side.submit(); });
  assert.deepEqual([side.snapshot().browser.shown, side.snapshot().asides.browser], ['http://localhost:3000/', 'localhost:3000']);
  const frame = $('browser-frame');
  assert.equal(frame.getAttribute('src'), 'http://localhost:3000/');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts allow-same-origin allow-forms');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  act(() => { side.reload(); });
  assert.ok($('browser-frame') && $('browser-frame') !== frame);
  assert.equal(side.snapshot().browser.reload, 1, 'Reload asks the frame to load the address again');
  await run(() => side.close());
  assert.equal(Boolean($('browser-frame')), false);
  assert.equal($('side-panel').hidden, true);
});

test('Plan keeps the planner’s sequence, jumps between dependencies and remembers choices per run', { skip: islandsSkip }, async () => {
  const { act, mountSide } = await loadIsland('side/index.jsx');
  const { teamRunView } = await import('../../visualizer/public/js/activity-model.js');
  const { reduceAll } = await import('../../visualizer/public/js/state.js');
  localStorage.clear();
  const side = createSidePanel();
  const run = fn => act(async () => { fn(); await sleep(20); });
  const el = host('plan-test');
  await run(() => mountSide(el, { side }));
  const query = s => el.querySelector('#side-plan ' + s);
  const items = () => [...el.querySelectorAll('#side-plan .plan-item')];
  const state = { ...reduceAll([]), runId: 'one', status: 'running', milestones: [
    { id: 'm9', title: 'Storage', status: 'passed', acceptanceCriteria: ['One', 'Two'] },
    { id: 'm1', title: 'CLI', status: 'active', dependsOn: ['m9'], description: 'Read tasks' },
  ] };
  const show = runId => side.render(teamRunView({ state: { ...state, runId } }));
  await run(() => { show('one'); side.set('plan'); });
  const open = () => items().map(item => item.querySelector('details').open);
  assert.match(query('.plan-current').textContent, /m1 · CLI/);
  assert.deepEqual(items().map(item => item.querySelector('.plan-title').textContent), ['Storage', 'CLI']);
  assert.deepEqual(open(), [false, true]);
  assert.equal(query('.plan-count').textContent, '1 of 2 done');
  await run(() => query('.plan-dependency').click());
  assert.deepEqual(open(), [true, true]);
  assert.ok(document.activeElement === query('summary'));
  assert.equal(query('.plan-criteria').children.length, 2);
  assert.ok(!query('.plan-criteria input'));
  await run(() => query('.plan-toggle').click());
  assert.deepEqual(open(), [false, false]);
  await run(() => query('.plan-segments button').click());
  assert.deepEqual(open(), [true, false]);
  await run(() => show('two'));
  assert.deepEqual(open(), [false, true], 'identical items in a new run get fresh defaults');
  await run(() => show('one'));
  assert.deepEqual(open(), [true, false]);
  const first = query('summary');
  first.focus();
  state.milestones[1].status = 'passed';
  await run(() => show('one'));
  assert.equal(query('.plan-count').textContent, '2 of 2 done');
  assert.ok(!query('.plan-current'));
  assert.deepEqual(open(), [true, false]);
  assert.ok(first === document.activeElement && first === query('summary'));
  assert.doesNotMatch(localStorage.getItem('scranton.plan.open.one'), /CLI|Storage|Read tasks/);
  state.milestones[1].status = 'skipped';
  await run(() => show('one'));
  assert.equal(query('.plan-count').textContent, '1 of 2 done', 'skipped is not completed');
});

test('Plan distinguishes direct answers, planning, missing plans, and the details of a pipeline step', { skip: islandsSkip }, async () => {
  const { act, mountSide } = await loadIsland('side/index.jsx');
  const { pipelineRunView } = await import('../../visualizer/public/js/activity-model.js');
  const { parsePlan, parseStatus } = await import('../../visualizer/public/js/pipeline-model.js');
  localStorage.clear();
  const side = createSidePanel();
  const el = host('plan-states');
  await act(async () => { mountSide(el, { side }); side.set('plan'); });
  const text = s => el.querySelector('#side-plan ' + s)?.textContent;
  const show = async rv => act(async () => { side.render(rv); await sleep(20); });
  await show(null);
  assert.match(text('#plan-empty'), /Select a run/);
  await show({ runId: 'one', live: true });
  assert.match(text('#plan-empty'), /Planning/);
  await show({ runId: 'one', live: false });
  assert.match(text('#plan-empty'), /No plan recorded/);
  const status = parseStatus({ schema: 1, run_id: 'abcdef123456', status: 'succeeded', phase: 'done', reply: { kind: 'answer', text: 'Here.' } });
  const run = { runId: 'abcdef123456', status, events: [] };
  await show(pipelineRunView({ run }));
  assert.match(text('#plan-empty'), /Direct answer/);
  const plan = parsePlan({ summary: 'Cache requests', assumptions: ['One writer'], risks: [{ description: 'Stale data', mitigation: 'Expire keys' }],
    acceptance_criteria: [{ id: 'c1', text: 'Second request hits the cache' }],
    steps: [{ id: 's1', title: 'Cache', files: [{ path: 'src/cache.ts', action: 'modify' }], criteria: ['c1'] }] });
  await show(pipelineRunView({ run: { ...run, plan, stepsDone: ['s1'], stepsDoneExact: false } }));
  assert.match(text('#plan-body'), /Step states are approximate/);
  assert.match(text('.plan-overview'), /Cache requests.*One writer/s);
  assert.match(text('.plan-overview'), /Stale data.*Expire keys/s);
  assert.match(text('.plan-item'), /src\/cache\.ts/);
  assert.match(text('.plan-item'), /Second request hits the cache/);
});

test('Changes filters by agent, keeps the selected file on refresh and reaches the file after a long diff', { skip: islandsSkip }, async () => {
  const { act, mountSide } = await loadIsland('side/index.jsx');
  localStorage.clear();
  const el = host('changes-test');
  const side = createSidePanel();
  const query = s => el.querySelector('#side-changes ' + s);
  const run = fn => act(async () => { fn(); await sleep(20); });
  await run(() => { mountSide(el, { side }); side.set('changes'); });
  const a = 'diff --git a/big b/big\n@@ -0,0 +1,5000 @@\n' + '+here\n'.repeat(5000);
  const b = 'diff --git a/last b/last\n@@ -1 +1 @@\n-old\n+new\u202E';
  const rv = { runId: 'one', agents: [{ id: 'alice', files: [{ path: 'last', kind: 'edit' }, { path: 'local', kind: 'write' }] }] };
  await run(() => side.render(rv, { key: 'one', content: a + b }));
  assert.equal(side.snapshot().asides.changes, '3 files');
  assert.equal(query('#changes-diff').children.length, 240);
  await run(() => query('[aria-label="Next lines"]').click());
  assert.equal(query('.dl').dataset.line, '239');
  const first = query('button[data-file]');
  await run(() => first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  const last = query('button[aria-pressed="true"]');
  assert.ok(last === document.activeElement);
  assert.match(query('#changes-diff').textContent, /new<U\+202E>/);
  await run(() => side.render(rv, { key: 'one', content: a + b.replace('+new', '+changed'), truncated: true }));
  assert.ok(last === document.activeElement);
  assert.match(query('#changes-diff').textContent, /changed<U\+202E>/);
  assert.match(query('#changes-note').textContent, /Partial/);
  const box = query('#filter-changes');
  await run(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(box, 'ALICE');
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.equal(query('#changes-files').children.length, 1);
  assert.ok(query('.reported-files').textContent.includes('local'));
  await run(() => side.render(rv, { error: 'Network' }));
  assert.ok(query('#changes-empty').hidden);
  assert.match(query('#changes-note').textContent, /Network/);
  await run(() => side.render(null));
  assert.match(query('#changes-note').textContent, /Select a run/);
  assert.ok(query('#changes-empty').hidden);
});
