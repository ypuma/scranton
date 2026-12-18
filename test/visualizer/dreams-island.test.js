// The Dreams drawer as the island draws it (visualizer/src/dreams/) from dreaming-store.js: the state and actions,
// the lists and the replay table, model text only ever as text, and the settings form. dreaming.test.js and
// dreaming-reflection.test.js drive the store's logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDreamingStore } from '../../visualizer/public/js/dreaming-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const PROJECTS = { mode: 'registry', projects: [{ id: 'core', name: 'Core', chats: [] }] };
const STATUS = {
  v: 1, projectId: 'core', state: 'idle', nextSweepAt: null, enabled: false, applyPolicy: false, intervalMinutes: 360, lastSweepAt: '2026-11-15T10:00:00.000Z', canRollback: true,
  counts: { episodes: 4, candidates: 1, promoted: 1, worlds: 3 },
  phases: [{ name: 'light', count: 4, status: 'deduplicated' }, { name: 'rem', count: 1, status: 'grouped' }, { name: 'deep', count: 1, status: 'weighted gates evaluated' }],
  memory: [{ id: 'm1', text: '<img src=x onerror=alert(1)>', score: 0.81, promotedAt: '2026-11-15T10:00:00.000Z', sources: [{ path: 'projects/core/chats/a/run.json', sha256: 'a'.repeat(64) }] }],
  candidates: [], diary: [{ id: 'd1', at: '2026-11-15T10:00:00.000Z', text: 'Deterministic consolidation saved.', promoted: 1 }],
  replay: { objective: 'fewer rounds', worlds: 3, evaluations: [{ engine: 'team', cohort: 'c'.repeat(64), cap: 3, baselineCap: 3, score: 0.9, quality: 1, attempts: 4, rounds: 6, eligible: true, reasons: [] }], recommendations: [], limitations: [] },
  limitations: ['Excluded 1: human intervention.'],
};

test('the state, the actions, the lists and the replay table; model text stays text', { skip: islandsSkip }, async (t) => {
  const { act, mountDreams } = await loadIsland('dreams/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => (url === '/api/models' ? new Response('{}', { status: 404 }) : Response.json(STATUS));
  const store = createDreamingStore({ confirm() {}, getProjects: () => PROJECTS, timers: { setTimeout: () => 0, clearTimeout() {} } });
  let island;
  await act(async () => { island = mountDreams(host('dreams'), { store }); });
  t.after(() => act(async () => { island.unmount(); }));
  await act(async () => { store.open('core'); await sleep(40); });
  assert.equal(document.querySelector('#dreams dialog').open, true);
  assert.equal($('dreams-project').textContent, 'Core');
  assert.equal($('dreams-state').textContent, 'Idle');
  assert.equal($('dreams-counts').textContent, '4 recorded chains · 1 candidate · 1 promoted · 3 replay worlds');
  assertSameNode(document.activeElement, $('dreams-run-preview').el, 'the first action takes the focus once loaded');
  assert.deepEqual([...document.querySelectorAll('#dreams-phases [data-phase]')].map((li) => li.dataset.phase), ['light', 'rem', 'deep']);
  const memory = $('dreams-memory').el;
  assert.match(memory.textContent, /<img src=x onerror=alert\(1\)>/, 'shown as the characters it is');
  assert.equal(memory.querySelector('img'), null, 'never parsed into an element');
  assert.match(memory.textContent, /projects\/core\/chats\/a\/run\.json · aaaaaaaaaaaa/);
  assert.ok(document.querySelector('#dreams-evals-wrap table'), 'the replay is a table');
  assert.match($('dreams-evals-wrap').textContent, /cccccccc/);
  assert.match($('dreams-diary').textContent, /Deterministic consolidation saved\./);
  assert.equal($('dreams-enabled').checked, false);
  assert.equal($('dreams-interval').value, '360');
  assert.match($('dreams-interval-hint').textContent, /About 6 hours between automatic sweeps/);
  assert.equal($('dreams-settings-save').disabled, true, 'opening is not a change');
  await act(async () => { $('dreams-enabled').input.click(); await sleep(10); });
  assert.equal($('dreams-settings-save').disabled, false);
  assert.equal($('dreams-foot').textContent, 'Unsaved settings');
});

async function fixture(t, status, wait) {
  const { act, mountDreams } = await loadIsland('dreams/index.jsx');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === '/api/models') return new Response('{}', { status: 404 });
    if (wait) await wait.promise;
    return Response.json(status);
  };
  let island;
  const store = createDreamingStore({ confirm() {}, getProjects: () => PROJECTS, timers: { setTimeout: () => 0, clearTimeout() {} } });
  t.after(async () => {
    globalThis.fetch = realFetch;
    await act(async () => { island?.unmount(); });
  });
  await act(async () => { island = mountDreams(host('dreams'), { store }); });
  await act(async () => { store.open('core'); await sleep(30); });
  await act(async () => { await sleep(20); });
  return { act, store };
}

test('the first Dreams response never takes focus away from a user who moved on', { skip: islandsSkip }, async (t) => {
  const wait = Promise.withResolvers();
  const { act } = await fixture(t, STATUS, wait);
  const close = document.querySelector('#dreams-dialog button:not([data-close])');
  assert.ok(close);
  await act(async () => { close.focus(); });
  assertSameNode(document.activeElement, close, 'header has focus');
  await act(async () => { wait.resolve(); await sleep(35); });
  await act(async () => { await sleep(20); });
  assertSameNode(document.activeElement, close, 'loading should not restart navigation');
});

test('the review comes before controls, folds keep their state and navigation reveals evidence', { skip: islandsSkip }, async (t) => {
  const note = { id: 'm', type: 'feedback', title: 'A preference', text: '<img src=x>', createdAt: STATUS.lastSweepAt, evidence: [] };
  const doc = { ...STATUS, revision: '1'.repeat(64), staleProposal: true,
    reflection: { state: 'ready', memory: [note], limitations: [], proposal: { id: 'p', createdAt: STATUS.lastSweepAt,
      model: 'fake/example', summary: '<script>unsafe</script>', operations: [{ action: 'remove', targetIds: ['m'],
        before: [note], after: null, reason: 'Obsolete', evidence: [], title: null, type: null, text: null }] } } };
  const { act, store } = await fixture(t, doc);
  const dialog = $('dreams-dialog').el;
  const ids = [...dialog.querySelectorAll('[id]')].map((node) => node.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('dreams-proposal') && ids.indexOf('dreams-proposal') < ids.indexOf('dreams-sweep'));
  assert.ok(!dialog.querySelector('img,script,form form'));
  assert.equal($('dreams-apply-proposal').disabled, true);
  assert.equal($('dreams-reject').disabled, false);
  assert.match($('dreams-proposal-summary').textContent, /<script>/);
  assert.match($('dreams-reflect-budget').textContent, /2,048 tokens.*60 seconds/);
  const source = dialog.querySelector('#dreams-memory details');
  assert.ok(source);
  assert.match(source.querySelector('summary').textContent, /run\.json/);
  assert.equal(source.open, false);
  assert.match(source.textContent, /projects\/core\/chats\/a\/run\.json/);
  const tab = dialog.querySelector('.sheet-index button[aria-controls="dreams-replay"]');
  assert.ok(tab);
  const fold = $('dreams-replay').el;
  assert.equal(fold.open, false);
  await act(async () => { tab.click(); await sleep(20); });
  assert.equal(fold.open, true);
  assertSameNode(document.activeElement, fold.querySelector('summary'), 'fold gets focus');
  await act(async () => { await store.retry(); });
  assert.equal(fold.open, true);
  assertSameNode(document.activeElement, fold.querySelector('summary'), 'reread preserves focus');
  await act(async () => { store.setField('tokens', '512'); });
  assert.match($('dreams-limit-note').textContent, /saved limits/);
  assert.equal($('dreams-foot').textContent, 'Unsaved settings');
});
