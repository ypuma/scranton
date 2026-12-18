// The Chat view's transcript as its island draws it (visualizer/src/chat-view/): each entry by its kind, what can be
// copied, earlier runs that open on demand, tail-follow with Jump to latest, focus that survives a redraw, and the
// announcements. Rendered in happy-dom (fixtures/chat-view.js); chat-view.test.js covers the switch, the header,
// the dock and the steering composers on the fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVisibility } from '../../visualizer/public/js/activity-store.js';
import { createChatLive } from '../../visualizer/public/js/chat-live.js';
import { teamChatAdapter } from '../../visualizer/public/js/chat-adapter-team.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { detailError } from '../../visualizer/public/js/scope.js';
import { tree } from './fixtures/flow.js';
import { chatViewMount, VIEW_PX } from './fixtures/chat-view.js';
import { islandsSkip, assertSameNode, host } from './fixtures/islands.js';
import { createViewMode, VIEW_KEY } from '../../visualizer/public/js/view-mode.js';

// every element under a node, the node first (the tree-dom helper, over fixtures/flow.js's wrappers)
// what has the focus, as the same wrapper the harness gives
const active = () => tree(document.activeElement, 'node');
const all = (n) => [n, ...n.children.flatMap(all)];
const PUBLIC = new URL('../../visualizer/public/', import.meta.url);
const read = (file) => readFileSync(new URL(file, PUBLIC), 'utf8');
const RUN = 'run-b';
const START = ['run_started', { request: 'How does the CLI parse flags?', workspace: 'C:\\ws', maxFailedCycles: 3 }];
const msg = (agent, text, fields = {}) => ['agent_message', { agent, instanceId: agent, milestoneId: null, cycle: null, text, final: false, ...fields }];
const LONG = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of a long message.`).join('\n');
const tick = () => new Promise((r) => setTimeout(r, 5));

// The transcript of one chat. add([type, fields], ...) appends events to the run on screen and renders.
// the transcript is an island (src/chat-view/), rendered in happy-dom with the scroll box of fixtures/chat-view.js
async function viewHarness({ loadRun, runs = [] } = {}) {
  const h = { said: [], current: RUN, events: [], detail: [], runs, entries: [] };
  const m = await chatViewMount({ getEntries: () => h.entries, currentRunId: () => h.current, loadRun, announce: (text, kind) => h.said.push([kind, text]) });
  Object.assign(h, { lib: m.lib, $: m.$, list: m.list, scroller: m.scroller, view: m.view, show: m.show, resize: m.resize, readBack: m.readBack, settle: m.settle });
  h.draw = (opts) => {
    h.entries = teamChatAdapter({ events: [...h.detail, ...h.events], state: reduceAll(h.events.filter((e) => e.runId === h.current)), runs: h.runs });
    h.view.render(opts);
  };
  h.add = (...list2) => {
    for (const [type, fields] of list2) {
      const seq = h.events.length + 1;
      h.events.push({ v: 1, seq, ts: new Date(Date.UTC(2026, 10, 11, 9, 0, seq)).toISOString(), runId: h.current, type, ...fields });
    }
    h.draw(h.opts);
  };
  h.items = () => h.list.querySelectorAll('.chat-entry');
  h.item = (kind, n = 0) => h.items().filter((x) => x.dataset.kind === kind)[n];
  return h;
}

// ------------------------------------------------------------ the transcript

test('only completed routine work folds, leaving the request and outcome visible', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, msg('michael', 'Reading.'), msg('dwight', 'Writing.'), msg('angela', 'Checking.'));
  assert.ok(!h.list.querySelector('.work-log'), 'live activity stays visible');
  h.add(['run_reply', { from: 'michael', kind: 'answer', text: 'Ready.' }],
    ['run_finished', { status: 'success', summary: 'Answered by Michael' }]);
  const log = h.list.querySelector('.work-log');
  assert.equal(log?.tagName, 'DETAILS');
  assert.equal(log.querySelectorAll('.chat-entry').length, 3);
  assert.equal(log.querySelector('summary').textContent, 'Agent activity · 3 steps');
  assert.deepEqual(h.list.children[0].children.map(x => x.dataset.kind || x.tagName), ['request', 'DETAILS', 'reply']);
});

test('a planner message repeating a successful answer stays available under the agent disclosure', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, msg('michael', 'Ready.', { final: true }),
    ['run_reply', { from: 'michael', kind: 'answer', text: 'Ready.' }],
    ['run_finished', { status: 'success', summary: 'Answered by Michael' }]);
  assert.equal(h.list.querySelector('.work-log')?.querySelector('summary')?.textContent, 'Agent activity · Planner');
  assert.equal(h.item('reply').querySelector('.chat-body').textContent, 'Ready.');
});

test('each entry is drawn as its kind: a labelled article, one quiet line for activity, the reply with its outcome', { skip: islandsSkip }, async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 10, 12, 12));
  const tz = process.env.TZ;
  process.env.TZ = 'UTC';
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
  const h = await viewHarness();
  h.add(
    START,
    msg('michael', 'Looking at **bin** first.\n\n```js\nparseArgs()\n```', { final: true }),
    ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'read', detail: 'bin/scranton.js' }],
    ['hitl_request', { milestoneId: 'm2', reason: 'Stuck on m2.', options: ['retry'] }],
    ['chat_message', { id: 'c1', from: 'human', to: 'michael', text: 'Check **src/core/cli.js**', delivery: 'delivered' }],
    ['run_reply', { from: 'michael', kind: 'answer', text: 'It uses `parseArgs`.' }],
    ['run_finished', { status: 'success', summary: 'Answered by Michael' }],
  );
  assert.ok(!h.list.querySelector('.work-log'), 'human input keeps the entire conversation visible');
  const runs = h.list.children;
  assert.deepEqual(runs.map((r) => [r.tagName, r.className, r.dataset.runId]), [['SECTION', 'chat-run', RUN]]);
  assert.deepEqual(h.items().map((x) => [x.tagName, x.dataset.kind]), [
    ['ARTICLE', 'request'], ['ARTICLE', 'agent'], ['P', 'activity'], ['ARTICLE', 'question'], ['ARTICLE', 'human'], ['ARTICLE', 'reply'],
  ]);
  for (const x of h.items().filter((n) => n.tagName === 'ARTICLE')) assert.ok(x.getAttribute('aria-label'), `${x.dataset.kind} has a label`);
  // The fixture is yesterday in this fixed clock and timezone.
  assert.equal(h.item('agent').getAttribute('aria-label'), 'Planner, Plans the work, 2026-11-11 09:00');
  assert.equal(h.item('activity').getAttribute('aria-label'), null, 'an activity line is read as the text it is');
  assert.equal(h.item('activity').querySelector('.chat-act').textContent, 'Planner · read bin/scranton.js');

  // what a model wrote goes through the Markdown subset, what a person typed is shown as typed
  const agent = h.item('agent');
  assert.deepEqual(agent.querySelector('.chat-body').children.map((n) => n.tagName), ['P', 'PRE']);
  assert.equal(agent.querySelector('strong').textContent, 'bin');
  assert.equal(agent.querySelector('pre').textContent, 'parseArgs()');
  assert.equal(h.item('human').querySelector('.chat-body').children.length, 0);
  assert.equal(h.item('human').querySelector('.chat-body').textContent, 'Check **src/core/cli.js**');
  assert.equal(h.item('human').querySelector('.chat-context').textContent, 'to the Planner');

  const reply = h.item('reply');
  assert.deepEqual(reply.querySelector('.chat-head').children.map((n) => [n.className, n.textContent]).slice(0, 3), [['scranton-mark', ''], ['chat-kind', 'Answer'], ['chat-who', 'Planner']]);
  assert.equal(reply.querySelector('.chat-body').querySelector('code').textContent, 'parseArgs');
  assert.match(reply.querySelector('.chat-outcome').textContent, /^Success · \d+s$/);
  assert.equal(reply.dataset.tone, 'ok');
  assert.equal(reply.querySelector('.chat-context'), null, 'the outcome is said once, under the text');
  assert.equal(h.items().at(-1), reply, 'the reply is the last thing in the conversation');
  // the question was closed by the end of the run, so nothing is waiting
  assert.equal(h.item('question').querySelector('.badge'), null);
});

test('hostile text only ever becomes text nodes', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  const evil = '<img src=x onerror=alert(1)> [x](javascript:alert(2)) <script>alert(3)</script>\n\n| a | b |\n|---|---|';
  h.add(['run_started', { request: evil }], msg('dwight', evil, { final: true }), ['hitl_request', { milestoneId: null, reason: evil, options: ['retry'] }],
    ['run_reply', { from: 'michael', kind: 'answer', text: evil }]);
  const tags = new Set(all(h.list).map((n) => n.tagName));
  for (const tag of ['IMG', 'A', 'SCRIPT', 'TABLE', 'IFRAME']) assert.equal(tags.has(tag), false, tag);
  for (const kind of ['request', 'agent', 'question', 'reply']) assert.ok(h.item(kind).textContent.includes('<img src=x onerror=alert(1)>'), `${kind} shows it as text`);
  const src = read('js/chat-view.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|srcdoc|DOMParser/);
});

test('what a run hands over can be copied: the reply, an agent\'s final message and every code block, as they were written', { skip: islandsSkip }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await viewHarness();
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s) => { copied.push(s); } } } });
  const fence = '`'.repeat(3);
  const final = `Run it:\n\n${fence}sh\nnpm test\n  --watch=false\n${fence}`;
  const report = '## Done\nAll **green**.';
  h.add(START,
    msg('dwight', 'Thinking aloud.', { instanceId: 'dwight-m1', milestoneId: 'm1', cycle: 1 }),
    msg('dwight', `${final}\n\n[TASK_COMPLETE]`, { instanceId: 'dwight-m2', milestoneId: 'm2', cycle: 1, final: true }),
    ['run_reply', { from: 'michael', kind: 'report', text: report }],
    ['run_finished', { status: 'success', summary: 'Done' }]);
  const [note, done, reply] = [h.item('agent', 0), h.item('agent', 1), h.item('reply')];
  // thinking aloud and what the human asked are not what one takes along
  assert.deepEqual([note.className, note.querySelector('.copy-btn'), h.item('request').querySelector('.copy-btn')], ['chat-entry', null, null]);
  assert.equal(done.className, 'chat-entry copy-host');
  const own = done.querySelector('.chat-head').children.at(-1);
  assert.deepEqual([own.className, own.getAttribute('aria-label')], ['copy-btn', 'Copy this message']);
  await h.lib.act(async () => own.click());
  assert.deepEqual(copied, [final], 'the message without its keyword line, Markdown and all');
  // the code block: a line per element with its indent, and its own button
  const pre = done.querySelector('pre');
  assert.deepEqual([pre.className, pre.dataset.lang, pre.querySelector('code').textContent], ['code-block copy-host', 'sh', 'npm test\n  --watch=false']);
  assert.deepEqual(pre.querySelectorAll('.code-line').map((l) => l.el.style.getPropertyValue('--indent') || undefined), [undefined, '2']);
  await h.lib.act(async () => pre.querySelector('.copy-btn').click());
  assert.equal(copied.at(-1), 'npm test\n  --watch=false');
  const last = reply.querySelector('.chat-head').children.at(-1);
  assert.equal(last.getAttribute('aria-label'), 'Copy the report');
  await h.lib.act(async () => last.click());
  await h.settle();
  assert.equal(copied.at(-1), report);
  assert.equal(last.dataset.state, 'copied');
  const css = read('styles.css');
  assert.doesNotMatch(css, /\.chat-body[^{]*\{[^}]*max-width/, 'a message uses the width of the conversation');
  assert.match(css, /\.md pre \{[^}]*padding: var\(--s3\) var\(--s4\);/);
});

test('continuation finals keep whole-message copy reachable without repeating speaker labels', { skip: islandsSkip }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s) => { copied.push(s); } } } });
  const css = read('styles.css');
  for (const keyword of ['', '\n\n[TASK_COMPLETE]']) {
    const h = await viewHarness();
    const common = { instanceId: 'dwight-m1', milestoneId: 'm1', cycle: 1 };
    h.add(START, msg('dwight', 'Checking the existing files.', common));
    h.add(['agent_tool', { agent: 'dwight', ...common, tool: 'read', detail: 'src/a.js' }]);
    h.add(msg('dwight', `Finished the implementation.${keyword}`, { ...common, final: true }));
    const final = h.item('agent', 1);
    assert.equal(final.dataset.cont, 'true', 'the actual team adapter keeps the same speaker/context across tools');
    const head = final.querySelector('.chat-head');
    const copy = head.querySelector('.copy-btn');
    assert.equal(final.querySelectorAll('.copy-btn').length, 1, 'one whole-message action, in the existing header');
    assert.deepEqual([copy.tagName, copy.type, copy.getAttribute('aria-label')], ['BUTTON', 'button', 'Copy this message']);
    assert.equal(copy.hidden, false);
    copy.focus();
    assert.equal(active(), copy);
    await h.lib.act(async () => copy.click());
    assert.equal(copied.at(-1), 'Finished the implementation.');
    assert.equal(Boolean(head.querySelector('.badge')), Boolean(keyword));
  }
  // The fake DOM cannot lay out CSS: assert both structural hiding rules, not just the button's presence.
  assert.match(css, /\.chat-entry\[data-cont="true"\] \.chat-head > :not\(\.badge, \.copy-btn\) \{ display: none; \}/,
    'continuation name, role, context and time stay suppressed, but not the copy action');
  assert.match(css, /\.chat-entry\[data-cont="true"\] \.chat-head:not\(:has\(\.badge, \.copy-btn\)\) \{ display: none; \}/,
    'a final without a keyword badge still keeps its action header');
  assert.doesNotMatch(css, /\.chat-entry\[data-cont="true"\] \.chat-head(?: > :not\(\.badge\)|:not\(:has\(\.badge\)\)) \{ display: none;/);
  assert.match(css, /\.copy-host:not\(:hover, :focus-within\) \.copy-btn\[data-state="idle"\] \{ opacity: 0; \}/,
    'hover/focus reveals the existing action without taking it out of the tab order');
});

test('an agent message: the keyword as a quiet chip, an intermediate one lighter, a truncated one says so', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START,
    msg('dwight', 'Checking the workspace.', { instanceId: 'dwight-m2', milestoneId: 'm2', cycle: 1 }),
    msg('dwight', 'Implemented m2.\n\n[TASK_COMPLETE]', { instanceId: 'dwight-m2', milestoneId: 'm2', cycle: 1, final: true, truncated: true }));
  const [note, final] = [h.item('agent', 0), h.item('agent', 1)];
  assert.equal(note.dataset.final, 'false');
  assert.equal(final.dataset.final, 'true');
  assert.equal(note.querySelector('.badge'), null);
  const chip = final.querySelector('.chat-keyword');
  assert.deepEqual([chip.textContent, chip.dataset.tone, chip.dataset.keyword, chip.title], ['Work done', 'quiet', 'TASK_COMPLETE', '[TASK_COMPLETE]']);
  assert.equal(final.querySelector('.chat-body').textContent, 'Implemented m2.', 'the keyword line is not shown twice');
  assert.deepEqual(final.querySelector('.chat-head').children.map((n) => n.textContent).slice(0, 3), ['Developer', 'Writes the code', 'm2 · cycle 1']);
  assert.equal(final.querySelector('.chat-note').textContent, 'This text was shortened.');
  assert.equal(note.querySelector('.chat-note'), null);
});

test('a long message is collapsed behind Show more, and the button keeps the focus when it is used', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, msg('dwight', 'Short.'), msg('dwight', LONG, { final: true }));
  const [short, long] = [h.item('agent', 0), h.item('agent', 1)];
  assert.equal(short.dataset.long, 'false');
  assert.equal(short.querySelector('button'), null);
  assert.equal(long.dataset.long, 'true');
  assert.equal(long.getAttribute('data-open'), null, 'closed');
  let more = long.querySelector('button[data-toggle]');
  assert.deepEqual([more.tagName, more.type, more.textContent, more.getAttribute('aria-expanded')], ['BUTTON', 'button', 'Show more', 'false']);
  assert.ok(long.querySelector('.chat-body').textContent.includes('Line 20'), 'the whole text is in the page; CSS clips it');

  // pressed from the keyboard (happy-dom's click does not move the focus as a pointer would)
  more.focus();
  await more.click();
  more = long.querySelector('button[data-toggle]');
  assert.equal(long.getAttribute('data-open'), '');
  assert.deepEqual([more.textContent, more.getAttribute('aria-expanded')], ['Show less', 'true']);
  assert.equal(active(), more, 'the focus is on the button that replaced the one pressed');
  assert.equal(h.item('agent', 0), short, 'the other entries are not redrawn');

  await more.click();
  assert.equal(long.getAttribute('data-open'), null);
  assert.equal(long.querySelector('button[data-toggle]').textContent, 'Show more');
  const css = read('styles.css');
  assert.match(css, /\.chat-entry\[data-long="true"\]:not\(\[data-open\]\) \.chat-body \{\s*max-height: 18em;\s*overflow: hidden;/);
});

// ------------------------------------------------------------ earlier runs

const RUNS = [
  { runId: 'run-a', goal: 'What does the CLI do?', status: 'success', startedAt: '2026-11-10T10:00:00.000Z', endedAt: '2026-11-10T10:01:00.000Z', current: false, summary: 'Answered by Michael', reply: { kind: 'answer', text: 'It runs agents.' } },
  { runId: RUN, goal: 'How does the CLI parse flags?', status: 'running', startedAt: '2026-11-11T09:00:00.000Z', endedAt: null, current: true, summary: '', reply: null },
];
const EARLIER = [
  ['run_started', { request: 'What does the CLI do?' }],
  msg('michael', 'Reading bin/scranton.js.'),
  ['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'read', detail: 'bin/scranton.js' }],
  ['run_reply', { from: 'michael', kind: 'answer', text: 'It runs agents, in full.' }],
  ['run_finished', { status: 'success', summary: 'Answered by Michael' }],
].map(([type, fields], i) => ({ v: 1, seq: i + 1, ts: new Date(Date.UTC(2026, 10, 10, 10, 0, i)).toISOString(), runId: 'run-a', type, ...fields }));

async function earlierHarness(answer) {
  const calls = [];
  let settle;
  const h = await viewHarness({
    runs: RUNS,
    loadRun: (runId) => {
      calls.push(runId);
      return new Promise((resolve, reject) => { settle = { resolve, reject }; });
    },
  });
  h.calls = calls;
  // what the page does when the events arrive: they are part of the next getEntries()
  h.answer = (result) => h.lib.act(async () => {
    if (result?.ok) {
      h.detail = EARLIER;
      h.entries = teamChatAdapter({ events: [...h.detail, ...h.events], state: reduceAll(h.events), runs: h.runs });
    }
    if (result instanceof Error) settle.reject(result);
    else settle.resolve(result);
    await tick();
  });
  h.add(START, msg('michael', 'Looking.'));
  h.toggle = () => h.list.children[0].querySelector('.chat-run-expand');
  h.note = () => h.list.children[0].querySelector('.chat-run-note');
  h.kinds = (i) => h.list.children[i].children.map((n) => (n.className === 'chat-run-tools' ? 'tools' : n.dataset.kind));
  return h;
}

test('an earlier run shows its request and reply; Show agent messages loads the rest on demand, once', { skip: islandsSkip }, async () => {
  const h = await earlierHarness();
  assert.deepEqual(h.list.children.map((s) => s.dataset.runId), ['run-a', RUN], 'the earlier run above the current one');
  assert.deepEqual(h.kinds(0), ['request', 'tools', 'reply'], 'request and reply without a click');
  assert.deepEqual(h.kinds(1), ['request', 'agent'], 'the current run has no such control');
  assert.equal(h.list.children[0].querySelector('.chat-body').textContent, 'What does the CLI do?');
  assert.equal(h.list.children[0].children[2].querySelector('.chat-body').textContent, 'It runs agents.');
  const toggle = h.toggle();
  assert.deepEqual([toggle.tagName, toggle.type, toggle.dataset.runId, toggle.textContent, toggle.getAttribute('aria-expanded')], ['BUTTON', 'button', 'run-a', 'Show agent messages', 'false']);
  assert.deepEqual(h.calls, [], 'nothing is fetched before it is asked for');

  toggle.focus();
  toggle.click();
  assert.deepEqual(h.calls, ['run-a']);
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-busy')], ['Loading agent messages...', 'true']);
  toggle.click();
  assert.deepEqual(h.calls, ['run-a'], 'a second press while it loads asks nothing');

  await h.answer({ ok: true });
  assert.deepEqual(h.kinds(0), ['request', 'tools', 'agent', 'activity', 'reply']);
  assert.equal(h.toggle(), toggle, 'the control is the same node, where it was');
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), toggle.getAttribute('aria-busy')], ['Hide agent messages', 'true', 'false']);
  assert.equal(active(), toggle, 'and still has the focus');
  assert.equal(h.list.children[0].children.at(-1).querySelector('.chat-body').textContent, 'It runs agents, in full.', 'the reply is now the full one, in the same entry');
  assert.deepEqual(h.said, [], 'nothing of an earlier run is announced');

  await toggle.click();
  assert.deepEqual(h.kinds(0), ['request', 'tools', 'reply']);
  assert.equal(toggle.textContent, 'Show agent messages');
  assert.equal(active(), toggle);
});

test('an earlier run that is too large, or cannot be loaded, says why beside the control and stays closed', { skip: islandsSkip }, async () => {
  const big = await earlierHarness();
  big.toggle().focus();
  big.toggle().click();
  await big.answer({ error: detailError(413) });
  assert.deepEqual(big.kinds(0), ['request', 'tools', 'reply']);
  assert.equal(big.note().textContent, 'The event log of this run is larger than 20 MiB, so its agent messages cannot be shown here.');
  assert.equal(big.note().getAttribute('role'), 'status');
  assert.deepEqual([big.toggle().textContent, big.toggle().getAttribute('aria-expanded'), big.toggle().getAttribute('aria-busy')], ['Show agent messages', 'false', 'false']);
  assert.equal(active(), big.toggle(), 'the focus stays on the control');
  // asking again clears the note and tries again
  big.toggle().click();
  assert.equal(big.note().textContent, '');
  assert.deepEqual(big.calls, ['run-a', 'run-a']);
  await big.answer({ ok: true });
  assert.equal(big.toggle().textContent, 'Hide agent messages');

  const gone = await earlierHarness();
  gone.toggle().click();
  await gone.answer({ error: detailError(0) });
  assert.equal(gone.note().textContent, 'The server did not answer. Is it still running?');

  const thrown = await earlierHarness();
  thrown.toggle().click();
  await thrown.answer(new Error('boom'));
  assert.equal(thrown.note().textContent, 'The agent messages of this run could not be loaded.');
  assert.deepEqual(thrown.kinds(0), ['request', 'tools', 'reply']);

  // an answer for a chat that is not on screen any more changes nothing
  const left = await earlierHarness();
  left.toggle().click();
  left.view.reset();
  left.entries = [];
  await left.answer({ ok: true });
  assert.deepEqual(left.list.children, []);
});

// ------------------------------------------------------------ tail-follow

const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => msg('dwight', `Note ${from + i}`));

test('a follower stays on the newest entry; a reader keeps the place and is offered Jump to latest', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'on the newest entry');
  assert.equal(h.$('chat-view-jump').hidden, true);

  h.readBack(120);
  assert.equal(h.$('chat-view-jump').hidden, false, 'scrolling up offers the way back');
  assert.equal(h.$('chat-view-jump').textContent, 'Jump to latest');
  h.add(...lines(2, 30));
  assert.equal(h.scroller.scrollTop, 120, 'the reader is where they were');
  assert.equal(h.$('chat-view-jump').textContent, '2 new · Jump to latest');

  h.$('chat-view-jump').focus();
  h.$('chat-view-jump').fire('click');
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(h.$('chat-view-jump').hidden, true);
  assert.ok(document.activeElement === h.scroller, 'the focus goes to the transcript, not to the page, when the button leaves');
  h.add(...lines(1, 32));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'following again');

  h.readBack(120);
  h.readBack(h.scroller.bottom());
  assert.equal(h.$('chat-view-jump').hidden, true, 'scrolling back down follows again');
  h.add(...lines(1, 33));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
});

test('entries that arrive while the view is hidden or has no height do not drop a follower off the newest one', { skip: islandsSkip }, async () => {
  const hidden = await viewHarness();
  hidden.show(false);
  hidden.add(START, ...lines(30));
  assert.equal(hidden.scroller.scrollTop, 0, 'a hidden box cannot scroll');
  hidden.show(true);
  assert.equal(hidden.scroller.scrollTop, hidden.scroller.bottom(), 'on the newest entry once the view shows');

  // Dashboard and back: a follower gets the newest entry, a reader the place they left
  hidden.show(false);
  hidden.add(...lines(4, 30));
  hidden.show(true);
  assert.equal(hidden.scroller.scrollTop, hidden.scroller.bottom());
  hidden.readBack(120);
  hidden.show(false);
  hidden.add(...lines(4, 34));
  hidden.show(true);
  assert.equal(hidden.scroller.scrollTop, 120, 'back where the reader was');
  assert.equal(hidden.$('chat-view-jump').textContent, '4 new · Jump to latest');

  const flat = await viewHarness();
  flat.add(START, ...lines(30));
  flat.resize(0);
  flat.add(...lines(5, 30));
  flat.resize(VIEW_PX);
  assert.equal(flat.scroller.scrollTop, flat.scroller.bottom(), 'a box without height reads as not laid out, never as at the bottom');
});

test('the dock growing under the transcript keeps a follower on the newest entry; a reader keeps the place', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30));
  h.resize(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'on the newest entry after the box shrank');
  h.add(...lines(1, 30));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.resize(VIEW_PX);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.resize(30, false);
  h.add(...lines(1, 31));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'an entry drawn before the observer runs is shown');
  h.resize(VIEW_PX);

  h.readBack(120);
  h.resize(30);
  h.add(...lines(2, 32));
  assert.equal(h.scroller.scrollTop, 120, 'the reader is where they were');
  h.resize(VIEW_PX);
  assert.equal(h.scroller.scrollTop, 120);
});

test('a late scroll event after the dock grows keeps following unless the reader moved up', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30));
  h.resize(30, false);
  h.scroller.fire('scroll');
  h.resize(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(h.$('chat-view-jump').hidden, true);

  h.resize(VIEW_PX);
  h.resize(30, false);
  h.scroller.scrollTop -= 22; // WebKit clamped the offset during intermediate layout
  h.scroller.fire('scroll');
  h.resize(30);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(h.$('chat-view-jump').hidden, true);

  h.resize(VIEW_PX);
  h.resize(30, false);
  h.scroller.fire('wheel');
  h.readBack(120);
  h.resize(30);
  assert.equal(h.scroller.scrollTop, 120);
  assert.equal(h.$('chat-view-jump').hidden, false);
});

test('expanding a long entry is reading it even at the end of the run', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30), msg('dwight', LONG));
  const top = h.scroller.scrollTop;
  const height = Object.getOwnPropertyDescriptor(h.scroller, 'scrollHeight').get;
  Object.defineProperty(h.scroller, 'scrollHeight', {
    get: () => height() + (document.querySelector('[data-open]') ? 140 : 0),
  });
  h.list.querySelector('button[data-toggle]').fire('click');
  assert.equal(h.scroller.scrollTop, top);
  assert.equal(h.$('chat-view-jump').hidden, false);
  h.add(...lines(1, 30));
  assert.equal(h.scroller.scrollTop, top);
});

test('a reply leaves the activity the reader is inspecting in place until they follow again', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(6), msg('dwight', LONG), ...lines(20, 6));
  h.readBack(120);
  const more = h.list.querySelector('button[data-toggle]');
  more.focus();
  h.add(['run_reply', { from: 'michael', kind: 'answer', text: 'Ready.' }],
    ['run_finished', { status: 'success', summary: 'Answered by Michael' }]);
  assert.ok(!h.list.querySelector('.work-log'));
  assert.ok(active() === more);
  assert.equal(h.scroller.scrollTop, 120);
  h.$('chat-view-jump').fire('click');
  assert.ok(h.list.querySelector('.work-log'));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  h.readBack(120);
  assert.ok(h.list.querySelector('.work-log'));
});

test('the transcript takes focus when the working agent with the focus finishes', { skip: islandsSkip }, async () => {
  const h = await chatViewMount({ getEntries: () => [] }, { live: createChatLive({ openThinking: () => {} }) });
  h.live.render({ live: true, agents: [{ id: 'a', busy: true, name: 'Planner', role: 'Plans', line: 'Planning' }] });
  assert.ok(!document.querySelector('.chat-live-more').hidden);
  document.querySelector('.chat-live-more').focus();
  h.live.reset();
  assert.ok(document.activeElement === h.scroller);
});

// ------------------------------------------------------------ focus and announcements

test('a render that changes nothing about an entry leaves its nodes alone, so the focus stays', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, msg('dwight', LONG, { final: true }));
  const entry = h.item('agent');
  const more = entry.querySelector('button[data-toggle]');
  more.focus();
  h.add(...lines(5), ['agent_tool', { agent: 'dwight', instanceId: 'dwight', tool: 'ls', detail: '.' }], ['agent_tool', { agent: 'dwight', instanceId: 'dwight', tool: 'read', detail: 'a.js' }]);
  assert.equal(h.item('agent'), entry, 'the same node');
  assert.equal(entry.querySelector('button[data-toggle]'), more, 'with the same button');
  assert.equal(active(), more);
  assert.equal(h.item('activity').querySelector('.chat-act').textContent, 'Developer · 2 tools, last: read a.js', 'the tool line was updated in place');
  // nothing changed at all: not even a look at the nodes
  const before = h.items();
  h.view.render();
  h.draw();
  assert.deepEqual(h.items(), before);
  assert.equal(active(), more);
});

test('an entry that is redrawn hands the focus to its new button; one that goes hands it to the transcript', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ['hitl_request', { milestoneId: 'm2', reason: LONG, options: ['retry'] }]);
  const question = h.item('question');
  assert.deepEqual([question.querySelector('.badge').textContent, question.querySelector('.badge').dataset.tone], ['waiting for an answer', 'loud']);
  const more = question.querySelector('button[data-toggle]');
  more.focus();
  h.add(['hitl_response', { milestoneId: 'm2', decision: 'retry' }]);
  assert.equal(h.item('question'), question, 'the entry is the same node');
  assert.equal(question.querySelector('.badge'), null, 'answered: nothing is waiting');
  // its content is drawn again in place: the button the reader is on stays, and so does the focus
  const again = question.querySelector('button[data-toggle]');
  assert.equal(again, more, 'the same button');
  assert.equal(active(), again, 'and the focus is on it');
  assert.equal(h.item('human').querySelector('.chat-body').textContent, 'You chose Retry');

  // the next run starts: this one becomes an earlier run, and its question leaves the page
  again.focus();
  h.runs = [{ runId: RUN, goal: 'How does the CLI parse flags?', status: 'aborted', current: false, summary: 'Stopped', reply: null }];
  h.current = 'run-c';
  h.events.push({ v: 1, seq: 1, ts: '2026-11-11T10:00:00.000Z', runId: 'run-c', type: 'run_started', request: 'Next' });
  h.draw();
  assert.deepEqual(h.list.children[0].querySelectorAll('.chat-entry').map((x) => x.dataset.kind), ['request'], 'the earlier run shows what was asked');
  assert.ok(document.activeElement === h.scroller, 'never the page');
  assert.ok(document.activeElement !== document.body, 'not the page');
});

test('only a new reply and a question that waits are announced, once, and never while history loads', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  // the chat was just opened: its run replays, and none of it is news
  h.opts = { quiet: true };
  h.add(START, msg('dwight', 'Old note.'), ['hitl_request', { milestoneId: 'm1', reason: 'An old question.', options: ['retry'] }], ['hitl_response', { milestoneId: 'm1', decision: 'retry' }]);
  assert.deepEqual(h.said, []);
  h.opts = { quiet: false };
  h.add(msg('dwight', 'A live note.'), msg('dwight', 'A final one.\n\n[TASK_COMPLETE]', { final: true }),
    ['agent_tool', { agent: 'dwight', instanceId: 'dwight', tool: 'ls', detail: '.' }], ['cycle_result', { milestoneId: 'm1', cycle: 1, result: 'failed', failedCycles: 1, reason: 'x' }],
    ['chat_message', { id: 'c1', from: 'human', to: 'dwight', text: 'Hi', delivery: 'delivered' }]);
  assert.deepEqual(h.said, [], 'messages, tools, verdicts and steering are not announced');

  h.add(['hitl_request', { milestoneId: 'm2', reason: 'Two failed cycles on m2.', options: ['retry'] }]);
  assert.deepEqual(h.said, [['question', 'The Planner asks: Two failed cycles on m2.']]);
  h.add(msg('dwight', 'Still here.'));
  h.view.render();
  assert.equal(h.said.length, 1, 'not again on the next render');
  h.add(['hitl_response', { milestoneId: 'm2', decision: 'retry' }]);
  assert.equal(h.said.length, 1, 'the answer is the human\'s own');

  h.add(['run_reply', { from: 'michael', kind: 'report', text: 'All done.\n\nDetails follow.' }]);
  assert.deepEqual(h.said.at(-1), ['reply', 'Report from the Planner: All done. Details follow.']);
  h.add(['run_finished', { status: 'success', summary: 'All 1 milestones passed' }]);
  assert.equal(h.said.length, 2, 'the outcome line under the reply is not a second announcement');

  // a reply that was already there when the page got the run is history
  const late = await viewHarness();
  late.opts = { quiet: true };
  late.add(START, ['run_reply', { from: 'michael', kind: 'answer', text: 'Old answer.' }], ['run_finished', { status: 'success', summary: 's' }]);
  late.opts = { quiet: false };
  late.draw();
  late.view.render();
  assert.deepEqual(late.said, []);

  // the transcript itself is no live region (an island: src/chat-view/)
  const section = read('index.html').match(/<section class="chatview" id="chat-view"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.match(section, /<div class="island-contents" id="chat-view-island"><\/div>/, 'the Chat view is found');
  const view = readFileSync(new URL('../../visualizer/src/chat-view/chat-view.jsx', import.meta.url), 'utf8');
  const transcript = view.slice(view.indexOf('export function ChatView('));
  assert.doesNotMatch(transcript.replace(/aria-live="off"/g, ''), /aria-live|role="(log|status|alert|feed)"/);
  assert.match(transcript, /<div className="chatview-scroll" id="chat-view-scroll" tabIndex=\{0\} role="group" aria-label="Conversation, newest at the bottom"/);
  assert.match(transcript, /<button type="button" className="jump" id="chat-view-jump" hidden=\{jump\.follow\}/);
});

test('another chat on screen: nothing of the previous conversation is left', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30), ['run_reply', { from: 'michael', kind: 'answer', text: 'x' }]);
  h.readBack(120);
  h.view.reset();
  h.entries = [];
  h.view.render();
  assert.deepEqual(h.list.children, []);
  assert.equal(h.$('chat-view-jump').hidden, true);
  h.events = [];
  h.said.length = 0;
  h.add(START, ...lines(30), ['run_reply', { from: 'michael', kind: 'answer', text: 'x' }]);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom(), 'the new chat is followed from its newest entry');
  assert.equal(h.said.length, 1, 'and its reply is news again');
});


test('consecutive same-speaker/context messages share a name line while tools and articles remain accessible', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  const context = { instanceId: 'dwight-m2', milestoneId: 'm2', cycle: 1 };
  h.add(START, msg('dwight', 'Reading.', context),
    ['agent_tool', { agent: 'dwight', ...context, tool: 'read', detail: 'a.js' }],
    msg('dwight', 'Implemented.', { ...context, final: true }),
    msg('dwight', 'Next cycle.', { ...context, cycle: 2 }), msg('angela', 'Reviewing.', context));
  const agents = h.items().filter((x) => x.dataset.kind === 'agent');
  assert.deepEqual(agents.map((x) => x.dataset.cont), ['false', 'true', 'false', 'false']);
  const tool = h.item('activity');
  assert.equal(tool.dataset.cont, 'true');
  assert.match(tool.querySelector('.sr-only').textContent, /^Developer · /);
  assert.match(agents[1].getAttribute('aria-label'), /^Developer, Writes the code, m2 · cycle 1/);
  assert.equal(agents[1].querySelector('.chat-body').textContent, 'Implemented.');
  const css = read('styles.css');
  assert.match(css, /\.chat-entry\[data-cont="true"\] \.chat-head > :not\(\.badge, \.copy-btn\) \{ display: none; \}/);
  assert.match(css, /\.chat-entry\[data-kind="activity"\]\[data-cont="true"\] \{ margin-left: var\(--s3\); \}/);
});

test('Pipeline pending question opens Details through one button without duplicating approval controls', { skip: islandsSkip }, async () => {
  const entry = { id: 'p:gate:plan', runId: 'p', kind: 'question', who: { name: 'Pipeline' }, text: 'Review the plan', tone: 'warn' };
  let mode = null;
  let focused = 0;
  const { view, list } = await chatViewMount({ getEntries: () => [entry], currentRunId: () => 'p', ask: () => ({
    label: 'Review and decide', open() { mode.set('dashboard', { remember: false }); focused += 1; },
  }) });
  // the view switch the button uses, on the page it switches
  host('chat-view');
  host('dash');
  localStorage.clear();
  mode = createViewMode();
  mode.name('Details');
  view.render();
  assert.equal(mode.get(), 'chat');
  assert.equal(mode.head.snapshot().viewMode.dash, 'Details', 'the view bar names the second view Details');
  const buttons = list.querySelectorAll('button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Review and decide');
  buttons[0].click();
  assert.equal(mode.get(), 'dashboard');
  assert.equal(focused, 1);
  assert.equal(localStorage.getItem(VIEW_KEY), null, 'approval navigation is not a saved preference');
  const main = read('js/main.js');
  assert.match(main, /label: 'Review and decide',[\s\S]*?viewMode\.set\('dashboard', \{ remember: false \}\);\s*pipelineView\.review\(\)/);
  assert.doesNotMatch(main, /viewMode\.offer\(.*pipeline/);
});

test('every time in the transcript ends in the same column: a copy button stands in a slot of its own', () => {
  const css = read('styles.css');
  assert.match(css, /\.chatview-list :is\(\.chat-head, \.chat-entry\[data-kind="activity"\]\) \{ position: relative; padding-right: 2rem; \}/);
  assert.match(css, /\.chat-head > \.copy-btn \{ position: absolute; right: 0; top: 50%; translate: 0 -50%; \}/);
});

test('Jump to latest counts only unread messages still in the transcript', { skip: islandsSkip }, async () => {
  const h = await viewHarness();
  h.add(START, ...lines(30));
  h.readBack(120);
  h.add(['milestone_finished', { milestoneId: 'm1', status: 'aborted' }], ['milestone_finished', { milestoneId: 'm2', status: 'aborted' }]);
  assert.equal(h.$('chat-view-jump').textContent, '2 new · Jump to latest');
  h.add(['run_finished', { status: 'aborted', summary: 'Stopped m1 and m2.' }]);
  assert.equal(h.$('chat-view-jump').textContent, '1 new · Jump to latest');
});

test('finishing an offscreen earlier load cannot detach someone who returned to the latest message', { skip: islandsSkip }, async () => {
  const h = await earlierHarness();
  h.add(...lines(40));
  h.readBack(0);
  h.toggle().click();
  h.readBack(h.scroller.bottom());
  h.scroller.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100 });
  document.querySelector('.chat-run-expand').getBoundingClientRect = () => ({ top: -90, bottom: -60, height: 30 });
  await h.answer({ ok: true });
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(h.$('chat-view-jump').hidden, true);
});

test('hidden Chat keeps announcements current without rendering entries until reveal', { skip: islandsSkip }, async () => {
  const visible = createVisibility();
  const said = [];
  let entries = [];
  const h = await chatViewMount({ currentRunId: () => RUN, getEntries: () => entries, announce: text => said.push(text) }, { visible });
  for (let i = 0; i < 100; i++) {
    entries = [...entries, { runId: RUN, id: String(i), kind: 'agent', text: 'Entry ' + i }];
    h.view.render();
  }
  entries = [...entries, { runId: RUN, id: 'end', kind: 'reply', text: 'Ready.' }];
  h.view.render();
  assert.equal(said.length, 1);
  assert.equal(h.list.querySelectorAll('.chat-entry').length, 0);
  h.lib.act(() => visible.set(true));
  assert.equal(h.list.querySelectorAll('.chat-entry').length, 101);
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.equal(said.length, 1);
});

test('a large backlog shows the latest messages first, then fills upward without losing focus or order', { skip: islandsSkip }, async t => {
  const h = await viewHarness();
  const frames = new Map();
  let next = 0;
  const old = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  t.after(() => Object.assign(globalThis, old));
  globalThis.requestAnimationFrame = cb => { frames.set(++next, cb); return next; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  h.add(START, ...lines(600), msg('dwight', LONG));
  const more = h.list.querySelector('button[data-toggle]');
  more.focus();
  assert.ok(h.items().length <= 128);
  assert.equal(h.items().at(-1).dataset.entry, h.entries.at(-1).id);
  const frameBefore = [...frames.keys()];
  h.add(...lines(1, 600));
  assert.deepEqual([...frames.keys()], frameBefore, 'a stream of updates cannot keep delaying the scheduled frame');
  for (let frame = 0; frame < 100 && frames.size; frame++) {
    const callbacks = [...frames.values()];
    frames.clear();
    h.lib.act(() => callbacks.forEach(cb => cb(performance.now())));
  }
  assert.deepEqual(h.items().map(x => x.dataset.entry), h.entries.map(x => x.id));
  assert.equal(h.scroller.scrollTop, h.scroller.bottom());
  assert.ok(active() === more);
  assert.equal(h.$('chat-view-jump').hidden, true);
});

test('an earlier run containing only work has no digest and still opens on request', { skip: islandsSkip }, async () => {
  const prior = { runId: 'earlier', id: 'tool', kind: 'activity', text: 'Read package.json' };
  const response = { runId: RUN, id: 'start', kind: 'request', text: 'What did it find?' };
  const entries = [prior, response];
  const h = await chatViewMount({
    currentRunId: () => RUN, getEntries: () => entries, loadRun: async () => ({ ok: true }),
  });
  h.view.render();
  assert.equal(h.list.querySelectorAll('.chat-entry').length, 1);
  h.list.querySelector('.chat-run-expand').click();
  await h.settle();
  assert.deepEqual(h.list.querySelectorAll('.chat-entry').map(x => x.dataset.entry), ['tool', 'start']);
});
