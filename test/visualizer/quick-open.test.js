import assert from 'node:assert/strict';
import test from 'node:test';
import { quickEntries, quickMatches, quickShortcut, quickStep } from '../../visualizer/public/js/quick-open.js';

test('Command K on macOS leaves the native Control K editing shortcut alone', () => {
  for (const [platform, mac] of [['MacIntel', true], ['Win32', false], ['Linux', false]]) {
    const key = { key: 'K', metaKey: false, ctrlKey: true };
    assert.equal(quickShortcut(key, { platform }), !mac);
    assert.equal(quickShortcut({ ...key, metaKey: true, ctrlKey: false }, { platform }), true);
    for (const flag of ['altKey', 'defaultPrevented', 'shiftKey', 'repeat', 'isComposing', 'ctrlKey']) {
      assert.equal(quickShortcut({ ...key, metaKey: true, ctrlKey: false, [flag]: true }, { platform }), false);
    }
  }
});

test('quick open has stable scoped identities, preserves permissions, and ranks exact names before partial hits', () => {
  const item = { id: 'a', title: 'Rework Türen' };
  const page = {
    projects: [{ id: 'north', name: 'Süd', chats: [item] }, { id: 'south', name: 'Nord', chats: [item] }],
    tasks: { chats: [{ ...item, title: 'Türen' }] }, canCreate: false, dreams: true, dreamsBlock: 'Unavailable',
  };
  const views = { settings: { shown: true }, accounts: { shown: false }, agents: { shown: true, disabled: true } };
  const entries = quickEntries(page, views);
  assert.equal(new Set(entries.map(e => e.key)).size, entries.length);
  assert.deepEqual(entries.map(e => e.title), [item.title, item.title, 'Türen', 'Settings']);
  assert.deepEqual(quickMatches(entries, 'turen sud').map(e => e.project), ['north']);
  assert.equal(quickMatches(entries, 'Türen')[0].title, 'Türen');
  assert.equal(quickMatches(entries, 'nord tuREN')[0].project, 'south');
  const reordered = quickEntries({ ...page, projects: [...page.projects].reverse() }, views);
  assert.equal(entries[0].key, reordered[1].key);
  assert.equal(quickStep(0, -1, 'ArrowUp'), -1);
  assert.equal(quickStep(3, -1, 'ArrowDown'), 0);
  assert.equal(quickStep(3, 0, 'ArrowUp'), 2);
  assert.equal(quickStep(3, 2, 'ArrowDown'), 0);
});
