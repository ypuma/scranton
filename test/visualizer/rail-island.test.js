// The run rail as its island draws it (visualizer/src/rail/) from run-rail.js and undo-panel.js: the outcome with
// the folder as a path that wraps between its folders and copies, the undo, the agents with their live text and
// "Show all", the usage diagram, the board, and the live line. live-panels.test.js, undo.test.js and first-run.test.js
// drive the stores through fixtures/rail-probe.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

function fakeStore(initial, actions = []) {
  const listeners = new Set();
  const calls = [];
  let s = initial;
  const store = {
    calls,
    snapshot: () => s,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(patch) { s = { ...s, ...patch }; for (const fn of listeners) fn(); },
  };
  for (const name of actions) store[name] = () => calls.push(name);
  return store;
}

const FOLDER = 'C:\\Users\\me\\Documents\\Project_Scranton';
const agent = (id, over = {}) => ({ id, name: id, role: 'Writes the code', status: 'working', live: true, line: 'Editing src/cli.js', about: '', text: null, note: '', files: [], ...over });
const VIEW = {
  runId: 'r1', live: false, outcome: { label: 'Succeeded', tone: 'ok', unit: 'Milestones', done: '1/1', duration: '4s' }, access: null,
  agents: [
    agent('Developer · m1', { text: { kind: 'reasoning', label: 'Reasoning', body: 'a\nb\nc\nd\ne', cut: false }, files: [{ kind: 'edit', path: 'src/cli.js' }] }),
    ...Array.from({ length: 6 }, (_, i) => agent(`Agent ${i}`, { live: false, status: 'done' })),
  ],
  usage: { series: [], agents: [], run: { cost: 0.01, tokens: 100, input: 80, output: 20, calls: 1, estimated: false } },
  board: { notice: null }, written: 1,
};

test('outcome, folder path and copy, undo, agents with live text and Show all, the diagram, the board and the live line', { skip: islandsSkip }, async () => {
  const { act, mountRail } = await loadIsland('rail/index.jsx');
  const rail = fakeStore({
    mode: 'open', overlay: false, epoch: 0, runId: 'r1', view: VIEW, status: 'ended · 7 agents', agentsTitle: 'Agents', agentsAside: '7 agents',
    liveOff: false, liveNote: '', cost: '$0.010', files: { text: '1 file written by the agents for ', folder: FOLDER, mark: '' }, canOpenChanges: true,
    board: { summary: '1 of 1 done', notice: '', loud: false }, liveLine: '', focus: { to: null, seq: 0 },
  }, ['close', 'closeOverlay', 'openFromLine', 'openBoard', 'openChanges']);
  const undo = fakeStore({
    shown: true, said: '', offer: true, label: 'Undo these changes', disabled: false, result: '', changed: [], stuckText: '', stuck: [], blockedText: '', blocked: [],
    warnings: [], force: false, forceLabel: 'Overwrite the later changes', focus: { to: null, seq: 0 },
  }, ['undo', 'force']);
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountRail({ rail: host('rail-island'), line: host('live-line-island') }, { rail, undo }); });

  assert.equal($('run-rail').el.hidden, false);
  assert.equal($('rail-outcome-result').textContent, 'Succeeded');
  assert.equal($('rail-outcome-files-text').textContent.startsWith('1 file written by the agents for C:\\'), true);
  const path = $('rail-outcome-files-text').el.querySelector('.path');
  assert.equal(path.title, FOLDER);
  assert.equal(path.querySelectorAll('wbr').length, 4, 'a break may come after a separator, not inside a name');
  assert.equal($('rail-outcome-files-text').el.querySelector('.copy-btn').getAttribute('aria-label'), 'Copy the folder path');
  await run(() => $('rail-outcome-changes').el.click());
  await run(() => $('rail-undo-run').el.click());
  assert.deepEqual([...rail.calls, ...undo.calls], ['openChanges', 'undo']);

  const rows = () => [...document.querySelectorAll('#rail-agents > .act')];
  assert.equal(rows().length, 6, 'six listed, the active one first');
  const dev = rows()[0];
  assert.equal(dev.querySelector('.act-name').textContent, 'Developer · m1');
  assert.equal(dev.querySelector('.live-text').textContent, 'a\nb\nc\nd\ne');
  assert.equal(dev.querySelector('.live-body').getAttribute('aria-live'), 'off', 'model text that changes many times a second is no live region');
  assert.equal(dev.querySelector('.live-files').textContent, 'editedsrc/cli.js');
  const more = dev.querySelector('.live-more');
  assert.equal(more.textContent, 'Show all of the reasoning');
  await run(() => more.click());
  assert.equal(dev.querySelector('.live-more').getAttribute('aria-expanded'), 'true');
  await run(() => $('rail-agents-more').el.click());
  assert.equal(rows().length, 7);
  assert.equal($('rail-agents-more').textContent, 'Show fewer');

  assert.ok(document.querySelector('#rail-usage .usage-figs'), 'the figures of the run');
  assert.equal($('rail-usage-more').textContent, 'Show chart', 'the diagram of a run that is over waits to be asked for');
  await run(() => $('rail-board').el.click());
  assert.equal(rail.calls.at(-1), 'openBoard');

  await run(() => rail.set({ mode: 'closed', liveLine: 'Developer · m1 is editing src/cli.js' }));
  assert.equal($('run-rail').el.hidden, true);
  assert.equal($('run-live-text').textContent, 'Developer · m1 is editing src/cli.js');
  await run(() => $('run-live-line').el.click());
  assert.equal(rail.calls.at(-1), 'openFromLine');
});
