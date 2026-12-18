// The chat header as its island draws it (visualizer/src/thread/chat-head.jsx) from chat-head-store.js: the names
// with the chat's state, Rename, the Run toggle, the run picker once there is an earlier run, the replay banner, the
// empty state with its action and the Accounts note, presses that reach their owners, and focus requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createChatHeadStore } from '../../visualizer/public/js/chat-head-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

test('names, toggle, picker, banner, empty state, presses and focus', { skip: islandsSkip }, async () => {
  const { act, mountChatHead } = await loadIsland('thread/index.jsx');
  const store = createChatHeadStore();
  const pressed = [];
  for (const part of ['rename', 'rail', 'picker', 'back', 'emptyAction', 'accounts']) store.on(part, (...args) => pressed.push([part, ...args]));
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountChatHead(host('chat-head-island'), { store }); });
  assert.equal($('thread').el.hidden, true, 'hidden until projects or a run are there');

  await run(() => {
    store.set('thread', { shown: true, chat: true });
    store.set('name', { project: 'Core', projectTitle: 'Core\n/work/core', title: 'Build <b>it</b>', state: '■ needs you', loud: true, rename: true });
    store.set('rail', { shown: true, expanded: false, controls: 'run-rail', popup: false, label: 'Last run', fig: '$0.010' });
    store.set('picker', { shown: true, choices: [{ value: 'live', text: 'Live', title: '' }], value: 'live', disabled: true, title: 'This chat has no earlier runs yet' });
  });
  assert.equal($('thread-title').textContent, 'Build <b>it</b>', 'a title is text');
  assert.equal($('thread-title').el.querySelector('b'), null);
  assert.equal($('thread-project').el.title, 'Core\n/work/core');
  assert.equal($('thread-state').textContent, '■ needs you');
  assert.equal($('rail-toggle').textContent, 'Last run $0.010');
  assert.equal($('rail-toggle').el.getAttribute('aria-expanded'), 'false');
  assert.equal($('thread-runs').missing, true, 'one choice is no choice');
  await run(() => $('thread-rename').el.click());
  await run(() => $('rail-toggle').el.click());
  assert.deepEqual(pressed, [['rename'], ['rail']]);

  await run(() => {
    store.set('picker', { choices: [{ value: 'live', text: 'Live', title: '' }, { value: 'r1', text: 'Run 1', title: 'First' }], disabled: false });
    store.set('banner', { shown: true, detail: 'run 1 · r1 · "First"', title: 'First' });
  });
  assert.equal(Boolean($('thread-runs').missing), false);
  assert.equal($('replay-detail').textContent, 'run 1 · r1 · "First"');
  await run(() => $('replay-back').el.click());
  assert.deepEqual(pressed.at(-1), ['back']);
  await run(() => store.want('replay-back'));
  assertSameNode(document.activeElement, $('replay-back').el, 'Back to live takes the focus');

  await run(() => {
    store.set('thread', { chat: false });
    store.set('empty', { shown: true, title: 'No project yet.', detail: 'Create one for a folder on this computer; every project keeps its own chats.', action: '+ New project', accounts: true });
  });
  assert.equal($('thread-empty-title').textContent, 'No project yet.');
  assert.equal($('replay-banner').missing, true, 'no banner without a chat');
  await run(() => $('thread-empty-action').el.click());
  await run(() => $('thread-empty-accounts-open').el.click());
  assert.deepEqual(pressed.slice(-2), [['emptyAction'], ['accounts']]);
  await run(() => store.set('empty', { draft: 'task' }));
  assert.equal(document.querySelector('[data-dictate="first-request"]')?.hidden, true);
  assert.equal($('first-request').input.maxLength, 32768);
  await run(() => store.set('empty', { draft: null }));
  assert.ok(!document.querySelector('[data-dictate="first-request"]'));
});
