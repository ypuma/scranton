// The top bar as its island draws it (visualizer/src/topbar/) from topbar-store.js: the projects toggle with its
// count, Stop run and New run with their reasons, presses that reach each part's owner, focus requests, and the
// desktop window controls with the glyph and the highlight window-controls.js sets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTopbarStore } from '../../visualizer/public/js/topbar-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

test('toggle, run controls, presses, focus and window controls', { skip: islandsSkip }, async () => {
  const { act, mountTopbar } = await loadIsland('topbar/index.jsx');
  const store = createTopbarStore();
  const pressed = [];
  for (const part of ['nav', 'stop', 'newRun']) store.on(part, () => pressed.push(part));
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountTopbar(host('topbar-island'), { store }); });

  assert.equal($('topbar').el.tagName, 'HEADER');
  assert.equal($('nav-toggle').missing, true, 'no projects: no toggle');
  assert.equal($('run-actions').missing, true, 'no run control: no run actions');
  assert.equal($('window-controls').missing, true, 'a browser has no window controls');

  await run(() => {
    store.set('nav', { shown: true, expanded: false, label: 'Show projects and chats', alert: 2, title: '2 chats in the background need you' });
    store.set('actions', { shown: true });
    store.set('newRun', { disabled: true, title: 'A run is in progress in this chat' });
    store.set('stop', { shown: true, disabled: false, label: 'Stop run', title: 'Stop the run (finishes it as aborted)' });
  });
  assert.equal($('nav-toggle').el.getAttribute('aria-expanded'), 'false');
  assert.equal($('nav-toggle').el.getAttribute('aria-controls'), 'sidebar');
  assert.equal($('nav-alert').textContent, '2');
  assert.equal($('new-run').el.getAttribute('aria-disabled'), 'true', 'still focusable, so its reason can be heard');
  await run(() => $('new-run').el.click());
  await run(() => $('stop-run').el.click());
  await run(() => $('nav-toggle').el.click());
  assert.deepEqual(pressed, ['newRun', 'stop', 'nav'], 'each press goes to the part that owns it');
  await run(() => store.want('new-run'));
  assertSameNode(document.activeElement, $('new-run').el, 'New run takes the focus it is given');

  await run(() => store.set('windowControls', { shown: true, maximized: true, hot: 'win-close' }));
  assert.deepEqual(['win-minimize', 'win-maximize', 'win-close'].map((id) => $(id).el.getAttribute('aria-label')), ['Minimize', 'Restore', 'Close']);
  assert.equal($('win-maximize').el.dataset.maximized, 'true', 'the restore glyph shows');
  assert.equal($('win-close').el.dataset.hot, 'true');
  assert.equal($('win-close').el.tabIndex, -1, 'never in the tab order');
});
