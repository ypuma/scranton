// The side panel as its island draws it (visualizer/src/side/) from side-panel.js: one view at a time, the plan, the
// Changes with the diff's own copyable head above it and paths that wrap between their folders, and the Browser's
// address checks (read from the store: a frame in happy-dom would try to load the page).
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
  assert.deepEqual([...head.children].map((n) => [n.tagName, n.textContent]), [['H3', 'Diff'], ['SPAN', '4 lines'], ['BUTTON', 'Copy']]);
  assert.deepEqual([...$('changes-diff').children].map((n) => n.dataset.kind), ['file', 'hunk', 'del', 'add']);
  assert.equal($('changes-diff').querySelectorAll('b').length, 0, 'the diff is text');
  await run(() => head.querySelector('.copy-btn').click());
  assert.deepEqual(copied, [diff]);
  const path = $('changes-files').querySelector('.changes-path');
  assert.deepEqual([path.className, path.title, path.textContent, path.querySelectorAll('wbr').length], ['changes-path mono', 'src/core/cli.js', 'src/core/cli.js', 2]);
  await run(() => side.render(rv, { key: 'k2', content: `${diff}\n+more`, known: true }));
  await run(() => $('side-changes').querySelector('.copy-btn').click());
  assert.equal(copied.at(-1), `${diff}\n+more`);
  await run(() => side.render(rv, null));
  assert.deepEqual([$('side-changes').querySelector('.out-head') === null, $('changes-diff').hidden], [true, true]);
  const css = readFileSync(new URL('../../visualizer/public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.changes > \.out-head \{[^}]*position: sticky; top: 0;[^}]*background: var\(--bg\); \}/, 'it stays in sight while the diff scrolls under it');

  // the Browser: only a dev server on this computer; the address field says what was wrong
  side.input('example.com');
  side.submit();
  assert.deepEqual([side.snapshot().browser.invalid, side.snapshot().browser.status.tone, side.snapshot().browser.shown], [true, 'error', '']);
  side.input('localhost:3000');
  assert.equal(side.snapshot().browser.invalid, false, 'typing clears the complaint');
  side.submit();
  assert.deepEqual([side.snapshot().browser.shown, side.snapshot().asides.browser], ['http://localhost:3000/', 'localhost:3000']);
  side.reload();
  assert.equal(side.snapshot().browser.reload, 1, 'Reload asks the frame to load the address again');
  await run(() => side.close());
  assert.equal($('side-panel').hidden, true);
});
