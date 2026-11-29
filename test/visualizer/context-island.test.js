// The Context drawer as the island draws it (visualizer/src/context/) from context-store.js: the summary and blocks
// as text, a block the human opened staying open across a reread, the notes with their mic host, and Escape leaving
// the inline confirmation first. context.test.js drives the store's logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContextStore } from '../../visualizer/public/js/context-store.js';
import { islandsSkip, loadIsland, host, view as $ } from './fixtures/islands.js';

const NAV = { mode: 'registry', projects: [{ id: 'core', name: 'Core', workspace: '', chats: [{ id: 'a', title: 'Alpha', status: 'idle', runs: 7 }] }] };
const RULE = { mode: 'percent', value: 10 };
const CHAT = {
  v: 2, engine: 'team', settings: { crossChat: true, budget: RULE, models: {} }, reset: null,
  model: { id: 'anthropic/claude-sonnet-4-5', window: 200000, known: true },
  budget: { tokens: 20000, used: 1053, mode: 'percent', value: 10, source: 'project', capped: null },
  turns: { total: 7, visible: 5, detailed: 4, condensed: 1, omitted: 0 },
  otherChats: { chats: 2, turns: 5 }, notes: { chars: 120, tokens: 30, limit: 16000, cut: false }, memory: { chars: 0, tokens: 0 },
  truncated: false, degraded: false,
  sections: [
    { id: 'notes', title: 'Project notes', chars: 11, tokens: 3, text: 'Use tabs.\n', exact: true },
    { id: 'recent', title: 'This chat - recent turns', chars: 40, tokens: 10, text: '#5 [success] add login\n<b>not html</b>', exact: true },
  ],
  developer: null,
};
const PROJECT = {
  v: 2, settings: { crossChat: true, budget: RULE, models: {} },
  defaults: { budget: RULE, window: 128000, percent: [1, 50], tokens: [1000, 200000], models: 32, pipeline: [4000, 18750], pipelineBytes: { history: [12000, 50000], context: [4000, 25000] } },
  notes: { text: 'Use tabs.', chars: 9, tokens: 3, limit: 16000, updatedAt: '2026-11-16T10:00:00.000Z' },
  chats: [{ id: 'a', title: 'Alpha', engine: 'team', turns: 7, lastActiveAt: null, reset: false }],
};

test('summary and blocks as text; an opened block stays open across a reread; Escape leaves the inline question first', { skip: islandsSkip }, async (t) => {
  const { act, mountContext } = await loadIsland('context/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => Response.json(url.includes('/chats/') ? CHAT : PROJECT);
  const store = createContextStore({ getProjects: () => NAV, confirm() {} });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountContext(host('context'), { store }); });
  await run(() => store.setScope({ project: 'core', chat: 'a' }));
  await run(() => store.open());
  assert.equal(document.querySelector('#context dialog').open, true);
  assert.equal($('context-chat').textContent, 'Alpha');
  assert.equal($('context-engine').textContent, 'Team');
  const sections = $('context-sections').el;
  assert.match(sections.textContent, /This chat - recent turns/);
  assert.match(sections.textContent, /<b>not html<\/b>/, 'shown as the characters it is');
  assert.equal(sections.querySelector('b'), null, 'never parsed into an element');

  // open the second block, read again: it stays open
  const toggles = () => [...sections.querySelectorAll('button[aria-expanded]')];
  await run(() => toggles()[1].click());
  assert.equal(toggles()[1].getAttribute('aria-expanded'), 'true');
  await run(() => store.refresh());
  assert.equal(toggles()[1].getAttribute('aria-expanded'), 'true', 'the reread leaves it open');

  assert.equal($('context-notes').value, 'Use tabs.');
  assert.equal($('context-notes').input.maxLength, 16000);
  assert.ok(document.querySelector('[data-dictate="context-notes"]'), 'the mic host is there for dictation.js');

  await run(() => $('context-reset').el.click());
  assert.match($('context-reset-question').textContent, /Leave the 5 earlier turns of this chat out of the next turns\?/);
  await run(() => document.querySelector('#context dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal($('context-reset-confirm').missing, true, 'Escape leaves the question first');
  assert.equal(document.querySelector('#context dialog').open, true, 'and the drawer stays');
});
