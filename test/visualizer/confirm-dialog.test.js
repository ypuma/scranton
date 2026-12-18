// The shared confirm dialog: confirm-store.js keeps one question, runs its action on OK, keeps it open with an error
// and drops a question about the chat on screen when the chat changes; the island (visualizer/src/confirm/) draws it
// with Cancel focused first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createConfirmStore } from '../../visualizer/public/js/confirm-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

test('store: OK runs the action once; an error keeps the question; the focus it names goes to onClosed', async () => {
  const closed = [];
  const store = createConfirmStore({ onClosed: (focus) => closed.push(focus) });
  let calls = 0;
  let answer = { error: 'The server did not answer. Is it still running?' };
  store.ask({ title: 'Stop this run?', detail: 'It ends.', ok: 'Stop run', action: async () => { calls += 1; return answer; } });
  assert.deepEqual(store.snapshot(), { open: true, title: 'Stop this run?', detail: 'It ends.', ok: 'Stop run', busy: false, error: '' });
  const first = store.accept();
  assert.equal(store.snapshot().busy, true);
  await store.accept();
  await first;
  assert.equal(calls, 1, 'a second press while it runs does nothing');
  assert.deepEqual([store.snapshot().open, store.snapshot().busy, store.snapshot().error], [true, false, 'The server did not answer. Is it still running?']);
  answer = { focus: 'next' };
  await store.accept();
  assert.equal(store.snapshot().open, false);
  assert.deepEqual(closed, ['next']);
  store.cancel();
  assert.deepEqual(closed, ['next'], 'nothing to close');
});

test('store: a chat switch drops a scoped question, and an answer after it changes nothing', async () => {
  const store = createConfirmStore();
  let release;
  store.ask({ title: 'Release chat?', detail: '', ok: 'Release chat', scoped: 'a', action: () => new Promise((r) => { release = r; }) });
  const pending = store.accept();
  store.dropScoped();
  assert.equal(store.snapshot().open, false, 'the switch closes the question about chat a');
  store.ask({ title: 'Other', detail: '', ok: 'OK', action: async () => ({}) });
  release({ error: 'late' });
  await pending;
  assert.deepEqual([store.snapshot().title, store.snapshot().error], ['Other', ''], 'the late answer of chat a is not shown on the next question');
  store.dropScoped();
  assert.equal(store.snapshot().open, true, 'an unscoped question stays');
});

test('island: the question, Cancel focused first, OK busy while it runs, the error as an alert', { skip: islandsSkip }, async () => {
  const { act, mountConfirm } = await loadIsland('confirm/index.jsx');
  const store = createConfirmStore();
  await act(async () => { mountConfirm(host('confirm'), { store }); });
  assert.equal(document.querySelector('#confirm dialog')?.open ?? false, false, 'no dialog while no question is asked');
  let finish;
  await act(async () => {
    store.ask({ title: 'Delete Precise?', detail: 'This frees 574 MB.', ok: 'Delete model', action: () => new Promise((r) => { finish = r; }) });
    await sleep(30);
  });
  assert.equal(document.querySelector('#confirm dialog').open, true);
  assert.deepEqual([$('confirm-title').textContent, $('confirm-detail').textContent, $('confirm-ok').textContent], ['Delete Precise?', 'This frees 574 MB.', 'Delete model']);
  assertSameNode(document.activeElement, $('confirm-cancel').el, 'Cancel has focus first');
  await act(async () => { $('confirm-ok').el.click(); });
  assert.equal($('confirm-ok').el.getAttribute('aria-busy'), 'true');
  await act(async () => { finish({ error: 'model in use' }); await sleep(0); });
  assert.deepEqual([$('confirm-error').textContent, $('confirm-error').el.getAttribute('role')], ['model in use', 'alert']);
  await act(async () => { $('confirm-cancel').el.click(); await sleep(350); });
  assert.equal(store.snapshot().open, false);
  assert.equal(document.querySelector('#confirm dialog')?.open ?? false, false);
});

test('a running confirmation cannot be cancelled and a thrown action leaves a retryable question', async () => {
  const store = createConfirmStore();
  let reject, runs = 0;
  store.ask({ title: 'Continue?', action: () => {
    if (++runs === 1) return new Promise((_, no) => { reject = no; });
    return {};
  } });
  const done = store.accept().catch(() => {});
  store.cancel();
  const active = store.snapshot().open;
  reject(Error('internal operation'));
  await done;
  assert.equal(active, true);
  assert.equal(store.snapshot().busy, false);
  assert.ok(store.snapshot().error);
  await store.accept();
  assert.equal(store.snapshot().open, false);
  assert.equal(runs, 2);
});
