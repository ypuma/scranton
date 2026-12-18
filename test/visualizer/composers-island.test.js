// The composers as their islands draw them: the Follow up composer (src/thread/followup.jsx) from thread.js's
// composer with the context line, and the steering composer (src/chat/steer-composer.jsx) from a chat-steer.js mount,
// with its status line drawn in place or apart. The stores' logic is driven by chat-view.test.js, chat-panel.test.js
// and context-budget-limits.test.js through fixtures/followup-probe.js and fixtures/steer-probe.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

function fakeStore(initial, actions) {
  const listeners = new Set();
  const calls = [];
  let s = initial;
  const store = {
    calls,
    snapshot: () => s,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(patch) { s = { ...s, ...patch }; for (const fn of listeners) fn(); },
  };
  for (const name of actions) store[name] = (...args) => calls.push([name, ...args]);
  return store;
}

const FOLLOWUP = {
  shown: true, off: false, label: 'Follow up', text: '', invalid: false, count: '0 / 32768', maxLength: 32768, placeholder: 'Ask a question or describe a task...',
  textDisabled: false, sendDisabled: false, optionsDisabled: false, sendLabel: 'Follow up', fix: false, hint: 'Earlier turns of this chat are given to the team as context. Ctrl+Enter starts.',
  status: { text: '', tone: '' }, focus: { to: null, seq: 0 },
};
const IDS = { form: 'chat-view-form', to: 'chat-view-to', text: 'chat-view-input', count: 'chat-view-count', send: 'chat-view-send', block: 'chat-view-block', status: 'chat-view-status' };
const STEER = {
  ids: IDS, shown: true, enabled: true, off: false, block: 'Ctrl+Enter sends', recipients: [{ id: 'dwight-m1', label: 'Developer · m1 (working)' }], to: 'dwight-m1',
  toDisabled: false, text: '', count: '0 / 16000', sendDisabled: false, sendLabel: 'Send', status: { text: '', tone: '', unseen: false }, invalid: { to: false, text: false }, focus: { to: null, seq: 0 },
};

test('Follow up: the request, Options, the context line, the quiet line during a run, Open Options and focus', { skip: islandsSkip }, async () => {
  const { act, mountComposers } = await loadIsland('chat/index.jsx');
  const composer = fakeStore(FOLLOWUP, ['setText', 'submit', 'options', 'fix']);
  const context = fakeStore({ line: { text: 'Context: 5 turns · notes', tone: '', title: 'What the next turn receives' } }, ['open']);
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountComposers({ followup: host('followup-island') }, { followup: composer, context }); });

  assert.equal($('followup-text').input.maxLength, 32768);
  assert.equal($('followup-text').input.placeholder, 'Ask a question or describe a task...');
  assert.ok(document.querySelector('[data-dictate="followup-text"]'), 'the mic host is there for dictation.js');
  assert.equal($('context-line').textContent, 'Context: 5 turns · notes');
  await run(() => $('context-line').el.click());
  assert.deepEqual(context.calls.at(-1), ['open']);
  await run(() => $('followup-options').el.click());
  await run(() => $('followup').el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  assert.deepEqual(composer.calls.slice(-2), [['options'], ['submit']]);

  await run(() => composer.set({ fix: true, status: { text: 'Pick another model.', tone: 'error' }, focus: { to: 'fix', seq: 1 } }));
  assert.equal($('followup-status').textContent, 'Pick another model.');
  assertSameNode(document.activeElement, $('followup-fix').el, 'Open Options takes the focus');
  await run(() => $('followup-fix').el.click());
  assert.deepEqual(composer.calls.at(-1), ['fix']);

  await run(() => composer.set({ off: true, sendDisabled: true, hint: 'A run is in progress. Follow up once it has finished.' }));
  assert.equal($('followup-text').missing, true, 'a run is going: one quiet line, no field');
  assert.equal($('followup-hint').textContent, 'A run is in progress. Follow up once it has finished.');
  assert.equal($('followup').el.dataset.off, 'true');
  await run(() => composer.set({ shown: false }));
  assert.equal($('followup').missing, true);
});

test('steering: recipient, message, block line, Send, its status line in place or apart, and focus', { skip: islandsSkip }, async () => {
  const { act, mountComposers } = await loadIsland('chat/index.jsx');
  const steer = fakeStore(STEER, ['setText', 'setTo', 'submit']);
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => {
    mountComposers({ steer: host('steer-island') }, { steer });
  });
  assert.equal($('chat-view-input').input.maxLength, 16000);
  assert.equal($('chat-view-block').textContent, 'Ctrl+Enter sends');
  assert.ok(document.querySelector('[data-dictate="chat-view-input"]'), 'the field has its mic host (the Messages one: activity-panel-island.test.js)');
  await run(() => $('chat-view-form').el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  assert.deepEqual(steer.calls.at(-1), ['submit']);
  await run(() => steer.set({ status: { text: 'Queued for the Developer (m1).', tone: '', unseen: false }, focus: { to: 'text', seq: 1 } }));
  assert.equal($('chat-view-status').textContent, 'Queued for the Developer (m1).');
  assertSameNode(document.activeElement, $('chat-view-input').input, 'the message field takes the focus again');

  // the Messages composer and its news line (drawn outside the panels): activity-panel-island.test.js
  await run(() => steer.set({ shown: false }));
  assert.equal($('chat-view-form').missing, true, 'out of the Chat view, or without a run, no form');
});

test('only a new shortcut outside composition can start a run or send a message', { skip: islandsSkip }, async () => {
  const { act, mountComposers } = await loadIsland('chat/index.jsx');
  const composer = fakeStore(FOLLOWUP, ['submit']);
  const steer = fakeStore(STEER, ['submit']);
  await act(async () => {
    mountComposers({ followup: host('followup-island'), steer: host('steer-island') }, { followup: composer, steer });
  });
  for (const [id, store] of [['followup-text', composer], ['chat-view-input', steer]]) {
    const key = async (attrs) => act(async () => {
      const ev = new window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, cancelable: true, bubbles: true });
      for (const [name, value] of Object.entries(attrs)) Object.defineProperty(ev, name, { value });
      $(id).input.dispatchEvent(ev);
    });
    for (const attrs of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) await key(attrs);
    assert.deepEqual(store.calls, [], id);
    await key({});
    assert.deepEqual(store.calls, [['submit']], id);
  }
});

test('changing the owner of the same editor cancels dictation immediately, including while permission is pending', { skip: islandsSkip }, async () => {
  const { act, mountComposers } = await loadIsland('chat/index.jsx');
  const { createDictation } = await import('../../visualizer/public/js/dictation.js');
  const { fakeServer, fakeTimers, status, settle } = await import('./fixtures/voice.js');
  const server = fakeServer(status());
  const clock = fakeTimers();
  const starts = [], stops = [];
  const permission = Promise.withResolvers();
  const audio = { async startCapture({ signal }) {
    const n = starts.push(signal);
    if (n === 2) await permission.promise;
    return { cancel: () => stops.push(n) };
  } };
  const hostA = host('followup-island'), hostB = host('steer-island');
  const voice = createDictation({ fetcher: server.fetcher, audio, timers: clock });
  await settle();
  const composer = fakeStore({ ...FOLLOWUP, scope: 1 }, ['submit', 'setText']);
  const steer = fakeStore({ ...STEER, scope: 1 }, ['submit', 'setTo', 'setText']);
  const run = fn => act(async () => { fn(); await settle(); });
  await run(() => mountComposers({ followup: hostA, steer: hostB }, { followup: composer, steer }));
  const record = async id => {
    const mic = document.querySelector('[data-dictate="' + id + '"]');
    assert.equal(mic?.hidden, false, id);
    await run(() => mic.querySelector('.dictate-mic').click());
  };
  const text = $(IDS.text).input;
  await record(IDS.text);
  await run(() => steer.set({ to: 'angela-m2' }));
  assertSameNode($(IDS.text).input, text);
  assert.deepEqual(stops, [1]);
  await record('followup-text');
  await run(() => composer.set({ scope: 2 }));
  assert.equal(starts[1].aborted, true);
  await run(() => permission.resolve());
  assert.deepEqual(stops, [1, 2]);
  await record(IDS.text);
  await run(() => steer.set({ scope: 2 }));
  await record('followup-text');
  await run(() => composer.set({ shown: false }));
  assert.deepEqual(stops, [1, 2, 3, 4]);
  assert.equal(voice.session(), null);
  assert.equal(server.voiceCalls('/api/voice/transcribe').length, 0);
  assert.equal(clock.pending(250), 0);
});
