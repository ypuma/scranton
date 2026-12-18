// The activity panel as its island draws it (visualizer/src/activity-panel/): the Events and Messages tabs with one
// tab stop and their counts, panels that hide instead of going, the Messages transcript with Show all, the inboxes
// and the composer in the Messages panel, and the composer's news line outside both panels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { parseControl } from '../../visualizer/public/js/control.js';
import { createTabs } from '../../visualizer/public/js/tabs.js';
import { createLog } from '../../visualizer/public/js/log.js';
import { createChatPanel } from '../../visualizer/public/js/chat-panel.js';
import { createDashboard } from '../../visualizer/public/js/dashboard.js';
import { islandsSkip, loadIsland, host, assertSameNode } from './fixtures/islands.js';

const T0 = Date.UTC(2026, 10, 12, 9, 0, 0);

test('tabs, counts, hidden panels, the transcript, the inboxes, the composer and its news line', { skip: islandsSkip }, async (t) => {
  const { act, mountActivityPanel } = await loadIsland('activity-panel/index.jsx');
  const stream = [];
  const state = () => {
    let seq = 0;
    const e = (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(T0 + seq * 1000).toISOString(), runId: 'run-a', type, ...fields });
    return reduceAll([
      e('run_started', { request: 'Todo', workspace: 'C:\\ws', maxFailedCycles: 3 }),
      e('instance_started', { id: 'dwight-m1', instanceId: 'dwight-m1', agent: 'dwight', milestoneId: 'm1' }),
      e('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'working', activity: 'Coding' }),
      e('hive_write', { from: 'michael', to: 'dwight', kind: 'task_assignment', summary: 'Start <i>here</i>', file: 'dwight/inbox.md' }),
      ...stream.map(([type, fields]) => e(type, fields)),
    ]);
  };
  const control = parseControl({
    v: 1, enabled: true, workspace: 'C:\\ws', scenarios: ['happy'], lastExit: null, pendingHuman: null,
    run: { pid: 7, mode: 'run', request: 'Todo', workspace: 'C:\\ws', startedAt: '2026-11-08T12:00:00.000Z', runId: 'run-a' },
  });
  const selected = [];
  const log = createLog();
  const dashboard = createDashboard();
  let tabs = null;
  const chat = createChatPanel({
    getState: state, url: (suffix) => `/api/projects/core/chats/a/${suffix}`, shown: () => tabs.current() === 'chat',
    getControl: () => ({ control, mode: 'live', gates: { on: true, alive: true }, gone: false }),
  });
  t.after(() => act(() => { chat.reset(); }));
  tabs = createTabs({ onSelect: (name) => selected.push(name) });
  const run = (fn) => act(async () => { await fn(); await sleep(20); });
  await act(async () => { mountActivityPanel(host('activity-island'), { stores: { tabs, log, chat, dashboard } }); });
  const $ = (id) => document.getElementById(id);
  const tab = (name) => $(`tab-${name}`);

  // two tabs, one tab stop, Events first; the Messages panel hidden, not removed
  assert.deepEqual([tab('events').getAttribute('aria-selected'), tab('events').tabIndex, tab('chat').getAttribute('aria-selected'), tab('chat').tabIndex], ['true', 0, 'false', -1]);
  assert.deepEqual([$('log-panel').hidden, $('chat-panel').hidden], [false, true]);
  await run(() => {
    log.render({ runId: 'run-a', log: [1, 2, 3].map((seq) => ({ seq, ts: new Date(T0 + seq * 1000).toISOString(), source: 'dwight', type: 'agent_tool', category: 'tools', tone: '', text: `row ${seq}` })) });
    dashboard.render(state());
    stream.push(['chat_message', { id: 'm-1', from: 'dwight-m1', to: 'angela-m1', text: 'short', delivery: 'delivered' }]);
    stream.push(['chat_message', { id: 'm-2', from: 'dwight-m1', to: 'angela-m1', text: 'a\nb\nc\nd\ne', delivery: 'queued' }]);
    chat.render();
  });
  assert.deepEqual([$('tab-count-events').textContent, $('tab-count-chat').textContent], ['3', '2']);
  assert.equal($('chat-aside').textContent, '2 messages · 1 queued');

  // a click chooses Messages; the keys move between the tabs and take the focus along
  await run(() => tab('chat').click());
  assert.deepEqual([$('log-panel').hidden, $('chat-panel').hidden, tab('chat').tabIndex], [true, false, 0]);
  assert.equal($('log-body').children.length, 3, 'the hidden log keeps its rows');
  await run(() => tab('chat').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })));
  assertSameNode(document.activeElement, tab('events'), 'the focus goes with the tab');
  await run(() => tab('events').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })));
  assert.deepEqual(selected, ['chat', 'events', 'chat']);

  // the transcript: each message with its route and state; a long one opens
  const items = [...$('chat-list').children];
  assert.deepEqual(items.map((li) => [li.dataset.delivery, li.querySelector('.msg-route').textContent]), [['delivered', 'Developer · m1 -> QA Tester · m1'], ['queued', 'Developer · m1 -> QA Tester · m1']]);
  const more = items[1].querySelector('.msg-more');
  assert.equal(items[0].querySelector('.msg-more') === null, true, 'a short message needs no button');
  await run(() => more.click());
  assert.deepEqual([items[1].hasAttribute('data-expanded'), more.textContent, more.getAttribute('aria-expanded')], [true, 'Show less', 'true']);

  // the inboxes and the composer are in the Messages panel; the news line is outside both panels
  const panel = $('chat-panel');
  assert.equal(panel.querySelector('#inbox-count')?.textContent, '1');
  assert.equal(panel.querySelectorAll('.mb-summary i').length, 0, 'a summary is text');
  assert.equal(Boolean(panel.querySelector('[data-dictate="chat-text"]')), true, 'the Messages field has its mic host');
  assert.equal(Boolean($('chat-status')) && !$('chat-status').closest('.tabpanel'), true, 'the news line sits outside the tab panels');
});
