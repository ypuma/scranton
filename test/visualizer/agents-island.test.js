// The Agents drawer as the island draws it (visualizer/src/agents/) from agents-store.js: rows, the prompt editor in
// its row with a mic host, a dictated text reaching the store as typing does, Escape leaving a form first, and the
// settings and New agent forms. agents-drawer.test.js and agent-manager.test.js drive the store's logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAgentsStore } from '../../visualizer/public/js/agents-store.js';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

const role = (id, name, title, keywords, extra = {}) => ({
  id, name, title, keywords, tools: ['read', 'grep', 'find', 'ls', 'bash'], gate: id === 'oscar', instruction: id === 'oscar' ? 'Review it.' : '',
  model: { value: null, source: 'none', pinned: false }, thinking: { value: null, source: 'none', pinned: false },
  prompt: { source: 'builtin', text: `# ${name}\n[${keywords[0]}]`, editable: true, builtinText: `# ${name}`, missingKeywords: [] }, ...extra,
});
const DOC = { roles: [role('dwight', 'Dwight', 'Developer', ['TASK_COMPLETE', 'BLOCKED']), role('oscar', 'Oscar', 'Reviewer', ['REVIEW_APPROVED', 'CHANGES_REQUESTED', 'BLOCKED'])] };

async function island(t) {
  const { act, mountAgents } = await loadIsland('agents/index.jsx');
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url) => (url === '/api/models' ? Response.json({ providers: [] }) : Response.json(structuredClone(DOC)));
  const confirms = [];
  const store = createAgentsStore({ getControl: () => ({ gates: { on: true } }), confirm: (c) => confirms.push(c), timers: { setTimeout: () => 0, clearTimeout() {} } });
  await act(async () => { mountAgents(host('agents'), { store }); });
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await run(() => store.render());
  await run(() => store.open());
  return { store, run, confirms, act };
}

test('rows, then the prompt editor in its row; a dictated text reaches the store as typing does', { skip: islandsSkip }, async (t) => {
  const d = await island(t);
  assert.equal(document.querySelector('#agents dialog').open, true);
  const rows = [...document.querySelectorAll('#agents-list [data-row]')];
  assert.deepEqual(rows.map((r) => r.dataset.row), ['dwight', 'oscar']);
  assert.equal(rows[0].querySelector('[data-part="keywords"]').getAttribute('aria-label'), 'Keywords TASK_COMPLETE, BLOCKED');
  assert.deepEqual(rows.map(r => r.querySelector('[data-part="id"]')?.textContent), ['id dwight', 'id oscar'], 'copyable CLI ids have their own line');
  assertSameNode(document.activeElement, rows[0].querySelector('[data-part="edit"]'), 'the first row takes the focus once the list is there');

  await d.run(() => rows[0].querySelector('[data-part="edit"]').click());
  const text = $('prompt-text').input;
  assert.equal(rows[0].querySelector('#prompt-panel') !== null, true, 'the editor opens inside its row');
  assert.equal(text.value, '# Dwight\n[TASK_COMPLETE]');
  assert.equal(text.maxLength, 32768, 'the limit dictation reads');
  assert.equal(document.querySelector('[data-dictate="prompt-text"]')?.hidden, true, 'the mic host is there for dictation.js');
  assertSameNode(document.activeElement, text, 'the text has focus');

  // as dictation.js inserts a transcript: the element's own setter, then an input event
  await d.run(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(text), 'value').set.call(text, '# Dwight\n[TASK_COMPLETE] dictated');
    text.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.equal(d.store.snapshot().editor.text, '# Dwight\n[TASK_COMPLETE] dictated');
  assert.equal($('agents-foot').textContent, 'Unsaved changes');
  assert.equal($('prompt-save').disabled, false);

  // Escape leaves the editor first: it asks about the unsaved draft and the drawer stays
  await d.run(() => text.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal(d.confirms.at(-1).title, "Discard changes to the Developer's prompt?");
  assert.equal(document.querySelector('#agents dialog').open, true);
});

test('settings of a gate and New agent: their fields, the instruction with its mic host, Escape closing the form', { skip: islandsSkip }, async (t) => {
  const d = await island(t);
  await d.run(() => document.querySelector('[data-row="oscar"] [data-part="settings"]').click());
  assert.equal($('settings-title').textContent, "The Code Reviewer's settings");
  assert.equal($('settings-identity').missing, true, 'a built-in agent keeps its name and keywords');
  assert.match($('settings-model').el.textContent, /Automatic/);
  assert.equal($('settings-instruction').value, 'Review it.');
  assert.equal(document.querySelector('[data-dictate="settings-instruction"]')?.hidden, true);
  await d.run(() => $('settings-instruction').input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal($('settings-panel').missing, true, 'nothing changed, so Escape closes the form at once');
  assert.equal(document.querySelector('#agents dialog').open, true, 'and the drawer stays');

  await d.run(() => $('create-open').el.click());
  assert.equal($('create-title').textContent, 'New gate agent');
  assertSameNode(document.activeElement, $('create-id').input, 'the id has focus');
  assert.deepEqual(['read', 'grep', 'find', 'ls', 'bash'].map((tool) => $(`create-tool-${tool}`).checked), [true, true, true, true, true]);
  assert.equal(document.querySelector('[data-dictate="create-instruction"]')?.hidden, true);
  const id = $('create-id').input;
  await d.run(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(id, 'oscar');
    id.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.equal($('create-id-hint').tone, 'error', 'the id is checked as it is typed');
  assert.equal(id.getAttribute('aria-invalid'), 'true');
});
