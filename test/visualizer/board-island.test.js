// The boards as the islands draw them (visualizer/src/shared/board.jsx, src/activity/): five columns from the board
// model, a card with its agents, gates and criteria, a disclosure that stays open while the board is drawn again and
// closes for another kind of board, each place drawing only its engine's board, and the sheet the rail opens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host } from './fixtures/islands.js';
import { createActivityStore } from '../../visualizer/public/js/activity-store.js';

const card = (over = {}) => ({
  id: 'm1', title: 'Todo storage module', state: 'in progress', column: 'in_progress', loud: false, note: '', reason: '', check: null,
  agents: [{ id: 'dwight-m1', name: 'Developer · m1', status: 'working', line: 'Editing src/store.js', about: 'Writes the code' }],
  attempt: 2, failed: 1, gates: [{ name: 'tests', result: 'failed', full: 'npm test' }], criteria: ['saves', 'loads'], description: '', ...over,
});
const board = (kind, cards) => ({
  kind, total: cards.length, notice: null, note: '', empty: '',
  columns: ['todo', 'in_progress', 'in_review', 'blocked', 'done'].map((id) => ({ id, cards: cards.filter((c) => c.column === id) })),
});
const rv = (b) => ({ board: b, usage: { series: [], agents: [], run: { cost: 0, tokens: 0, input: 0, output: 0, calls: 0, estimated: false } }, live: true });

test('columns, a card, a disclosure kept across redraws and reset for another kind, and the sheet', { skip: islandsSkip }, async () => {
  const { act, mountActivity } = await loadIsland('activity/index.jsx');
  const store = createActivityStore();
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountActivity({ sheet: host('board-sheet-island') }, { store }); });
  // a place of the page draws the Board component (the Dashboard's work column, a pipeline chat's view)
  const lib = await loadIsland('shared/board.jsx');
  const place = host('pv-board');
  let root = null;
  const draw = (b) => lib.act(async () => {
    const element = lib.h(lib.Board, { b, name: 'pv-board' });
    if (root) root.render(element);
    else root = lib.mountIsland(place, element);
    await sleep(30);
  });
  await draw(board('milestone', [card()]));
  await run(() => store.set(rv(board('milestone', [card()])), '0 of 1 done', 'team'));

  const dash = document.getElementById('pv-board');
  assert.deepEqual([...dash.querySelectorAll('.board-col h3')].map((h) => h.id), ['todo', 'in_progress', 'in_review', 'blocked', 'done'].map((c) => `pv-board-col-${c}`));
  const li = dash.querySelector('[data-card="m1"]');
  assert.equal(li.closest('.board-col').dataset.column, 'in_progress');
  assert.equal(li.querySelector('.card-agent').textContent, 'Developer · m1');
  assert.equal(li.querySelector('.card-attempt').textContent, 'cycle 2 · 1 failed');
  assert.equal(li.querySelector('.card-gate').title, 'npm test: failed');
  assert.equal(li.querySelector('summary').textContent, '2 acceptance criteria');

  await lib.act(async () => { const d = li.querySelector('details'); d.open = true; d.dispatchEvent(new Event('toggle')); await sleep(30); });
  await draw(board('milestone', [card({ attempt: 3 })]));
  assert.equal(dash.querySelector('[data-card="m1"] details').open, true, 'the criteria stay open while the board changes');
  assert.equal(dash.querySelector('[data-card="m1"] .card-attempt').textContent, 'cycle 3 · 1 failed');
  await draw(board('step', [card()]));
  assert.equal(dash.querySelector('[data-card="m1"] details').open, false, 'another kind of board starts closed');
  assert.equal(dash.querySelector('[data-card="m1"] summary').textContent, '2 criteria');

  // the sheet: closed until the rail asks, one open at a time (asserts stay booleans: a failing one would print a happy-dom node)
  assert.equal(document.querySelector('#board-dialog-body [data-card]') === null, true, 'a closed sheet draws no board');
  await run(() => store.openSheet());
  assert.equal(Boolean(document.querySelector('#board-dialog-body [data-card="m1"]')), true, 'the open sheet draws the whole board');
  assert.equal(Boolean(document.getElementById('board-dialog-col-done')), true, 'its columns are labelled apart from the dashboard\'s');
  await run(() => store.closeSheet());
  const alone = createActivityStore();
  let changes = 0;
  alone.subscribe(() => { changes += 1; });
  alone.openSheet();
  alone.openSheet();
  assert.equal(alone.sheetOpen(), true);
  alone.closeSheet();
  alone.closeSheet();
  assert.equal(alone.sheetOpen(), false);
  assert.equal(changes, 2, 'opening an open sheet or closing a closed one changes nothing');
});
