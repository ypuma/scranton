// The Chat view (.enma/chat-view-contract.md sections 7 and 13.7): the transcript drawn from an adapter's entries,
// the Chat | Dashboard switch, earlier runs loaded on demand, the dock under the transcript and the one steering
// composer both views mount. Driven with fake DOMs: a tree where nodes move, the plain one where they do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDashboard } from '../../visualizer/public/js/dashboard.js';
import { createChatView } from '../../visualizer/public/js/chat-view.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { createViewMode, createDock, parseViewMode, VIEW_KEY } from '../../visualizer/public/js/view-mode.js';
import { createThread } from '../../visualizer/public/js/thread.js';
import { chatHeadProbe } from './fixtures/chat-head-probe.js';
import { createChatPanel } from '../../visualizer/public/js/chat-panel.js';
import { steerProbe } from './fixtures/steer-probe.js';
import { followupProbe } from './fixtures/followup-probe.js';
import { createScope, parseProjects, composerGate, detailError } from '../../visualizer/public/js/scope.js';
import { parseControl } from '../../visualizer/public/js/control.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { installDom } from './fixtures/fake-dom.js';
import { installTree, TreeEl, all } from './fixtures/tree-dom.js';
import { Scroller, installObservers, VIEW_PX } from './fixtures/fake-scroll.js';
import { fakeStorage } from './fixtures/run-drawer.js';
import { dashboardProbe } from './fixtures/dashboard-probe.js';
import { messagesProbe } from './fixtures/messages-probe.js';

const PUBLIC = new URL('../../visualizer/public/', import.meta.url);
const read = (file) => readFileSync(new URL(file, PUBLIC), 'utf8');
const RUN = 'run-b';
const START = ['run_started', { request: 'How does the CLI parse flags?', workspace: 'C:\\ws', maxFailedCycles: 3 }];
const msg = (agent, text, fields = {}) => ['agent_message', { agent, instanceId: agent, milestoneId: null, cycle: null, text, final: false, ...fields }];
const LONG = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of a long message.`).join('\n');
const tick = () => new Promise((r) => setTimeout(r, 5));

// The transcript of one chat. add([type, fields], ...) appends events to the run on screen and renders.
// ------------------------------------------------------------ the switch

function switchHarness(stored) {
  installDom();
  const page = globalThis.document;
  const storage = fakeStorage(stored === undefined ? {} : { [VIEW_KEY]: stored });
  globalThis.localStorage = storage;
  const changes = [];
  const mode = createViewMode({ onChange: (m) => changes.push(m) });
  const $ = chatHeadProbe(mode.head, (id) => page.getElementById(id));
  const shown = () => ({
    view: page.body.dataset.view, chatView: !$('chat-view').hidden, dash: !$('dash').hidden, toggle: !$('view-mode-toggle').hidden,
    pressed: [$('view-mode-chat').getAttribute('aria-pressed'), $('view-mode-dash').getAttribute('aria-pressed')],
  });
  return { $, storage, mode, changes, shown };
}

test('Chat is the default view; the choice is remembered under scranton.view_mode', () => {
  assert.equal(VIEW_KEY, 'scranton.view_mode');
  assert.deepEqual(['chat', 'dashboard', null, undefined, '', 'Dashboard', 'pipeline'].map(parseViewMode), ['chat', 'dashboard', 'chat', 'chat', 'chat', 'chat', 'chat']);

  const h = switchHarness();
  assert.equal(h.mode.get(), 'chat');
  assert.deepEqual(h.shown(), { view: 'chat', chatView: true, dash: false, toggle: true, pressed: ['true', 'false'] });
  assert.equal(h.storage.map.has(VIEW_KEY), false, 'the default is not written until the human picks');

  h.$('view-mode-dash').fire('click');
  assert.deepEqual(h.shown(), { view: 'dashboard', chatView: false, dash: true, toggle: true, pressed: ['false', 'true'] });
  assert.equal(h.storage.getItem(VIEW_KEY), 'dashboard');
  assert.deepEqual(h.changes, ['dashboard']);
  h.$('view-mode-dash').fire('click');
  assert.deepEqual(h.changes, ['dashboard'], 'pressing the view that is on changes nothing');
  h.$('view-mode-chat').fire('click');
  assert.equal(h.storage.getItem(VIEW_KEY), 'chat');
  assert.deepEqual(h.shown(), { view: 'chat', chatView: true, dash: false, toggle: true, pressed: ['true', 'false'] });

  assert.deepEqual(switchHarness('dashboard').shown(), { view: 'dashboard', chatView: false, dash: true, toggle: true, pressed: ['false', 'true'] }, 'a stored choice is where the page starts');
  assert.equal(switchHarness('nonsense').mode.get(), 'chat');

  // storage that throws: the choice lasts for this page
  const blocked = switchHarness();
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  blocked.$('view-mode-dash').fire('click');
  assert.equal(blocked.mode.get(), 'dashboard');
});

test('a chat without a Chat view (a pipeline chat) keeps its own layout: no switch, no transcript, the choice untouched', () => {
  const h = switchHarness();
  h.mode.offer(false);
  assert.equal(h.mode.get(), 'dashboard');
  assert.deepEqual(h.shown(), { view: 'dashboard', chatView: false, dash: true, toggle: false, pressed: ['true', 'false'] });
  assert.equal(h.storage.map.has(VIEW_KEY), false);
  h.mode.offer(true);
  assert.deepEqual(h.shown(), { view: 'chat', chatView: true, dash: false, toggle: true, pressed: ['true', 'false'] }, 'back on a team chat, the human\'s choice again');
  assert.deepEqual(h.changes, [], 'the engine changing is not the human choosing');
});

test('the switch is the view bar\'s two buttons; the Chat view sits before the answer panel and the composers', () => {
  const html = read('index.html');
  // the chat header island draws no switch of its own: the view bar presses the chat header's viewMode part
  const head = readFileSync(new URL('../../visualizer/src/thread/chat-head.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(head, /id="view-mode/);
  const bar = readFileSync(new URL('../../visualizer/src/viewbar/viewbar.jsx', import.meta.url), 'utf8');
  assert.ok(bar.indexOf('<Toggle part="chat"') < bar.indexOf('<Toggle part="dash"'), 'Chat, then the second view');
  assert.match(read('js/viewbar.js'), /viewbar\.on\('chat', \(\) => head\.press\('viewMode', 'chat'\)\);/);
  // the page order is the reading and tab order: transcript, then what is docked under it
  const order = ['id="chat-head-island"', 'id="runline-island"', 'id="alert-island"', 'id="chat-view"', 'id="hitl-island"', 'id="exit-island"', 'id="recovery-island"', 'id="followup-island"', 'id="steer-island"', 'id="empty"', 'id="dash"'];
  const at = order.map((id) => html.indexOf(id));
  assert.ok(at.every((i) => i > 0), 'every part is in the page');
  assert.deepEqual([...at].sort((a, b) => a - b), at, order.join(' < '));
  assert.match(html, /<section class="chatview" id="chat-view" hidden /, 'hidden until the script shows it');
  // the composers are islands: the Follow up one (thread.js) and the steering one (a chat-steer.js mount)
  const followup = readFileSync(new URL('../../visualizer/src/thread/followup.jsx', import.meta.url), 'utf8');
  const steer = readFileSync(new URL('../../visualizer/src/chat/steer-composer.jsx', import.meta.url), 'utf8');
  assert.match(read('js/thread.js'), /const PLACEHOLDER = 'Ask a question or describe a task\.\.\.';/);
  assert.match(followup, /placeholder=\{s\.placeholder\}/);
  assert.match(steer, /<TextArea id=\{ids\.text\} label="Message" isLabelHidden [^\n]*htmlMaxLength=\{16000\}/);
  assert.match(steer, /<Selector id=\{ids\.to\} label="To"/);
  assert.match(steer, /<StatusLine text=\{s\.status\.text\} tone=\{s\.status\.tone\} \/>/, 'a polite live region');
  assert.match(steer, /<Button id=\{ids\.send\} type="submit" size="sm" variant="primary"/);
  assert.match(steer, /if \(!s\.shown\) return null;/, 'hidden until the session says it may send');
});

test('Dashboard mode keeps today\'s page: every Chat rule waits for Chat mode or styles only the new parts', () => {
  const css = read('styles.css');
  const section = css.match(/\/\* -+ chat view \*\/[\s\S]*?(?=\/\* -+ narrow \*\/)/)?.[0] ?? '';
  assert.ok(section.length > 2000, 'the Chat view section is found');
  const rules = section.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '').split('}').map((r) => r.split('{')[0].trim()).filter(Boolean);
  assert.ok(rules.length > 40, `${rules.length} rules`);
  const fresh = /^(\.chatview|\.chat-|\.md\b|\.steer|\.view-mode)/;
  for (const selector of rules.flatMap((r) => r.split(/,\s*\n/))) {
    const s = selector.trim();
    const own = fresh.test(s) || /^body\[data-(run|scope)="none"\] #chat-view$/.test(s);
    assert.ok(own || s.startsWith('body[data-view="chat"]'), `"${s}" would restyle the dashboard`);
  }
  assert.match(css, /body\[data-view="chat"\] \.main \{ position: relative; height: auto; min-height: 0; overflow-y: auto;/, 'the transcript, not the page, takes the rest of the window');
  assert.match(css, /\.md pre \{[^}]*overflow-x: auto;/, 'a code block scrolls inside itself');
  assert.match(css, /--read: 45rem;/, 'the composer and transcript share a readable measure');
  // The narrow HUD reflow is deliberately Dashboard-only; the transcript keeps its own docked layout.
  const rest = css.replace(section, '').replace(/body\[data-view="dashboard"\][^{]+\{[^}]*\}/g, '');
  assert.doesNotMatch(rest, /chat-view|chatview|data-view/);
});

// ------------------------------------------------------------ the chat header and the run composer

const PROJECTS = (status = 'done') => parseProjects({ mode: 'registry', projects: [{ id: 'core', name: 'Core', workspace: 'C:\\code\\core', chats: [{ id: 'a', title: 'First', status, runs: 2 }] }] });
const RUN_LIST = { runs: [
  { runId: 'r1', goal: 'First', status: 'success', startedAt: '2026-11-10T10:00:00Z', endedAt: '2026-11-10T10:01:00Z', current: false, summary: 'Answered by Michael', reply: { kind: 'answer', text: 'An answer.' } },
  { runId: 'r2', goal: 'Second', status: 'running', startedAt: '2026-11-11T09:00:00Z', current: true },
] };

// routes: url -> { status, body } (missing: the network fails)
function threadHarness({ view = 'dashboard', alive = false, status = 'done', activate = true, hasRun = true, routes = {} } = {}) {
  installDom();
  const page = globalThis.document;
  const fetched = [];
  const base = '/api/projects/core/chats/a';
  const table = { [`${base}/runs`]: { status: 200, body: RUN_LIST }, ...routes };
  globalThis.fetch = async (url) => {
    fetched.push(url);
    const r = table[url];
    if (!r) throw new Error('network');
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  const state = { view, alive, status, changed: 0 };
  const scope = createScope({ project: 'core', chat: 'a' });
  const thread = createThread({
    scope,
    nav: { doc: () => PROJECTS(state.status), refresh() {}, newChat() {}, newProject() {}, rename() {} },
    control: { snapshot: () => ({ control: { enabled: true }, mode: 'live', gates: { alive: state.alive, recovery: false } }), openRun() {}, startFollowUp: async () => ({ ok: true }) },
    onReplay() {},
    view: () => state.view,
    hasRun: () => hasRun,
    onRuns: () => { state.changed += 1; },
    keepEvent: (e) => e.type !== 'agent_status',
  });
  const $ = chatHeadProbe(thread.head, followupProbe(thread.composer, (id) => page.getElementById(id)));
  if (activate) thread.activate();
  const shown = () => Object.fromEntries(['thread', 'thread-project', 'thread-sep', 'thread-title', 'thread-rename', 'thread-runs', 'replay-banner', 'followup']
    .map((id) => [id, !$(id).hidden]));
  return { $, thread, scope, state, fetched, base, shown };
}

test('Dashboard mode shows and hides what it did before the switch existed; Chat mode drops the run picker', async () => {
  const idle = threadHarness({ view: 'dashboard' });
  const DASH = { thread: true, 'thread-project': true, 'thread-sep': true, 'thread-title': true, 'thread-rename': true, 'thread-runs': true, 'replay-banner': false, followup: true };
  assert.deepEqual(idle.shown(), DASH);
  assert.equal(idle.$('followup').dataset.off, 'false');
  assert.equal(idle.$('followup-send').textContent, 'Follow up');
  assert.equal(idle.$('followup-text').placeholder, 'Ask a question or describe a task...');

  // a live run: the composer stays as one quiet line that points at the Messages tab, exactly as before
  const live = threadHarness({ view: 'dashboard', alive: true, status: 'running' });
  assert.deepEqual(live.shown(), DASH);
  assert.equal(live.$('followup').dataset.off, 'true');
  assert.equal(live.$('followup-hint').textContent, 'A run is in progress. Message its agents under Messages; follow up once it has finished.');
  assert.deepEqual(composerGate({ scoped: true, enabled: true, mode: 'live', replaying: false, chatStatus: 'running', alive: true, runs: 2 }),
    { hidden: false, disabled: true, label: 'Follow up', reason: 'A run is in progress. Message its agents under Messages; follow up once it has finished.' }, 'without a view the gate is the old one');

  const chat = threadHarness({ view: 'chat' });
  assert.deepEqual(chat.shown(), { ...DASH, 'thread-runs': false }, 'the conversation holds every run, so there is none to pick');
  assert.equal(chat.$('followup').dataset.off, 'false');
  assert.equal(chat.$('followup-text').placeholder, 'Ask a question or describe a task...');

  // a live run in Chat mode: the steering composer takes this place
  const steering = threadHarness({ view: 'chat', alive: true, status: 'running' });
  assert.deepEqual(steering.shown(), { ...DASH, 'thread-runs': false, followup: false });
  // the sidebar already says running, the control poll not yet: the composer waits, without naming a tab that is not there
  const waiting = threadHarness({ view: 'chat', alive: false, status: 'running' });
  assert.equal(waiting.shown().followup, true);
  assert.equal(waiting.$('followup').dataset.off, 'true');
  assert.equal(waiting.$('followup-hint').textContent, 'A run is in progress. Follow up once it has finished.');

  // switching is a render away
  chat.state.view = 'dashboard';
  chat.thread.render();
  assert.deepEqual(chat.shown(), DASH);
});

test('a page without projects (the demo recording, an older server) gets the switch alone, once a run is there', () => {
  const none = threadHarness({ activate: false, hasRun: false });
  none.thread.render();
  assert.equal(none.shown().thread, false, 'no run: no head, as before');
  const bare = threadHarness({ activate: false, hasRun: true });
  bare.thread.render();
  assert.deepEqual(bare.shown(), { thread: true, 'thread-project': false, 'thread-sep': false, 'thread-title': false, 'thread-rename': false, 'thread-runs': false, 'replay-banner': false, followup: false },
    'only the head row with the switch; no banner and no composer without a chat');
  assert.deepEqual(bare.fetched, [], 'and no run list is asked for');
});

test('the run list carries each reply; an earlier run\'s events are fetched once, kept per chat and bounded to what is read', async () => {
  const events = [
    { runId: 'r1', seq: 1, type: 'run_started', request: 'First' }, { runId: 'r1', seq: 2, type: 'agent_status', agent: 'michael', status: 'thinking' },
    { runId: 'r1', seq: 3, type: 'agent_message', agent: 'michael', text: 'Hi', final: true }, { runId: 'other', seq: 1, type: 'run_started' }, null,
  ];
  const h = threadHarness({ view: 'chat', routes: {
    '/api/projects/core/chats/a/runs/r1/events': { status: 200, body: { events } },
    '/api/projects/core/chats/a/runs/big/events': { status: 413, body: { error: 'too large' } },
    '/api/projects/core/chats/a/runs/empty/events': { status: 200, body: { events: [] } },
  } });
  h.thread.setScope();
  await tick();
  assert.deepEqual(h.thread.runs().map((r) => [r.runId, r.reply, r.summary]), [['r1', { kind: 'answer', text: 'An answer.' }, 'Answered by Michael'], ['r2', null, '']]);
  assert.equal(h.state.changed, 1, 'the page is told when the list arrives');
  const v0 = h.thread.version();

  assert.deepEqual(await h.thread.loadRun('r1'), { ok: true });
  assert.deepEqual(h.thread.details().map((e) => [e.runId, e.type]), [['r1', 'run_started'], ['r1', 'agent_message']], 'this run only, without the events nobody reads');
  assert.ok(h.thread.version() > v0);
  assert.equal(h.state.changed, 2);
  assert.deepEqual(await h.thread.loadRun('r1'), { ok: true });
  assert.equal(h.fetched.filter((u) => u.endsWith('/runs/r1/events')).length, 1, 'asked once');

  assert.deepEqual(await h.thread.loadRun('big'), { error: 'The event log of this run is larger than 20 MiB, so its agent messages cannot be shown here.' });
  assert.deepEqual(await h.thread.loadRun('missing'), { error: 'The server did not answer. Is it still running?' });
  assert.deepEqual(await h.thread.loadRun('empty'), { error: 'The server sent no events for this run.' });
  assert.deepEqual(await h.thread.loadRun('../x'), { error: 'This run is not in the chat history any more.' }, 'an id that is no run id is never fetched');
  assert.equal(h.fetched.some((u) => u.includes('..')), false);
  assert.equal(h.thread.details().length, 2, 'a failed load keeps nothing');

  // another chat: its runs and opened events are not this chat's
  h.scope.set({ project: 'core', chat: 'b' });
  h.thread.setScope();
  assert.deepEqual([h.thread.runs(), h.thread.details()], [[], []]);
});

// ------------------------------------------------------------ the dock

test('when the run composer and the steering composer swap, the focus goes with them, never to the page', () => {
  const $ = installTree();
  // both composers are islands: the dock finds their forms and fields by id
  const form = (id, fieldId) => {
    const f = $(id);
    const field = $(fieldId);
    f.append(field);
    return { form: f, field, ids: { form: id, field: fieldId } };
  };
  const run = form('followup', 'followup-text');
  const steer = form('chat-view-form', 'chat-view-input');
  const fallback = $('chat-view-scroll');
  const dock = createDock([run.ids, steer.ids], fallback);
  const swap = (hide, show) => {
    hide.form.hidden = true;
    show.form.hidden = false;
  };
  steer.form.hidden = true;

  // Ctrl+Enter in the run composer starts a run: the composer gives way to the steering one
  run.field.focus();
  let settle = dock.hold();
  swap(run, steer);
  settle();
  assert.equal(document.activeElement, steer.field);
  // the run ends while the human is typing to an agent
  settle = dock.hold();
  swap(steer, run);
  settle();
  assert.equal(document.activeElement, run.field);

  // nothing swapped: the focus is left where it is
  settle = dock.hold();
  settle();
  assert.equal(document.activeElement, run.field);
  // the focus is somewhere else: a swap does not pull it into the dock
  const elsewhere = new TreeEl('button');
  elsewhere.focus();
  settle = dock.hold();
  swap(run, steer);
  settle();
  assert.equal(document.activeElement, elsewhere);
  // no composer left (the page became read only), or the next one cannot take it: the transcript does
  steer.field.focus();
  settle = dock.hold();
  steer.form.hidden = true;
  settle();
  assert.equal(document.activeElement, fallback);
  run.form.hidden = false;
  run.field.focus();
  steer.form.hidden = false;
  steer.field.disabled = true;
  settle = dock.hold();
  run.form.hidden = true;
  settle();
  assert.equal(document.activeElement, fallback);
});

// ------------------------------------------------------------ one steering composer, two mounts

const MOUNTS = {
  messages: { form: 'chat-form', to: 'chat-to', text: 'chat-text', count: 'chat-count', send: 'chat-send', block: 'chat-block', status: 'chat-status' },
  chat: { form: 'chat-view-form', to: 'chat-view-to', text: 'chat-view-input', count: 'chat-view-count', send: 'chat-view-send', block: 'chat-view-block', status: 'chat-view-status' },
};
const other = (name) => (name === 'chat' ? 'messages' : 'chat');

// One page with a running instance dwight-m1 and both composers: the Messages tab's and the Chat view's.
function steerHarness(t) {
  const page$ = installDom();
  globalThis.CSS = { escape: (s) => s };
  const runId = 'run-a';
  const stream = [];
  const page = { alive: true, view: 'chat', changes: 0, sent: 0 };
  const state = () => {
    let seq = 0;
    const e = (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(Date.UTC(2026, 10, 11, 12, 0, seq)).toISOString(), runId, type, ...fields });
    return reduceAll([
      e('run_started', { request: 'Todo', workspace: 'C:\\ws', maxFailedCycles: 3 }),
      e('instance_started', { id: 'dwight-m1', instanceId: 'dwight-m1', agent: 'dwight', milestoneId: 'm1' }),
      e('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'working', activity: 'Coding' }),
      ...stream.map(([type, fields]) => e(type, fields)),
    ]);
  };
  const control = parseControl({
    v: 1, enabled: true, workspace: 'C:\\ws', scenarios: ['happy'], lastExit: null, pendingHuman: null,
    run: { pid: 7, mode: 'run', request: 'Todo', workspace: 'C:\\ws', startedAt: '2026-11-11T12:00:00.000Z', runId },
  });
  const posts = [];
  let answer;
  let next = 0;
  globalThis.fetch = async (url, opts = {}) => {
    posts.push({ url, body: JSON.parse(opts.body) });
    const data = await new Promise((resolve) => { answer = resolve; });
    return data.status ? { ok: false, status: data.status, json: async () => data } : { ok: true, status: 202, json: async () => data };
  };
  const panel = createChatPanel({
    getState: state,
    getControl: () => ({ control: page.alive ? control : { ...control, run: null }, mode: 'live', gates: { on: true, alive: page.alive }, gone: false }),
    url: (suffix) => `/api/projects/core/chats/a/${suffix}`,
    onChange: () => { page.changes += 1; },
  });
  // exactly what main.js does for the Chat view
  const steering = panel.steering.mount({ ids: MOUNTS.chat, shown: ({ enabled, alive }) => enabled && alive && page.view === 'chat', onSent: () => { page.sent += 1; } });
  const $ = messagesProbe(panel, steerProbe([panel.composer, steering], page$));
  // the stale timer of a queued message would keep the process alive
  t.after(() => panel.reset());
  panel.render();
  const el = (name, part) => $(MOUNTS[name][part]);
  const look = (name) => ({
    status: [el(name, 'status').textContent, el(name, 'status').dataset.tone],
    draft: el(name, 'text').value, count: el(name, 'count').textContent,
    send: [el(name, 'send').disabled, el(name, 'send').textContent], to: el(name, 'to').disabled,
    invalid: [el(name, 'to').getAttribute('aria-invalid'), el(name, 'text').getAttribute('aria-invalid')],
    off: el(name, 'form').dataset.off, block: el(name, 'block').textContent, options: el(name, 'to').childNodes.map((o) => [o.value, o.textContent]),
  });
  return { $, panel, page, posts, stream, el, look, answer: (data) => answer(data ?? { id: `msg-${++next}`, delivery: 'queued' }) };
}

// The same steps on one composer; what it and the page showed after each of them.
async function script(t, name) {
  const h = steerHarness(t);
  const trace = [];
  const note = (step) => trace.push([step, h.look(name)]);
  note('start');
  // nothing typed
  await h.el(name, 'form').fire('submit');
  note('empty');
  h.el(name, 'to').value = 'dwight-m1';
  await h.el(name, 'to').fire('change');
  h.el(name, 'text').value = 'x'.repeat(16001);
  await h.el(name, 'text').fire('input');
  await h.el(name, 'form').fire('submit');
  note('too long');
  h.el(name, 'text').value = '  Use todos.json  ';
  await h.el(name, 'text').fire('input');
  note('typed');
  const sent = h.el(name, 'form').fire('submit');
  await tick();
  note('sending');
  const posted = structuredClone(h.posts);
  const second = h.look(other(name));
  h.answer();
  await sent;
  note('queued');
  h.stream.push(['chat_message', { id: 'msg-1', from: 'human', to: 'dwight-m1', text: 'Use todos.json', delivery: 'queued' }]);
  h.stream.push(['chat_delivery', { id: 'msg-1', delivery: 'delivered' }]);
  h.panel.render();
  note('delivered');
  // a refused send keeps the draft
  h.el(name, 'text').value = 'Again';
  const refused = h.el(name, 'form').fire('submit');
  await tick();
  h.answer({ status: 409, error: 'dwight-m1 is not running any more' });
  await refused;
  note('refused');
  // the run ends
  h.page.alive = false;
  h.panel.render();
  note('over');
  return { h, trace, posted, second };
}

test('the Messages composer and the Chat composer are one implementation: the same steps give the same result', async (t) => {
  const messages = await script(t, 'messages');
  const chat = await script(t, 'chat');
  assert.deepEqual(chat.trace, messages.trace, 'every state after every step');
  assert.deepEqual(chat.posted, messages.posted);
  assert.deepEqual(messages.posted, [{ url: '/api/projects/core/chats/a/chat', body: { runId: 'run-a', to: 'dwight-m1', text: 'Use todos.json' } }]);

  const by = Object.fromEntries(chat.trace);
  assert.deepEqual(by.start.options, [['dwight-m1', 'Developer · m1 (working)']]);
  assert.deepEqual([by.start.off, by.start.block], ['false', /^Mac/.test(globalThis.navigator?.platform) ? 'Cmd+Enter sends' : 'Ctrl+Enter sends']);
  // the first running instance is picked, as the select always offered it: an empty message is what is missing
  assert.deepEqual(by.empty.status, ['Write the message first.', 'error']);
  assert.deepEqual(by.empty.invalid, [null, 'true']);
  assert.deepEqual(by['too long'].status, ['The message is 16001 characters; the limit is 16000.', 'error']);
  assert.deepEqual(by['too long'].invalid, [null, 'true']);
  assert.equal(by['too long'].count, '16001 / 16000');
  assert.deepEqual(by.typed.invalid, [null, null], 'typing clears the mark');
  assert.deepEqual([by.sending.status, by.sending.send, by.sending.to], [['Sending to the Developer (m1)...', 'busy'], [true, 'Sending...'], true]);
  assert.deepEqual([by.queued.draft, by.queued.count, by.queued.send], ['', '0 / 16000', [false, 'Send']]);
  assert.match(by.queued.status[0], /^Queued for the Developer \(m1\)\./);
  assert.deepEqual(by.delivered.status, ['Message to the Developer (m1) delivered', '']);
  assert.deepEqual([by.refused.status, by.refused.draft], [['dwight-m1 is not running any more', 'error'], 'Again']);
  assert.deepEqual([by.over.off, by.over.block, by.over.send[0]], ['true', 'No run is in progress.', true]);

  // while one composer sends, the other cannot send a second message
  assert.deepEqual(chat.second.send, [true, 'Sending...']);
  assert.deepEqual(messages.second.send, [true, 'Sending...']);
  // delivery news comes from the stream, so both composers have it, whichever is on screen
  for (const run of [messages, chat]) {
    const after = Object.fromEntries(run.trace).delivered;
    assert.deepEqual(after.status, ['Message to the Developer (m1) delivered', '']);
  }
  assert.equal(chat.h.page.sent, 1, 'the Chat view is told when its message was taken, to show it');
  assert.equal(messages.h.page.sent, 0);
  assert.ok(chat.h.page.changes >= 3, 'and the page is told to draw again');
});

test('each composer keeps its own draft, and each is shown where it belongs', async (t) => {
  const h = steerHarness(t);
  h.el('messages', 'text').value = 'Draft in Messages';
  h.el('chat', 'to').value = 'dwight-m1';
  h.el('chat', 'text').value = 'Sent from Chat';
  const sent = h.el('chat', 'form').fire('submit');
  await tick();
  h.answer();
  await sent;
  assert.equal(h.el('chat', 'text').value, '');
  assert.equal(h.el('messages', 'text').value, 'Draft in Messages', 'the other draft is left alone');
  assert.equal(h.el('messages', 'status').textContent, '', 'what one composer says about its own send is not said by the other');
  // the message is in the outbox of the one session: the Messages transcript shows it, and the Chat view gets it
  assert.deepEqual(h.$('chat-list').childNodes.map((li) => li.dataset.delivery), ['queued']);
  assert.deepEqual(h.panel.steering.pending().map((o) => [o.id, o.to, o.text, o.delivery, o.stale]), [['msg-1', 'dwight-m1', 'Sent from Chat', 'queued', false]]);
  assert.equal(h.panel.canMessage('dwight-m1'), true);

  assert.deepEqual([h.el('messages', 'form').hidden, h.el('chat', 'form').hidden], [false, false]);
  h.page.view = 'dashboard';
  h.panel.render();
  assert.deepEqual([h.el('messages', 'form').hidden, h.el('chat', 'form').hidden], [false, true], 'in Dashboard mode only the Messages tab has a composer');
  h.page.view = 'chat';
  h.page.alive = false;
  h.panel.render();
  assert.deepEqual([h.el('messages', 'form').hidden, h.el('chat', 'form').hidden], [false, true], 'without a live run the Chat view shows the run composer instead');

  // another chat: neither composer keeps a draft or a status
  h.el('chat', 'text').value = 'left over';
  h.panel.reset();
  assert.deepEqual(['messages', 'chat'].map((n) => [h.el(n, 'text').value, h.el(n, 'status').textContent]), [['', ''], ['', '']]);
  assert.deepEqual(h.panel.steering.pending(), []);
});

test('the rules live in one module: the panel and the page only mount it', () => {
  const panel = read('js/chat-panel.js');
  assert.match(panel, /import \{ createSteering \} from '\.\/chat-steer\.js';/);
  assert.doesNotMatch(panel, /buildChatRequest|postJson|chatRecipients|composerBlock|deliveryNews|pruneOutbox/, 'no copy of the rules is left in the panel');
  const main = read('js/main.js');
  assert.match(main, /const steering = chat\.steering\.mount\(\{\s*ids: \{ form: 'chat-view-form', to: 'chat-view-to', text: 'chat-view-input'/);
  assert.equal((main.match(/createSteering|buildChatRequest/g) ?? []).length, 0, 'the page makes no second session');
  // the view is engine neutral: entries in, nodes out (the store reads the entries, the island draws them)
  const view = read('js/chat-view.js');
  assert.deepEqual([...view.matchAll(/^import .* from '(.+)';$/gm)].map((m) => m[1]), ['./chat-entries.js']);
  const island = readFileSync(new URL('../../visualizer/src/chat-view/chat-view.jsx', import.meta.url), 'utf8');
  assert.deepEqual([...island.matchAll(/^import .* from '(.+)';$/gm)].map((m) => m[1]),
    ['react', './position.js', '/js/chat-entries.js', '/js/format.js', '/js/pipeline.js', '../use-store.js', '../shared/text.jsx', '../shared/mark.jsx', '../shared/plan.jsx']);
  const position = read('../src/chat-view/position.js');
  assert.deepEqual([...position.matchAll(/^import .* from '(.+)';$/gm)].map((m) => m[1]), ['react', '/js/chat-view.js']);
  // what it adds to them knows no engine either: text in, nodes out
  for (const file of ['../src/shared/text.jsx', '../src/shared/plan.jsx']) assert.doesNotMatch(read(file), /agent_message|run_reply|hive_write|state\.js|pipeline/, file);
  assert.doesNotMatch(view, /agent_message|run_reply|hive_write|reduce\(/);
  // and the logic it shares with other adapters touches no DOM
  for (const file of ['js/chat-entries.js', 'js/chat-adapter-team.js']) assert.doesNotMatch(read(file), /\bdocument\b|\bwindow\b|getElementById|createElement/, file);
  const markdown = read('js/chat-markdown.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(markdown, /(?<!doc = globalThis\.)\bdocument\b|\bwindow\b/, 'the builder only names the document as its default argument');
});

// Visual corrections shared by Team and Pipeline conversations.

test('Chat visual rules show project / title, suppress only the outcome the reply states, and leave just status/elapsed/connection', () => {
  const h = threadHarness({ view: 'chat' });
  assert.equal(h.$('thread-project').hidden, false);
  assert.equal(h.$('thread-project').textContent, 'Core');
  assert.equal(h.$('thread-sep').hidden, false);
  assert.equal(h.$('thread-title').textContent, 'First');
  h.scope.set(null);
  h.thread.render();
  assert.equal(h.$('thread-project').hidden, true);
  assert.equal(h.$('thread-sep').hidden, true);
  const css = read('styles.css');
  assert.match(css, /body\[data-view="chat"\] \.runline :is\(\.summary, \.more-toggle, \.run-more\) \{ display: none; \}/);
  assert.match(css, /body\[data-view="chat"\] \.alert:is\(\[data-kind="finished"\], \[data-kind="ended"\]\) \{ display: none; \}/);
  assert.doesNotMatch(css, /body\[data-view="chat"\] \.alert\s*\{[^}]*display: none/);
  assert.doesNotMatch(css, /body\[data-view="chat"\] \.thread-project\s*\{[^}]*display: none/);
  // the run line is an island: what stays in the Chat view is the state, the elapsed time and the connection
  const view = readFileSync(new URL('../../visualizer/src/dashboard/dashboard.jsx', import.meta.url), 'utf8');
  const runState = view.slice(view.indexOf('<div className="run-state">'), view.indexOf('<dl className="summary"'));
  for (const id of ['run-status', 'elapsed', 'conn']) assert.ok(runState.includes(`id="${id}"`), id);
});


test('an outcome the reply states is marked redundant for Chat (success, failed, aborted); a partial result stays visible', () => {
  const page$ = installTree();
  const dashboard = createDashboard();
  const $ = dashboardProbe(dashboard, page$);
  for (const result of ['success', 'partial', 'failed', 'aborted']) {
    dashboard.render(reduceAll([
      { type: 'run_started', runId: 'r', seq: 1, ts: '2026-11-11T10:00:00Z', request: 'Test' },
      { type: 'run_finished', runId: 'r', seq: 2, ts: '2026-11-11T10:01:00Z', status: result, summary: result },
    ]));
    assert.equal($('alert').hidden, false, 'Dashboard retains its outcome alert');
    assert.equal($('alert').dataset.kind, { success: 'finished', partial: 'attention' }[result] ?? 'ended');
  }
});
