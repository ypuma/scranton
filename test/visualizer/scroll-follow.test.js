// The event log and the Messages transcript in a tab that is hidden, or in a dashboard that is not shown yet.
// A box that is not rendered measures 0 everywhere, so it read as "at the bottom": a reader lost their place and
// the count of new rows, the first rows of a run left the log at its oldest row, and news about a sent message
// happened in a panel nobody could see or hear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createChatPanel } from '../../visualizer/public/js/chat-panel.js';
import { parseControl } from '../../visualizer/public/js/control.js';
import { steerProbe } from './fixtures/steer-probe.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { islandsSkip, loadIsland, host } from './fixtures/islands.js';
import { ROW_PX, VIEW_PX } from './fixtures/log.js';
import { logHarness as logHarnessOf } from './fixtures/log.js';


// the event log is an island (src/log/), rendered in happy-dom with the scroll box of fixtures/log.js
const logHarness = () => logHarnessOf({ observers: true });

test('the first rows of a run that arrive while the dashboard is hidden end on the newest row once it shows', { skip: islandsSkip }, async () => {
  const h = await logHarness();
  h.show(false);
  h.add(60);
  assert.equal(h.scroller.scrollTop, 0, 'a hidden box cannot scroll');
  h.show(true);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'on the newest row');
  assert.equal(h.jump.hidden, true);
});

test('a reader in the event log keeps the place and the count of new rows across another tab', { skip: islandsSkip }, async () => {
  const h = await logHarness();
  h.add(60);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.readBack(200);
  h.show(false);
  h.add(5);
  assert.equal(h.jump.hidden, false, 'Jump to latest is offered');
  assert.equal(h.jump.textContent, '5 new · Jump to latest');
  h.show(true);
  h.log.reveal();
  assert.equal(h.scroller.scrollTop, 200, 'back where the reader was');
  assert.equal(h.jump.textContent, '5 new · Jump to latest');
  assert.equal(h.jump.hidden, false);
});

test('a follower of the event log is on the newest row after another tab', { skip: islandsSkip }, async () => {
  const h = await logHarness();
  h.add(60);
  h.show(false);
  h.add(5);
  h.show(true);
  h.log.reveal();
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(h.jump.hidden, true);
});

test('a follower of the event log stays on the newest row when the box changes height; a reader keeps the place', { skip: islandsSkip }, async () => {
  const h = await logHarness();
  h.add(60);
  h.resize(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'on the newest row after the box shrank');
  h.add(2);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'rows that arrive after the shrink are shown');
  h.resize(VIEW_PX);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());

  h.readBack(200);
  h.resize(30);
  h.add(2);
  assert.equal(h.scroller.scrollTop, 200, 'the reader is where they were');
  assert.equal(h.jump.textContent, '2 new · Jump to latest');
});

// the Messages panel with one running instance dwight-m1; later: [type, fields] that the stream adds. The transcript is
// an island (src/activity-panel/), rendered in happy-dom; its scroll box is 2 rows of ROW_PX per message
async function chatHarness(t) {
  const lib = await loadIsland('activity-panel/index.jsx');
  const runId = 'run-a';
  const stream = [];
  const state = () => {
    let seq = 0;
    const e = (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(Date.UTC(2026, 10, 8, 12, 0, seq)).toISOString(), runId, type, ...fields });
    return reduceAll([
      e('run_started', { request: 'Todo', workspace: 'C:\\ws', maxFailedCycles: 3 }),
      e('instance_started', { id: 'dwight-m1', instanceId: 'dwight-m1', agent: 'dwight', milestoneId: 'm1' }),
      e('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'working', activity: 'Coding' }),
      ...stream.map(([type, fields]) => e(type, fields)),
    ]);
  };
  const control = parseControl({
    v: 1, enabled: true, workspace: 'C:\\ws', scenarios: ['happy'], lastExit: null, pendingHuman: null,
    run: { pid: 7, mode: 'run', request: 'Todo', workspace: 'C:\\ws', startedAt: '2026-11-08T12:00:00.000Z', runId },
  });
  let next = 0;
  globalThis.fetch = async () => ({ ok: true, status: 202, json: async () => ({ id: `msg-${++next}`, delivery: 'queued' }) });
  // the Messages tab: on screen or not (the tabs are part of the same island; here only whether it shows)
  let shown = true;
  const watching = [];
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; watching.push(this); }
    observe() { this.cb([]); }
    disconnect() {}
  };
  const store = createChatPanel({
    getState: state,
    getControl: () => ({ control, mode: 'live', gates: { on: true, alive: true }, gone: false }),
    url: (suffix) => `/api/projects/core/chats/a/${suffix}`,
    shown: () => shown,
  });
  // the stale timer of a queued message would keep the process alive
  t.after(() => lib.act(() => { store.reset(); }));
  const el = host('messages-island');
  lib.act(() => { lib.mountMessages(el, { store }); });
  const scroller = el.querySelector('#chat-scroll');
  let top = 0;
  let height = VIEW_PX;
  const rows = () => el.querySelectorAll('#chat-list > li').length * 2;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => height, configurable: true },
    scrollHeight: { get: () => (height ? rows() * ROW_PX : 0), configurable: true },
    scrollTop: { get: () => top, set: (v) => { top = Math.max(0, Math.min(v, scroller.scrollHeight - scroller.clientHeight)); }, configurable: true },
  });
  scroller.bottom = () => scroller.scrollHeight - scroller.clientHeight;
  scroller.fire = (type) => lib.act(() => { scroller.dispatchEvent(new Event(type)); });
  const observed = () => lib.act(() => { for (const o of watching) o.cb([]); });
  const panel = { ...store, render: () => lib.act(() => { store.render(); }) };
  panel.render();
  const say = (n) => {
    for (let i = 0; i < n; i++) stream.push(['chat_message', { id: `m-${stream.length}`, from: 'dwight-m1', to: 'angela-m1', text: 'note', delivery: 'delivered' }]);
    panel.render();
  };
  // what the tabs do: the panel is hidden or shown, and a shown Messages tab is revealed
  const tab = (on) => {
    shown = on;
    height = on ? VIEW_PX : 0;
    if (!on) top = 0;
    observed();
    if (on) lib.act(() => { store.reveal(); });
  };
  // the box changes height while shown; a browser clamps the offset and says so with a scroll event first
  const resize = (px, notify = true) => {
    height = px;
    const before = top;
    scroller.scrollTop = before;
    if (top !== before) scroller.fire('scroll');
    if (notify) observed();
  };
  // the Messages composer is an island: its ids are answered from the composer's store
  const probe = steerProbe([store.composer], (id) => document.getElementById(id));
  return { $: probe, act: lib.act, panel, stream, scroller, say, tab, resize };
}

// Focusing the composer makes it taller, so the transcript above it shrinks by more than the follow slack.
test('a follower of the Messages transcript stays on the newest message while typing; a reader keeps the place', { skip: islandsSkip }, async (t) => {
  const h = await chatHarness(t);
  h.say(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.$('chat-text').focus();
  h.resize(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'on the newest message after the box shrank');
  h.say(1);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'a reply that arrives while typing is shown');
  h.resize(VIEW_PX);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'and after the composer is left');
  h.resize(30, false);
  h.say(1);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'a reply rendered before the observer runs is shown');
  h.resize(VIEW_PX);

  h.scroller.scrollTop = 120;
  h.scroller.fire('scroll');
  h.resize(30);
  h.say(2);
  assert.equal(h.scroller.scrollTop, 120, 'the reader is where they were');
  h.resize(VIEW_PX);
  assert.equal(h.scroller.scrollTop, 120);
});

test('a reader in the Messages transcript keeps the place across another tab; a follower gets the newest', { skip: islandsSkip }, { skip: islandsSkip }, async (t) => {
  const h = await chatHarness(t);
  h.say(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.scroller.scrollTop = 120;
  h.scroller.fire('scroll');
  h.tab(false);
  h.say(4);
  h.tab(true);
  assert.equal(h.scroller.scrollTop, 120, 'back where the reader was');

  h.scroller.scrollTop = h.scroller.bottom();
  h.scroller.fire('scroll');
  h.tab(false);
  h.say(4);
  h.tab(true);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'the follower is on the newest message');
});

test('news about a sent message that comes in on another tab is marked unseen until Messages is opened', { skip: islandsSkip }, async (t) => {
  const h = await chatHarness(t);
  h.$('chat-to').value = 'dwight-m1';
  h.$('chat-text').value = 'Use todos.json';
  await h.act(async () => h.$('chat-form').fire('submit'));
  assert.match(h.$('chat-status').textContent, /^Queued for the Developer \(m1\)\./);
  assert.equal(h.$('chat-status').dataset.unseen, 'false', 'said while the tab is open');
  h.tab(false);
  h.stream.push(['chat_message', { id: 'msg-1', from: 'human', to: 'dwight-m1', text: 'Use todos.json', delivery: 'queued' }]);
  h.stream.push(['chat_delivery', { id: 'msg-1', delivery: 'delivered' }]);
  h.panel.render();
  assert.equal(h.$('chat-status').textContent, 'Message to the Developer (m1) delivered');
  assert.equal(h.$('chat-status').dataset.unseen, 'true', 'shown on the tab that is open');
  h.tab(true);
  assert.equal(h.$('chat-status').dataset.unseen, 'false');
});

test('the message news line is a live region outside the tab panels', () => {
  // the activity panel is an island: the news line comes after the Messages panel, not inside it
  const view = readFileSync(new URL('../../visualizer/src/activity-panel/activity-panel.jsx', import.meta.url), 'utf8');
  const panel = view.slice(view.indexOf('<div className="tabpanel chat-panel"'), view.indexOf('<SteerStatus'));
  assert.ok(panel.includes('<SteerComposer store={stores.chat.composer}'), 'the Messages panel is found, with its composer');
  assert.ok(panel.trimEnd().endsWith('</div>'), 'not inside the Messages panel, which is hidden on the other tabs');
  assert.match(view, /<SteerStatus store=\{stores\.chat\.composer\} \/>\s*<\/>/, 'still part of the activity panel');
  // on another tab it takes no room until it has news, and then it stands apart from the panel above it
  const styles = readFileSync(new URL('../../visualizer/public/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /#chat-panel\[hidden\] ~ \.activity-status:is\(:empty, :not\(\[data-unseen="true"\]\)\) \{\s*position: absolute;/);
  assert.match(styles, /#chat-panel\[hidden\] ~ \.activity-status \{ padding-top: var\(--s2\); border-top: 1px solid var\(--line\); \}/);
  // the island draws the line there, always: a live region that is not rendered announces nothing
  assert.match(readFileSync(new URL('../../visualizer/src/chat/steer-composer.jsx', import.meta.url), 'utf8'), /export function SteerStatus\(\{ store \}\) \{\s*const s = useStore\(store\);\s*return \(/);
  const css = readFileSync(new URL('../../visualizer/public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.activity-status:empty \{ display: block;/, 'an empty live region stays rendered');
});
