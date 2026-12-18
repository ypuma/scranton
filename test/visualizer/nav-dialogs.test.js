// New project, Rename and Remove from the sidebar, as the island draws them (visualizer/src/nav/form-dialog.jsx)
// from form-dialog-store.js. nav.js decides what each shows and does; project-folder.test.js covers its picker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFormDialogStore } from '../../visualizer/public/js/form-dialog-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const island = { skip: islandsSkip };

async function dialogs() {
  const { act, mountNavDialogs } = await loadIsland('nav/index.jsx');
  const store = createFormDialogStore();
  let browsed = 0;
  await act(async () => { mountNavDialogs(host('nav-dialogs'), { nav: { dialog: store, browse: () => { browsed += 1; } } }); });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  const type = (id, text) => run(() => {
    const input = $(id).input;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return { store, run, type, browsed: () => browsed };
}

const PROJECT = {
  kind: 'project', title: 'New project', submitLabel: 'Create project', fields: { name: '', folder: '', create: true },
  limits: { folder: 1024 }, hint: 'Absolute path of the folder the agents work in.', browse: { enabled: true, title: 'Choose the project folder' },
  note: { text: '', tone: '' },
};

test('New project: the fields, Create only with a folder, the name focused, and Browse handed to the page', island, async () => {
  const d = await dialogs();
  const asked = [];
  await d.run(() => d.store.open(PROJECT, async (f) => { asked.push(f); return { error: 'The folder must be an absolute path.', field: 'folder' }; }, 'name'));
  assert.equal(document.querySelector('#nav-dialogs dialog').open, true);
  assert.equal($('p-title').textContent, 'New project');
  assertSameNode(document.activeElement, $('p-name').input, 'the name has focus');
  assert.deepEqual([$('p-create').checked, $('p-create').disabled], [false, true], 'no folder, no create option');
  await d.type('p-name', 'App');
  await d.type('p-folder', 'relative');
  assert.deepEqual([$('p-create').checked, $('p-create').disabled], [true, false]);
  assert.equal($('p-folder-hint').textContent, PROJECT.hint);
  await d.run(() => $('p-browse').el.click());
  assert.equal(d.browsed(), 1);

  await d.run(() => $('p-submit').el.closest('form').requestSubmit());
  assert.deepEqual(asked, [{ name: 'App', folder: 'relative', create: true }]);
  assert.deepEqual([$('p-error').textContent, $('p-error').el.getAttribute('role')], ['The folder must be an absolute path.', 'alert']);
  assert.equal($('p-folder').input.getAttribute('aria-invalid'), 'true');
  assertSameNode(document.activeElement, $('p-folder').input, 'the field the error is about takes focus');
  await d.type('p-folder', 'C:\\app');
  assert.equal($('p-folder').input.getAttribute('aria-invalid'), null, 'typing clears the mark');
  await d.type('p-folder', `C:\\${'x'.repeat(1100)}`);
  assert.equal(d.store.snapshot().fields.folder.length, 1024, 'the field takes at most 1024 characters');

  await d.run(() => d.store.patch({ waiting: true, note: { text: 'Waiting for the folder picker...', tone: 'busy' } }));
  assert.equal($('p-submit').disabled, true, 'Create project waits for the picker');
  assert.deepEqual([$('p-browse-status').textContent, $('p-browse-status').tone], ['Waiting for the folder picker...', 'busy']);
});

test('Rename selects the name; Remove asks about the history of a project only and focuses Cancel', island, async () => {
  const d = await dialogs();
  await d.run(() => d.store.open({ kind: 'rename', title: 'Rename chat', submitLabel: 'Rename', label: 'Title', fields: { value: 'Login bug' }, limits: { value: 120 } }, async () => ({}), 'value-select'));
  const input = $('rn-input').input;
  assert.equal(input.value, 'Login bug');
  assertSameNode(document.activeElement, input, 'the field has focus');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [0, 9], 'the whole name is selected to type over');
  await d.run(() => d.store.close());

  const removed = [];
  await d.run(() => d.store.open({ kind: 'remove', title: 'Remove project Core?', detail: 'Core leaves the project list.', submitLabel: 'Remove project', fields: { history: false } },
    async (f) => { removed.push(f); return {}; }, 'cancel'));
  assert.equal($('rm-detail').textContent, 'Core leaves the project list.');
  assertSameNode(document.activeElement, $('rm-cancel').el, 'Cancel has focus');
  await d.run(() => $('rm-history').input.click());
  await d.run(() => $('rm-submit').el.click());
  assert.deepEqual(removed, [{ history: true }]);
  await d.run(() => d.store.close());

  await d.run(() => d.store.open({ kind: 'remove', title: 'Remove chat Login?', detail: 'The chat leaves.', submitLabel: 'Remove chat', fields: {} }, async () => ({}), 'cancel'));
  assert.equal($('rm-history').missing, true, 'a chat has no history option');
});

test('a rejected save leaves the field and allows retry', async () => {
  const store = createFormDialogStore();
  store.open(PROJECT, async () => { throw Error('internal operation'); });
  store.setField('name', 'Test');
  await store.submit();
  assert.equal(store.snapshot().open, true);
  assert.equal(store.snapshot().busy, false);
  assert.ok(store.snapshot().error);
  assert.equal(store.snapshot().fields.name, 'Test');
});

test('removal requires the dedicated action, implicit submission never deletes history', island, async () => {
  const d = await dialogs(), removed = [];
  await d.run(() => d.store.open({ kind: 'remove', title: 'Remove project Core?', submitLabel: 'Remove project', fields: { history: false } },
    async (f) => { removed.push(f); return {}; }, 'cancel'));
  const check = $('rm-history').input;
  await d.run(() => check.click());
  await d.run(() => $('rm-submit').el.closest('form').requestSubmit());
  assert.deepEqual(removed, []);
  assert.match($('rm-submit').textContent, /history/i);
  await d.run(() => $('rm-submit').el.click());
  assert.deepEqual(removed, [{ history: true }]);
});
