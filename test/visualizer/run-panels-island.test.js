// The run control's panels as the islands draw them (visualizer/src/control/) from run-panels-store.js: the
// answer panel with its decisions, feedback form and focus requests, the exit output, recovery with its buttons,
// the release note and the empty state's words. control-panel.js decides what they say (orphan-panel.test.js and
// the drawer tests drive that through fixtures/panels-probe.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRunPanelsStore } from '../../visualizer/public/js/run-panels-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const HITL = {
  title: 'Milestone m1 needs a decision', meta: 'milestone m1', reason: '<b>stalled</b> twice',
  options: [{ decision: 'feedback', label: 'Feedback for the Developer', primary: true }, { decision: 'retry', label: 'Retry' }],
  actions: true, feedbackLabel: 'Feedback for the Developer', disabled: false,
  feedback: { open: false, text: '', invalid: false, count: '0 / 16000' }, status: { text: '', tone: '', again: false },
};

test('answer, exit, recovery, release note and empty words; decisions reach the run control and focus follows', { skip: islandsSkip }, async () => {
  const { act, mountRunPanels } = await loadIsland('control/index.jsx');
  const store = createRunPanelsStore();
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  store.setActions(Object.fromEntries(['decide', 'toggleFeedback', 'cancelFeedback', 'sendFeedback', 'setFeedback', 'answerAgain', 'dismissExit', 'checkRecovery', 'stopOrphan', 'release'].map((n) => [n, record(n)])));
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountRunPanels({ hitl: host('hitl-island'), exit: host('exit-island'), recovery: host('recovery-island'), empty: host('empty-island') }, { store }); });

  assert.equal($('hitl').missing, true, 'nothing to answer: no panel');
  assert.match($('empty-cli').textContent, /^No run yet - start one with scranton run/);

  await run(() => store.set({ hitl: HITL, empty: { enabled: true, kind: 'chat', title: 'No run in this chat yet', detail: 'describe the goal above and start the first run' } }));
  assert.equal($('hitl-title').textContent, 'Milestone m1 needs a decision');
  assert.equal($('hitl-reason').textContent, '<b>stalled</b> twice', 'server text stays text');
  assert.equal($('hitl-reason').el.querySelector('b'), null);
  assert.equal($('empty-control').el.dataset.kind, 'chat');
  assert.equal($('empty-control-title').textContent, 'No run in this chat yet');

  await run(() => $('hitl-decision-retry').el.click());
  assert.deepEqual(calls.at(-1), ['decide', 'retry']);
  await run(() => store.set({ hitl: { ...HITL, feedback: { ...HITL.feedback, open: true } } }));
  assert.equal($('hitl-decision-feedback').el.getAttribute('aria-expanded'), 'true');
  assert.equal($('hitl-text').input.maxLength, 16000);
  assert.ok(document.querySelector('[data-dictate="hitl-text"]'), 'the mic host is there for dictation.js');
  await run(() => store.want('hitl-text'));
  assertSameNode(document.activeElement, $('hitl-text').input, 'the feedback box takes the focus it was given');
  await run(() => $('hitl-text').input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.deepEqual(calls.at(-1), ['cancelFeedback']);
  await run(() => store.set({ hitl: { ...HITL, actions: false, status: { text: 'No reply 9 s after sending (Retry).', tone: 'error', again: true } } }));
  assert.equal($('hitl-actions').missing, true, 'an answer on its way has no decisions to press');
  await run(() => $('hitl-again').el.click());
  assert.deepEqual(calls.at(-1), ['answerAgain']);

  await run(() => store.set({ exit: { key: 'k1', title: 'Run process exited with code 1', aside: 'run · 10:00', asideTitle: 'goal', hint: '', tail: 'line 1\nline 2' } }));
  assert.equal($('exit-title').textContent, 'Run process exited with code 1');
  assert.equal($('exit-tail').textContent, 'line 1\nline 2');
  assert.equal($('exit-hint').missing, true);
  await run(() => $('exit-dismiss').el.click());
  assert.deepEqual(calls.at(-1), ['dismissExit']);

  const recovery = {
    title: 'Recovery required', meta: 'run 2dda5818', detail: 'An earlier run still holds this chat.', error: 'EBUSY', times: '', status: '',
    stop: { shown: false, disabled: true, label: 'Request stop' }, release: { shown: true, disabled: false, label: 'Release chat' },
  };
  await run(() => store.set({ recovery }));
  assert.equal($('recovery-stop').missing, true, 'a process that is gone reads no stop request');
  assert.equal($('recovery-error').textContent, 'EBUSY');
  await run(() => $('recovery-release').el.click());
  assert.deepEqual(calls.at(-1), ['release']);
  await run(() => store.want('recovery-check'));
  assertSameNode(document.activeElement, $('recovery-check').el, 'Check again takes the focus');
  await run(() => store.set({ recovery: null, releaseNote: 'Chat released. Docker is not reachable.' }));
  assert.equal($('recovery').missing, true);
  assert.equal($('release-note').textContent, 'Chat released. Docker is not reachable.');
  assert.equal($('release-note').el.getAttribute('role'), null, 'the note is not a second live region');
});

async function bind() {
  const { act, mountRunPanels } = await loadIsland('control/index.jsx');
  const store = createRunPanelsStore(), calls = [];
  store.setActions({ sendFeedback() { calls.push('send'); }, cancelFeedback() { calls.push('cancel'); } });
  const run = fn => act(async () => { await fn(); await sleep(20); });
  await run(() => {
    mountRunPanels({ hitl: host('hitl-island'), exit: host('exit-island'), recovery: host('recovery-island'), empty: host('empty-island') }, { store });
    store.set({ hitl: { ...HITL, feedback: { ...HITL.feedback, open: true } } });
  });
  return { run, store, calls, field: $('hitl-text').input };
}

test('one feedback focus request moves focus exactly once across all mounted panels', { skip: islandsSkip }, async t => {
  const { run, store, field } = await bind();
  const focus = t.mock.method(field, 'focus');
  await run(() => store.want('hitl-text'));
  assert.equal(focus.mock.callCount(), 1);
  await run(() => store.set({ releaseNote: 'other news' }));
  assert.equal(focus.mock.callCount(), 1);
});

test('composing text never submits feedback or closes the field', { skip: islandsSkip }, async () => {
  const { run, field, calls } = await bind();
  for (const key of ['Enter', 'Escape']) {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, ctrlKey: true, cancelable: true });
    Object.defineProperty(event, 'isComposing', { value: true });
    await run(() => field.dispatchEvent(event));
  }
  assert.deepEqual(calls, []);
  await run(() => field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, metaKey: true })));
  assert.deepEqual(calls, ['send']);
});

test('reason, feedback error, status and silent exit are readable from the keyboard', { skip: islandsSkip }, async () => {
  const { run, store, field } = await bind();
  await run(() => store.set({
    hitl: { ...store.snapshot().hitl, feedback: { ...HITL.feedback, open: true, invalid: true }, status: { text: 'Write feedback first.', tone: 'error' } },
    exit: { key: 'k', title: 'Run ended with SIGKILL', aside: 'run', hint: '', tail: '' },
  }));
  assert.equal($('hitl-reason').el.tabIndex, 0);
  assert.match(field.getAttribute('aria-describedby') ?? '', /hitl-status/);
  assert.equal($('hitl-status').el.tabIndex, -1);
  assert.match($('exit-tail').textContent, /No output captured/);
  assert.equal($('exit-tail').el.tabIndex, 0);
  assert.ok($('exit-tail').el.getAttribute('role'));
});

test('keep evidence once, and keep Retry available beside decisions even when the empty state is hidden', { skip: islandsSkip }, async () => {
  const { act, mountRunPanels } = await loadIsland('control/index.jsx');
  const store = createRunPanelsStore();
  const calls = [];
  store.setActions({ retryControl() { calls.push('retry'); } });
  await act(async () => {
    mountRunPanels({ hitl: host('hitl-island'), recovery: host('recovery-island'), empty: host('empty-island') }, { store });
    store.set({ hitl: { ...HITL, reason: HITL.title + ': ' + HITL.reason },
      empty: { enabled: true, kind: 'offline', title: 'Cannot reach Scranton', detail: 'Try again' } });
  });
  assert.equal($('hitl-reason').textContent, HITL.reason);
  assert.equal(document.querySelectorAll('#control-retry').length, 1);
  assert.ok(document.querySelector('#recovery-island #control-retry'));
  await act(async () => $('control-retry').el.click());
  assert.deepEqual(calls, ['retry']);
  await act(async () => store.set({ hitl: { ...HITL, reason: HITL.title + ' changed' }, empty: { enabled: true, kind: '' } }));
  assert.equal($('hitl-reason').textContent, HITL.title + ' changed');
  await act(async () => store.set({ hitl: { ...HITL, title: 'No progress.', reason: 'No progress. Check failed.' } }));
  assert.equal($('hitl-reason').textContent, 'Check failed.');
  assert.equal($('control-retry').missing, true);
});
