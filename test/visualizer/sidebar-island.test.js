// The projects and chats sidebar as its island draws it (visualizer/src/nav/sidebar.jsx) from nav.js's view: a
// project row per project with its chats newest first, the chat on screen marked, the "..." row with its actions,
// + New chat, the empty list, and focus on the chat on screen. multiproject.test.js and dreaming.test.js drive nav.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

function fakeView(state) {
  const listeners = new Set();
  const calls = [];
  let s = { shown: true, single: false, canCreate: true, capacity: '1 running · up to 4 in parallel', status: { text: '', tone: '' }, projects: [], open: [], dreams: true, dreamsBlock: '', focus: { to: null, seq: 0 }, ...state };
  const record = (name) => (...args) => calls.push([name, ...args]);
  return {
    calls,
    snapshot: () => s,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(patch) { s = { ...s, ...patch }; for (const fn of listeners) fn(); },
    act: Object.fromEntries(['toggleProject', 'toggleActions', 'newChat', 'newProject', 'row', 'chosen'].map((n) => [n, record(n)])),
  };
}

const PROJECT = {
  id: 'core', name: 'Core', workspace: '/work/core', waiting: 1, running: 1, expanded: true, current: true, removeBlock: '',
  chats: [
    { id: 'b', title: 'Second', status: 'needs_human', label: 'needs you', glyph: '■', attention: true, current: false, runs: 2, removeBlock: '' },
    { id: 'a', title: 'First', status: 'done', label: 'done', glyph: '✓', attention: false, current: true, runs: 1, removeBlock: '' },
  ],
};

test('projects, chats, the chat on screen, the actions row, presses and focus', { skip: islandsSkip }, async () => {
  const { act, mountSidebar } = await loadIsland('nav/index.jsx');
  const view = fakeView({ projects: [PROJECT] });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountSidebar(host('sidebar-island'), { nav: { view } }); });

  assert.equal($('sidebar').el.tagName, 'NAV');
  assert.equal($('sidebar').el.getAttribute('aria-labelledby'), 'nav-title');
  const links = [...$('projects').el.querySelectorAll('a')];
  assert.deepEqual(links.map((a) => a.getAttribute('href')), ['#/p/core/c/b', '#/p/core/c/a']);
  assert.equal(links[1].getAttribute('aria-current'), 'page', 'the chat on screen');
  assert.match($('projects').textContent, /1 needs you/);
  assert.equal(links[0].querySelector('.chat-glyph')?.dataset.status, 'needs_human');
  assert.match(links[0].textContent, /needs you/);
  assert.ok(links[0].querySelector('.chat-attention'), 'compact visual badge on a background chat');
  assert.equal($('nav-capacity').textContent, '1 running · up to 4 in parallel');

  await run(() => links[0].click());
  assert.deepEqual(view.calls.at(-1), ['chosen']);
  const more = $('projects').el.querySelector('[data-more="nav-act-p-core"]');
  await run(() => more.click());
  assert.deepEqual(view.calls.at(-1), ['toggleActions', 'nav-act-p-core']);
  await run(() => view.set({ open: ['nav-act-p-core'] }));
  const row = $('nav-act-p-core').el;
  await run(() => row.querySelector('[data-act="dreams"]').click());
  assert.deepEqual(view.calls.at(-1), ['row', 'dreams', 'project', { project: 'core', chat: null }, '']);
  await run(() => $('projects').el.querySelector('[data-new-chat="core"]').click());
  assert.deepEqual(view.calls.at(-1), ['newChat', 'core']);

  await run(() => view.set({ focus: { to: 'current', seq: 1 } }));
  assertSameNode(document.activeElement, links[1], 'opening the list focuses the chat on screen');

  await run(() => view.set({ projects: [], single: true, canCreate: false }));
  assert.match($('nav-empty').textContent, /add a project folder/);
  assert.equal($('nav-mode').textContent, 'One project');
  assert.equal($('project-new').missing, true, 'a single-project server makes no projects');
  await run(() => view.set({ shown: false }));
  assert.equal($('sidebar').el.hidden, true, 'hidden until there are projects to show');
});

test('a Registry project offers its Pipeline skills next to Dreams; a single-project server does not', { skip: islandsSkip }, async () => {
  const { act, mountSidebar } = await loadIsland('nav/index.jsx');
  const view = fakeView({ projects: [PROJECT], skills: true, open: ['nav-act-p-core'] });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountSidebar(host('sidebar-island'), { nav: { view } }); });
  const button = () => $('nav-act-p-core').el?.querySelector('[data-act="skills"]') ?? null;
  assert.ok(button(), 'Skills is in the project row');
  assert.equal(button().getAttribute('aria-label'), 'Pipeline skills of Core');
  await run(() => button().click());
  assert.deepEqual(view.calls.at(-1), ['row', 'skills', 'project', { project: 'core', chat: null }]);
  await run(() => view.set({ single: true }));
  assert.equal(button(), null, 'the routes exist only on a Registry server');
  await run(() => view.set({ single: false, skills: false }));
  assert.equal(button(), null, 'without a page handler there is no button');
});

test('quick open is independent of sidebar visibility and lets the keyboard pick an action', { skip: islandsSkip }, async () => {
  const { act, mountSidebar } = await loadIsland('nav/index.jsx');
  const view = fakeView({ projects: [{ ...PROJECT, expanded: false }] });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await run(() => mountSidebar(host('sidebar-island'), { nav: { view } }));
  const key = (el, name) => el.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, metaKey: name === 'k', bubbles: true }));
  $('quick-open').el.focus();
  await run(() => key(document, 'k'));
  assert.ok($('quick-dialog').el.open);
  assert.ok(!$('sidebar').el.contains($('quick-dialog').el));
  assert.match($('quick-list').textContent, /Second/);
  const field = $('quick-input').input;
  await run(() => key(field, 'ArrowUp'));
  assert.equal(document.querySelector('#quick-list [aria-selected="true"]')?.textContent, 'New projectAction');
  await run(() => key(field, 'Enter'));
  assert.deepEqual(view.calls, [['newProject']]);
  assert.ok(!$('quick-dialog').el.open);
});

test('the projects divider adjusts within bounds and resets from the keyboard', { skip: islandsSkip }, async () => {
  const { act, mountSidebar } = await loadIsland('nav/index.jsx');
  const view = fakeView({ projects: [PROJECT] });
  await act(async () => { mountSidebar(host('sidebar-island'), { nav: { view } }); });
  const separator = document.querySelector('[aria-controls="sidebar"][role="separator"]');
  const width = () => Number(separator.getAttribute('aria-valuenow'));
  const key = name => act(async () => {
    separator.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true }));
  });
  assert.equal(separator.getAttribute('aria-orientation'), 'vertical');
  await key('Home');
  assert.equal(width(), 232);
  await key('ArrowLeft');
  assert.equal(width(), 232);
  await key('ArrowRight');
  assert.equal(width(), 242);
  assert.equal(document.body.style.getPropertyValue('--sidebar-width'), '242px');
  await key('Enter');
  assert.equal(width(), 252);
});

test('quick open holds the picked chat through a reorder and refuses to substitute another after deletion', { skip: islandsSkip }, async () => {
  const { act, mountSidebar } = await loadIsland('nav/index.jsx');
  const view = fakeView({ projects: [PROJECT] });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await run(() => mountSidebar(host('sidebar-island'), { nav: { view } }));
  await run(() => $('quick-open').el.click());
  const field = $('quick-input').input;
  const key = (name) => field.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true }));
  const selected = () => document.querySelector('#quick-list [aria-selected="true"]');
  await run(() => key('ArrowDown'));
  assert.match(selected().textContent, /First/);
  await run(() => view.set({ projects: [{ ...PROJECT, chats: [...PROJECT.chats].reverse() }] }));
  assert.match(selected().textContent, /First/);
  await run(() => view.set({ projects: [{ ...PROJECT, chats: [PROJECT.chats[0]] }] }));
  assert.equal(Boolean(selected()), false);
  await run(() => key('Enter'));
  assert.deepEqual(view.calls, []);
  assert.ok($('quick-dialog').el.open);
  await run(() => key('ArrowDown'));
  assert.match(selected().textContent, /Second/);
});
