// One Messages tab with the inboxes folded under it, a view bar that names its icons, a New run drawer that asks for
// the request and keeps the rest in one fold, a Start that says why it cannot be pressed, and a no-sandbox
// acknowledgement that a chat gives once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startBlock, parseControl } from '../../visualizer/public/js/control.js';
import { TRUST_KEY, trustKey, parseTrusted, isTrusted, rememberTrust, forgetTrust, migrateChatTrust } from '../../visualizer/public/js/trust.js';
import { harness, CONTROL } from './fixtures/run-drawer.js';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');

test('messages: one tab, the inboxes that hold a message fold under the transcript', () => {
  // the activity panel is an island: two tabs, and the inboxes between the transcript and the composer
  const panel = readFileSync(new URL('../../visualizer/src/activity-panel/activity-panel.jsx', import.meta.url), 'utf8');
  assert.deepEqual([...panel.matchAll(/\{ name: '([a-z]+)', label: '[A-Za-z]+'/g)].map((m) => m[1]), ['events', 'chat']);
  assert.doesNotMatch(read('index.html') + panel, /mail-panel|tab-mail|Mailboxes/);
  assert.match(panel, /const Transcript = memo\(MessagesList\);/);
  assert.match(panel, /const InboxList = memo\(Inboxes\);/);
  assert.match(panel, /<Transcript store=\{stores\.chat\} active=\{messaging\} \/>\s*<InboxList store=\{stores\.dashboard\} active=\{messaging\} \/>\s*<SteerComposer/);
  const view = readFileSync(new URL('../../visualizer/src/dashboard/dashboard.jsx', import.meta.url), 'utf8');
  assert.match(view, /<summary>Inboxes <span className="tab-count" id="inbox-count">/);
  assert.match(view, /if \(!boxes\.length\) return null;/, 'no Inboxes without a message');
  const js = read('js/dashboard.js');
  assert.match(js, /const boxes = s\?\.runId \? ids\.filter\(\(id\) => s\.mailboxes\?\.\[id\]\) : \[\];/, 'an inbox nobody wrote to is not listed');
  assert.doesNotMatch(js, /mb-file|mb-meta', 'empty'/, 'no file path column, no empty rows');
});

test('sidebar and view bar: plain words for the one project, a horizontal toolbar, a tab bar on a phone', () => {
  const html = read('index.html');
  assert.match(readFileSync(new URL('../../visualizer/src/nav/sidebar.jsx', import.meta.url), 'utf8'), /\{s\.single && <Token id="nav-mode" label="One project" title="[^"]+" \/>\}/);
  assert.match(readFileSync(new URL('../../src/server/registry-router.js', import.meta.url), 'utf8'),
    /const title = !registry && runs\[0\]\?\.goal \? derivedChatTitle\(String\(runs\[0\]\.goal\)\) : chat\.title;/, 'the one chat is called what it was first asked');
  const css = read('styles.css');
  assert.match(css, /\.viewbar \{[^}]*flex: none; width: auto; height: 100%;/);
  assert.match(css, /\.bar-label \{ font-size: 0\.6875rem; line-height: 1; font-weight: 500; white-space: nowrap; \}/);
  const phone = css.slice(css.indexOf('/* a phone has no width to give to a column'));
  assert.match(phone, /^[^\n]*\n@media \(max-width: 600px\) \{\s*body \{ padding-bottom: 3\.5rem; \}[\s\S]*?\.viewbar \{\s*position: fixed; top: auto; right: 0; bottom: 0; left: 0; width: auto; height: 3\.5rem;[^}]*flex-direction: row;/);
  assert.match(css, /\.side \{ position: fixed; top: var\(--topbar-h\); right: 0; bottom: 0;/, 'the overlaid side panel spans the width below the toolbar');
});

test('Start says why it cannot be pressed', () => {
  const on = parseControl({ ...CONTROL });
  const block = (over) => startBlock({ control: on, mode: 'live', ...over });
  assert.equal(block({}), '');
  assert.equal(block({ control: parseControl({ ...CONTROL, run: { runId: 'r', pid: 1 } }) }), 'A run is in progress');
  assert.equal(block({ control: parseControl({ ...CONTROL, run: { runId: 'r', pid: 1 } }), target: true }), '', 'a chat made for the run is not held up by this one');
  assert.equal(block({ control: parseControl({ ...CONTROL, recoveryRequired: true }) }), 'Recovery required');
  assert.equal(block({ replaying: true }), 'Showing an earlier run: go back to live first');
  assert.equal(block({ control: parseControl(null) }), 'This server is read only: it does not start runs');
  assert.equal(block({ control: parseControl(null), mode: 'connecting' }), 'Connecting to the server');
  assert.equal(block({ mode: 'demo' }), 'The page shows a demo: no run can be started here');
  assert.equal(block({ mode: 'demo', submitting: true }), '', 'the button itself says Starting...');
});

test('New run: the request, Options in one closed fold with its choices in a line, and the reason beside Start', async (t) => {
  const h = harness();
  t.after(() => h.panel.setMode('demo'));
  await h.open();
  assert.equal(h.$('run-options').open, false);
  assert.equal(h.$('run-options-summary').textContent, 'Checks: Review + Security, then Tests · Scranton sandbox · up to 3 milestones at once');
  assert.equal(h.$('run-busy').hidden, true);
  assert.equal(h.$('run-submit').disabled, false);
  await h.sandbox(false);
  h.$('f-parallel').value = '1';
  await h.$('f-parallel').fire('input');
  assert.equal(h.$('run-options-summary').textContent, 'Checks: Review + Security, then Tests · Docker sandbox · one milestone at a time');
  // a mistake inside the fold opens it; one in the request does not
  await h.sandbox(true);
  h.$('f-request').value = '';
  await h.$('run-form').fire('submit');
  assert.equal(h.$('f-request').getAttribute('aria-invalid'), 'true');
  assert.equal(h.$('run-options').open, false);
  h.$('f-request').value = 'Build it';
  h.$('f-parallel').value = '99';
  await h.$('run-form').fire('submit');
  assert.equal(h.$('run-options').open, true);
  assert.equal(h.$('f-parallel').getAttribute('aria-invalid'), 'true');

  // the island draws the fold: the Options collapsible holds the workspace, the gates, execution, models and Advanced
  const view = readFileSync(new URL('../../visualizer/src/run/run-drawer.jsx', import.meta.url), 'utf8');
  const team = view.slice(view.indexOf('function Team('), view.indexOf('// ------------------------------------------------------------ pipeline'));
  const fold = team.slice(team.indexOf('id="run-options"'), team.indexOf('</Collapsible>'));
  for (const part of ['id="f-workspace"', '<Gates', '<Execution', '<Models', '<Advanced']) assert.ok(fold.includes(part), `${part} is an option`);
  assert.ok(!fold.includes('id="f-request"') && !fold.includes('id="f-trusted"'), 'the request and the acknowledgement are never folded away');
  assert.match(view, /\{s\.foot\.block && <Text type="supporting" id="run-busy" role="status">\{s\.foot\.block\}<\/Text>\}/);

  // a run that is going: Start is off, and the line beside it says so
  h.server.control = { ...CONTROL, run: { runId: 'r1', pid: 4, startedAt: '2026-11-16T10:00:00Z' } };
  await h.panel.refresh();
  assert.equal(h.$('run-submit').disabled, true);
  assert.deepEqual([h.$('run-busy').hidden, h.$('run-busy').textContent], [false, 'A run is in progress']);
});

test('trust: the list is bounded and tolerant, a chat is named by project and chat', () => {
  const map = new Map();
  const store = { get: (k) => map.get(k) ?? null, set: (k, v) => map.set(k, v) };
  assert.equal(trustKey({ project: 'core', chat: 'a' }), 'core/a');
  assert.equal(trustKey({ project: 'core' }), null, 'no chat on screen: nothing to remember');
  assert.equal(trustKey(null, { projects: false }), 'single');
  assert.deepEqual(parseTrusted('{"a":1}'), []);
  assert.deepEqual(parseTrusted('["a", 3, "", "a", "b"]'), ['a', 'b']);
  assert.equal(isTrusted(store, 'core/a'), false);
  rememberTrust(store, null);
  assert.equal(map.size, 0);
  rememberTrust(store, 'old/chat');
  migrateChatTrust(store, { project: 'old', chat: 'chat' }, 'pipeline');
  assert.equal(isTrusted(store, 'old/chat/team'), false);
  assert.equal(isTrusted(store, 'old/chat'), false);
  assert.equal(isTrusted(store, 'old/chat/pipeline'), true);
  forgetTrust(store, 'old/chat/pipeline');
  rememberTrust(store, 'core/a');
  rememberTrust(store, 'core/b');
  rememberTrust(store, 'core/a');
  assert.deepEqual(JSON.parse(map.get(TRUST_KEY)), ['core/b', 'core/a']);
  assert.deepEqual([isTrusted(store, 'core/a'), isTrusted(store, 'core/c'), isTrusted(store, null)], [true, false, false]);
  forgetTrust(store, 'core/a');
  assert.equal(isTrusted(store, 'core/a'), false);
  for (let i = 0; i < 250; i += 1) rememberTrust(store, `p/${i}`);
  assert.equal(parseTrusted(map.get(TRUST_KEY)).length, 200);
});

test('trust: asked once per chat - the chat that ran on the host has it ticked, another chat is asked', async (t) => {
  let key = 'core/a';
  // a panel that knows which chat is on screen
  const h = harness({ chatKey: () => key });
  const { panel } = h;
  t.after(() => panel.setMode('demo'));
  const open = async () => {
    panel.setMode('live');
    await h.tick();
    panel.openRun();
    await h.tick();
    h.$('f-request').value = 'Build it';
  };
  await open();
  // the trusted host is picked, never preselected
  await h.sandbox('host');
  h.$('f-trusted').checked = false;
  assert.equal(h.$('f-trust-row').hidden, false);
  assert.deepEqual([h.$('f-trusted').checked, h.$('f-trust-kept').hidden], [false, true], 'a chat that never ran asks');
  await h.$('run-form').fire('submit');
  assert.equal(h.posts.length, 0, 'and nothing starts without the answer');
  h.$('f-trusted').checked = true;
  await h.$('run-form').fire('submit');
  await h.tick();
  assert.equal(h.posts.length, 1);
  assert.deepEqual(JSON.parse(h.storage.map.get(TRUST_KEY)), ['core/a']);

  await open();
  assert.deepEqual([h.$('f-trusted').checked, h.$('f-trust-kept').hidden], [true, false], 'the same chat is not asked again');
  // Docker and back: still given; the follow-up composer starts with it as well
  await h.sandbox(false);
  assert.equal(h.$('f-trust-row').hidden, true);
  for (const m of ['scranton', 'docker']) h.$(`f-sandbox-${m}`).checked = false;
  h.$('f-sandbox-host').checked = true;
  await h.$('f-sandbox-host').fire('change');
  assert.equal(h.$('f-trusted').checked, true);
  h.$('run-dialog').close();
  h.$('f-trusted').checked = false;
  assert.deepEqual(await panel.startFollowUp('And the tests'), { ok: true });
  assert.equal(h.posts.at(-1).body.trustedHost, true);

  key = 'core/b';
  await open();
  assert.deepEqual([h.$('f-trusted').checked, h.$('f-trust-kept').hidden], [false, true], 'another chat asks for itself');
  // a chat made for the run (+ New chat) is new: it asks, and the chat the server made keeps the answer
  h.$('run-dialog').close();
  const sent = [];
  panel.openRun({ target: { title: 'New chat in Core', workspace: 'C:\\work\\core', project: 'core', start: async (body) => { sent.push(body); return { ok: true, status: 202, data: { pid: 3 }, chat: { project: 'core', chat: 'n1' } }; } } });
  await h.tick();
  assert.equal(h.$('f-trusted').checked, false);
  h.$('f-request').value = 'Another';
  h.$('f-trusted').checked = true;
  await h.$('run-form').fire('submit');
  await h.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(h.storage.map.get(TRUST_KEY)), ['core/a', 'core/n1/team']);
});

// ------------------------------------------------------------ findings 9 to 12
test('controls: 28px with a pointer, 40px where the screen is touched, 16px check boxes', () => {
  const css = read('styles.css');
  assert.match(css, /\.fold-toggle \{ flex: none; display: inline-grid; place-items: center; width: 1\.75rem; height: 1\.75rem;/);
  assert.match(css, /\.seg \{[^}]*height: 1\.75rem;/);
  // the sidebar's + and ... are Astryx icon buttons of the island (size sm), as the theme sizes them
  assert.match(css, /\.check input \{ width: 1rem; height: 1rem;/);
  const touch = css.match(/@media \(pointer: coarse\) \{[\s\S]*?\n\}/)[0];
  assert.match(touch, /\.fold-toggle, \.icon-btn \{ width: 2\.5rem; height: 2\.5rem; \}/);
  assert.match(touch, /\.seg, \.btn-small, \.tab, \.msg-more \{ min-height: 2\.5rem; \}/);
  assert.match(touch, /\.check input \{ width: 1\.25rem; height: 1\.25rem;/);
});

test('plan in Chat: the message names the milestones, the Plan panel holds the rest', async () => {
  // the brief is an island component (src/shared/plan.jsx): the count and the titles, no description, no criteria
  const plan = readFileSync(new URL('../../visualizer/src/shared/plan.jsx', import.meta.url), 'utf8');
  const brief = plan.slice(plan.indexOf('export function PlanBrief('));
  assert.match(brief, /`Plan (?:·|\\u00b7) \$\{items\.length\} \$\{unit\}\$\{items\.length === 1 \? '' : 's'\}`/);
  assert.doesNotMatch(brief, /description|criteria/);
  assert.match(read('js/main.js'), /plan: \{ brief: true, open: \(\) => side\.set\('plan', \{ focus: true \}\) \},/);
});

test('run panel: a run that is over says how it ended first; a run that is going has no outcome', async () => {
  const { reduceAll } = await import('../../visualizer/public/js/state.js');
  const { teamRunView, pipelineOutcome } = await import('../../visualizer/public/js/activity-model.js');
  let seq = 0;
  const ev = (type, rest = {}) => ({ v: 1, seq: ++seq, ts: `2026-11-16T01:10:${String(seq).padStart(2, '0')}Z`, runId: 'r1', type, ...rest });
  const events = [
    ev('run_started', { request: 'Create a website.' }),
    ev('plan_ready', { milestones: [{ id: 'm1', title: 'Site' }, { id: 'm2', title: 'Tests' }] }),
    ev('milestone_started', { milestoneId: 'm1', title: 'Site', index: 0, total: 2 }),
    ev('milestone_finished', { milestoneId: 'm1', status: 'passed' }),
  ];
  assert.equal(teamRunView({ state: reduceAll(events) }).outcome, null);
  const over = teamRunView({ state: reduceAll([...events, ev('run_finished', { status: 'aborted', summary: 'Interrupted by stop request' })]) }).outcome;
  assert.deepEqual(over, { label: 'Aborted', tone: 'bad', unit: 'Milestones', done: '1/2', duration: '4s' });
  assert.deepEqual(teamRunView({ state: reduceAll([...events, ev('run_finished', { status: 'success' })]) }).outcome.label, 'Succeeded');
  assert.deepEqual(pipelineOutcome({ status: { status: 'suspended' } }, { total: 3, counts: { done: 1 } }), { label: 'Suspended', tone: 'warn', unit: 'Steps', done: '1/3', duration: '' });
  assert.equal(pipelineOutcome({ status: { status: 'running' } }, null), null);

  // the rail is an island: outcome, access, agents, usage and board, in that order
  const view = readFileSync(new URL('../../visualizer/src/rail/rail.jsx', import.meta.url), 'utf8');
  const body = view.slice(view.indexOf('function Body('), view.indexOf('export function Rail('));
  assert.deepEqual([...body.matchAll(/<(Outcome|Access|Agents|Usage) |<Section id="rail-(board)"/g)].map((m) => (m[1] ?? m[2]).toLowerCase()), ['outcome', 'access', 'agents', 'usage', 'board']);
  assert.match(view, /<Section id="rail-outcome" title="Outcome">/);
  assert.match(view, /<button type="button" className="msg-more" id="rail-usage-more" aria-controls="rail-usage" aria-expanded=\{open\}/);
  assert.match(view, /const open = v\.live \|\| \(chart\.run === v\.runId && chart\.open\);/, 'the diagram of a run that is going is never folded; another run starts folded again');
  assert.match(read('styles.css'), /#rail-usage\[data-chart="closed"\] \.usage > :not\(\.usage-figs\) \{ display: none; \}/, 'the totals stay');
});

test('dates: a time stamp of another day carries its date in the event log, the inboxes and the messages', () => {
  for (const file of ['js/log.js', 'js/dashboard.js', 'js/chat-panel.js', '../src/pipeline/pipeline-view.jsx']) {
    const js = read(file);
    assert.match(js, /formatWhen\(/, file);
    assert.doesNotMatch(js, /formatClock/, file);
  }
  assert.match(read('styles.css'), /\.log\[data-dated="true"\] \{ --c-time: calc\(16ch \+ 1\.75rem\); \}/, 'the time column makes room for the date');
});
