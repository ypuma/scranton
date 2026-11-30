// The view bar as its island draws it (visualizer/src/viewbar/) from viewbar-store.js, filled by viewbar.js from the
// chat header's switch and the top bar's handles: nine buttons with their names visible under the icons, native
// titles, toggles for the views and side panels and dialog buttons for setup, presses that reach their owners, and
// the second view named as the chat names it (Details in a pipeline chat).
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createViewbarStore } from '../../visualizer/public/js/viewbar-store.js';
import { createChatHeadStore } from '../../visualizer/public/js/chat-head-store.js';
import { createTopbarStore } from '../../visualizer/public/js/topbar-store.js';
import { createViewBar } from '../../visualizer/public/js/viewbar.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

test('nine named buttons, toggles and dialogs, presses to their owners, Details for a pipeline chat', { skip: islandsSkip }, async () => {
  const { act, mountViewbar } = await loadIsland('viewbar/index.jsx');
  const viewbar = createViewbarStore();
  const head = createChatHeadStore();
  const topbar = createTopbarStore();
  const pressed = [];
  head.on('viewMode', (mode) => pressed.push(['viewMode', mode]));
  topbar.on('accounts', () => pressed.push(['accounts']));
  for (const part of ['think', 'plan', 'settings']) viewbar.on(part, () => pressed.push([part]));
  createViewBar({ topbar, head, viewbar });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountViewbar(host('viewbar-island'), { store: viewbar }); });
  assert.equal($('bar-chat').missing, true, 'Chat and Dashboard wait for a chat with a Chat view');
  assert.equal($('bar-accounts').missing, true, 'Accounts waits for the run controls and /api/auth');

  await run(() => {
    head.set('thread', { shown: true, chat: true });
    head.set('viewMode', { offered: true, mode: 'dashboard', dash: 'Details' });
    topbar.set('actions', { shown: true });
    topbar.set('agents', { shown: true });
    topbar.set('accounts', { shown: true, login: true, mark: '●', title: 'Accounts: sign-in in progress' });
  });
  const buttons = [...document.querySelectorAll('#viewbar button')];
  assert.deepEqual(buttons.map((b) => b.id), ['bar-chat', 'bar-dash', 'bar-think', 'bar-plan', 'bar-browser', 'bar-changes', 'bar-agents', 'bar-accounts', 'bar-settings']);
  assert.deepEqual(buttons.map((b) => b.querySelector('.bar-label').textContent), ['Chat', 'Details', 'Thinking', 'Plan', 'Browser', 'Changes', 'Agents', 'Accounts', 'Settings'],
    'every icon shows its name; a pipeline chat calls its second view Details');
  for (const b of buttons) {
    assert.ok(b.title, `${b.id}: touch users keep the tooltip text`);
    assert.equal(b.querySelector('svg').getAttribute('aria-hidden'), 'true');
    if (['bar-chat', 'bar-dash', 'bar-think', 'bar-plan', 'bar-browser', 'bar-changes'].includes(b.id)) assert.ok(b.hasAttribute('aria-pressed'), `${b.id} is a toggle`);
    else assert.equal(b.getAttribute('aria-haspopup'), 'dialog', `${b.id} opens a dialog`);
  }
  assert.equal($('bar-dash').el.getAttribute('aria-pressed'), 'true', 'the view on screen is pressed');
  assert.equal($('bar-think').el.getAttribute('aria-controls'), 'think-view');
  assert.equal($('bar-accounts-mark').textContent, '●');
  assert.equal($('bar-accounts').el.dataset.login, 'active');

  await run(() => $('bar-chat').el.click());
  await run(() => $('bar-accounts').el.click());
  await run(() => $('bar-think').el.click());
  await run(() => $('bar-plan').el.click());
  await run(() => $('bar-settings').el.click());
  assert.deepEqual(pressed, [['viewMode', 'chat'], ['accounts'], ['think'], ['plan'], ['settings']], 'each press goes to the part\'s owner');
  await run(() => viewbar.want('bar-settings'));
  assertSameNode(document.activeElement, $('bar-settings').el, 'focus comes back to the button that opened Settings');
});

test('the bar keeps its column and its phone tab bar, and a closed sidebar leaves the screen (app.css over Astryx)', () => {
  const app = readFileSync(new URL('../../visualizer/src/app.css', import.meta.url), 'utf8');
  assert.match(app, /\.viewbar \.bar-btn \{ position: relative; flex-direction: column; width: 4\.75rem;/, 'the name under the icon, as wide as the longest name');
  assert.match(app, /@media \(max-width: 600px\) \{\s*\.viewbar \.bar-btn \{ flex: 1 1 0; width: auto; min-width: 0;/, 'on a phone the buttons share the width');
  assert.match(app, /body\[data-nav="closed"\] \.astryx-side-nav\.sidebar, \.astryx-side-nav\.sidebar\[hidden\] \{ display: none; \}/);
  // no inline size on the buttons: it would win over the phone layout
  assert.doesNotMatch(readFileSync(new URL('../../visualizer/src/viewbar/viewbar.jsx', import.meta.url), 'utf8'), /style=\{/);
});

test('the view bar centres each icon over its label, whatever the label\'s width', () => {
  const app = readFileSync(new URL('../../visualizer/src/app.css', import.meta.url), 'utf8');
  assert.match(app, /\.viewbar \.bar-btn svg \{ margin-inline: auto; \}/);
  assert.match(app, /\.viewbar \.bar-label \{ display: block; text-align: center; \}/);
});
