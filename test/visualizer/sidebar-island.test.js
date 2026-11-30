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
  assert.match($('nav-empty').textContent, /^No project yet/);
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
