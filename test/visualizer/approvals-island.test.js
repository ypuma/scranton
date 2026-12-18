// The approval cards as their island draws them (visualizer/src/approvals/) from approval-panel.js's snapshot: a
// card per waiting call with the inverted mark, who asks, the countdown and the arguments as text; a request_access
// card's reason, warnings and grants; answers that reach the panel; the answered card's state; and focus moving to
// the next card. approvals.test.js and user-orders.test.js drive the panel itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { islandsSkip, loadIsland, host, view as $, assertSameNode } from './fixtures/islands.js';

function fakePanel(cards) {
  const listeners = new Set();
  const calls = [], dismissed = [];
  let s = { cards, focus: { to: null, seq: 0 } };
  return {
    calls, dismissed,
    snapshot: () => s,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(patch) { s = { ...s, ...patch }; for (const fn of listeners) fn(); },
    dismiss: key => dismissed.push(key),
    decide: (key, verdict) => calls.push([key, verdict]),
  };
}

const card = (over = {}) => ({
  key: 'k1', badge: 'Approval needed', who: 'Developer · m1', left: '5:00 left', late: false, title: 'Run a shell command', label: 'Command',
  args: '<b>npm test</b>', access: null, actionsLabel: 'Your answer: Run a shell command', done: false, disabled: false, status: { text: '', tone: '' }, ...over,
});
const ACCESS = {
  key: 'k2', who: 'QA Tester · m1', title: 'Read outside the project', label: 'Path', args: '/home/me/.ssh',
  access: { protected: 'credentials', mode: 'read', write: false, asked: 'Asked for as read', reason: 'The tests read a key.', warnings: ['This is a credentials folder.'] },
};

test('cards: the mark, the arguments as text, answers, access grants, the answered state and the focus after it', { skip: islandsSkip }, async () => {
  const { act, mountApprovals } = await loadIsland('approvals/index.jsx');
  const panel = fakePanel([]);
  const run = (fn) => act(async () => { await fn(); await sleep(30); });
  await act(async () => { mountApprovals(host('approvals-island'), { store: panel }); });
  assert.equal($('approvals').missing, true, 'no call waiting: nothing drawn');

  await run(() => panel.set({ cards: [card(), card(ACCESS)] }));
  const items = [...document.querySelectorAll('#approvals-list > li')];
  assert.equal(items.length, 2);
  assert.match(items[0].textContent, /^Approval needed/);
  assert.equal(items[0].querySelector('b'), null, 'model text is never markup');
  assert.match(items[0].textContent, /<b>npm test<\/b>/);
  const verdicts = (li) => [...li.querySelectorAll('button[data-verdict]')].map((b) => b.dataset.verdict);
  assert.deepEqual(verdicts(items[0]), ['approve', 'deny']);
  assert.deepEqual(verdicts(items[1]), ['read', 'deny'], 'a read request offers reading, never writing it did not ask for');
  assert.equal(items[1].dataset.protected, 'credentials');
  assert.match(items[1].textContent, /The tests read a key\./);
  assert.match(items[1].textContent, /This is a credentials folder\./);

  await run(() => items[0].querySelector('[data-verdict="approve"]').click());
  await run(() => items[1].querySelector('[data-verdict="read"]').click());
  assert.deepEqual(panel.calls, [['k1', 'approve'], ['k2', 'read']]);

  await run(() => panel.set({ cards: [card({ done: true, status: { text: 'Approved.', tone: '' } }), card(ACCESS)] }));
  assert.equal(document.querySelector('[data-approval="k1"] button[data-verdict]'), null, 'an answered call offers no second answer');
  assert.match(document.querySelector('[data-approval="k1"]').textContent, /Approved\./);
  await run(() => panel.set({ cards: [card(ACCESS)], focus: { to: 'k2', seq: 1 } }));
  assertSameNode(document.activeElement, document.querySelector('[data-approval="k2"]'), 'the next card takes focus without selecting an answer');

  await run(() => panel.set({ cards: [], notices: [{ key: 'conflict', label: 'Developer · Write a file', text: 'Already denied.' }] }));
  assert.match(document.querySelector('#approvals').textContent, /Already denied/);
  await run(() => document.querySelector('#approvals .approval-notice button').click());
  assert.deepEqual(panel.dismissed, ['conflict']);
  await run(() => panel.set({ notices: [] }));
  assert.equal($('approvals').missing, true);

  const edits = [
    { oldText: 'original', newText: '<em>replacement</em>' },
    { oldText: 'delete', newText: '' },
  ];
  const change = card({ key: 'k3', label: 'File', review: { target: 'example', edits } });
  await run(() => panel.set({ cards: [change] }));
  const summary = document.querySelector('#approvals-list summary');
  assert.match(summary.textContent, /2 replacements/);
  await run(() => summary.click());
  const content = () => [...document.querySelectorAll('.review-pair pre')].map(e => e.textContent);
  assert.deepEqual(content(), ['original', '<em>replacement</em>']);
  assert.ok(!document.querySelector('.review-pair pre em'));
  await run(() => document.querySelector('[aria-label="Replacements"] button:last-child').click());
  assert.deepEqual(content(), ['delete', 'Empty']);
  await run(() => panel.set({ cards: [{ ...change, left: '4:58 left' }] }));
  assert.deepEqual(content(), ['delete', 'Empty']);
  assert.equal(panel.calls.length, 2, 'reading the change does not submit an answer');
});
