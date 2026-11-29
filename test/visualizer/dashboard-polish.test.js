// The dashboard's chrome after the polish pass: one look for a status wherever it is shown, an agent card whose
// meta line is never cut, a chat header that says its names in full on hover, and the style rules behind the
// scrollbars, the event filter and the event log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statusTone } from '../../visualizer/public/js/status-tone.js';
import { createDashboard } from '../../visualizer/public/js/dashboard.js';
import { createThread } from '../../visualizer/public/js/thread.js';
import { chatHeadProbe } from './fixtures/chat-head-probe.js';
import { createScope, parseProjects } from '../../visualizer/public/js/scope.js';
import { reduceAll } from '../../visualizer/public/js/state.js';
import { installDom } from './fixtures/fake-dom.js';
import { installTree, TreeEl } from './fixtures/tree-dom.js';
import { dashboardProbe } from './fixtures/dashboard-probe.js';
import { islandsSkip } from './fixtures/islands.js';
import { flowMount } from './fixtures/flow.js';
import { lanesMount } from './fixtures/flow.js';

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');
const css = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
const rule = (selector) => {
  const found = rules.find((r) => r.selector === selector);
  assert.ok(found, `no rule for ${selector}`);
  return found.body;
};

// a run whose planner has finished and whose developer works in a lane of its own
function run(extra = []) {
  let seq = 0;
  const e = (type, fields = {}) => ({ v: 1, seq: ++seq, ts: `2026-11-24T10:00:${String(seq).padStart(2, '0')}Z`, runId: 'r1', type, ...fields });
  return reduceAll([
    e('run_started', { request: 'Build', workspace: 'C:\\w' }),
    e('instance_started', { agent: 'michael', instanceId: 'michael', milestoneId: 'plan' }),
    e('agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'read', detail: 'docs/a/very/long/path/to/the/architecture-notes.md' }),
    e('agent_finished', { agent: 'michael', instanceId: 'michael', keyword: 'PLAN_READY', exitCode: 0, durationMs: 1000, usage: { input: 1200, output: 300, cost: 0.02 } }),
    e('plan_ready', { milestones: [{ id: 'm1', title: 'Site' }] }),
    e('milestone_started', { milestoneId: 'm1', title: 'Site', index: 0, total: 1 }),
    e('instance_started', { agent: 'dwight', instanceId: 'dwight-m1', milestoneId: 'm1' }),
    e('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'working', activity: 'Writing index.html' }),
    ...extra.map(([type, fields]) => e(type, fields)),
  ]);
}

test('status tones: one tone per status, as the brief of the pass names them', () => {
  const tones = (words) => [...new Set(words.map(statusTone))];
  assert.deepEqual(tones(['done', 'passed', 'succeeded', 'finished']), ['ok']);
  assert.deepEqual(tones(['starting', 'thinking', 'working', 'running', 'planning']), ['run']);
  assert.deepEqual(tones(['waiting', 'paused', 'blocked', 'stopped', 'cancelled', 'rejected', 'interrupted']), ['warn']);
  assert.deepEqual(tones(['failed', 'error', 'aborted', 'exited']), ['bad']);
  assert.deepEqual(tones(['idle', 'pending', 'to do', 'unused', undefined, 'something new']), ['quiet'], 'a status that says nothing yet has no tone');
  for (const tone of ['ok', 'run', 'warn', 'bad']) {
    const body = rule(`.badge[data-tone="${tone}"]`);
    assert.match(body, new RegExp(`background: var\\(--${tone}-bg\\); border-color: var\\(--${tone}-line\\); color: var\\(--${tone}\\);`), `${tone} is built from its three tokens`);
  }
});

test('agent cards: the status is a badge with the tone of its word, set on the node that is kept', { skip: islandsSkip }, async () => {
  const { root, pipeline } = await flowMount({ text: 'node' });
  const card = (id) => root.querySelector(`[data-node="${id}"]`);
  const status = (id) => card(id).querySelector('.status');
  pipeline.render(null);
  assert.deepEqual([status('michael').className, status('michael').dataset.tone, status('michael').textContent], ['badge status', 'quiet', '○idle']);
  const before = status('dwight');
  pipeline.render(run());
  assert.equal(status('dwight'), before, 'the badge is updated in place');
  assert.deepEqual([status('dwight').dataset.tone, status('dwight').querySelector('.status-word').textContent], ['run', 'working']);
  pipeline.render(run([['run_finished', { status: 'success' }]]));
  assert.deepEqual([status('michael').dataset.tone, status('michael').querySelector('.status-word').textContent], ['ok', 'done']);
  pipeline.render(run([['agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'error', activity: 'Failed: tests' }]]));
  assert.equal(status('dwight').dataset.tone, 'bad');
  pipeline.render(run([['agent_status', { agent: 'dwight', instanceId: 'dwight-m1', status: 'blocked', activity: 'Blocked: no access' }]]));
  assert.equal(status('dwight').dataset.tone, 'warn', 'blocked waits on someone');
});

test('agent cards: the meta line is labelled parts that wrap; closed it leaves the last tool to the opened list', { skip: islandsSkip }, async () => {
  const { root, pipeline } = await flowMount({ text: 'node' });
  pipeline.render(run());
  const card = root.querySelector('[data-node="michael"]');
  const meta = card.querySelector('.agent-meta');
  assert.equal(meta.tagName, 'SUMMARY');
  assert.equal(meta.className, 'agent-meta', 'the line is set in the interface face; a keyword and a tool are mono by their own rule');
  const parts = meta.children.map((part) => [part.className, part.querySelector('.meta-label').textContent, part.querySelector('.meta-value').textContent]);
  assert.deepEqual(parts, [
    ['fact-keyword', 'Keyword ', 'PLAN_READY'],
    ['fact-tool', 'Last tool ', 'read docs/a/very/long/path/to/the/architecture-notes.md'],
    ['agent-totals', 'Totals ', '1 run\u00a0· 1.5k tok\u00a0· $0.020'],
  ]);
  assert.deepEqual(meta.querySelector('.agent-totals').querySelector('.meta-value').children.map((n) => n.textContent), ['1 run', '1.5k tok', '$0.020'], 'each figure is one piece');
  assert.deepEqual([card.querySelector('h3').title, card.querySelector('.role').title], ['Planner: Breaks the request into milestones, judges progress when a milestone fails and, in a chat, writes the final reply.', card.querySelector('.role').textContent.replace('\u00a0', ' ')], 'what the agent does in full, and the role line in plain spaces, are a hover away');

  // drawn again only when it says something else: an opened line keeps its nodes, and so a selection in it
  const tool = () => meta.querySelector('.fact-tool').querySelector('.meta-value');
  const value = tool();
  card.querySelector('.agent-more').open = true;
  pipeline.render(run());
  assert.equal(tool(), value);
  assert.equal(card.querySelector('.agent-more').open, true);
  pipeline.render(run([['agent_tool', { agent: 'michael', instanceId: 'michael', tool: 'grep', detail: 'TODO' }]]));
  assert.equal(tool().textContent, 'grep TODO');

  // closed: whole parts that wrap, never one line cut with an ellipsis
  const line = rule('.agent-meta');
  assert.match(line, /display: flex;\s*flex-wrap: wrap;/);
  assert.doesNotMatch(line, /nowrap|ellipsis|overflow: hidden/);
  assert.match(rule('.agent-meta > span'), /min-width: 0; overflow-wrap: break-word;/);
  assert.match(rule('.agent-more:not([open]) .fact-tool'), /display: none/);
  assert.match(rule('.agent-totals .meta-value > span'), /white-space: nowrap/);
  // opened: label and value side by side, the value under its label when the card is narrow
  assert.match(rule('.agent-more[open] .agent-meta > span:not(:empty)'), /display: flex; flex-wrap: wrap;/);
  assert.match(rule('.agent-more[open] .meta-value'), /flex: 1 1 7rem; min-width: 0;/);
});

test('lanes and board cards: the state is the same badge, toned by the status and by the column', { skip: islandsSkip }, async () => {
  const { list, lanes } = await lanesMount({ text: 'node' });
  lanes.render(run());
  const states = list.querySelectorAll('.lane-state').map((n) => [n.className, n.textContent, n.dataset.tone]);
  assert.deepEqual(states, [['badge lane-state', 'idle', 'quiet'], ['badge lane-state', 'working', 'run']]);

  // the card badges and their tones: activity-island.test.js
  // no loose coloured text is left beside the badge
  assert.doesNotMatch(css, /\.card-state \{[^}]*color:|\.lane-state \{[^}]*color:|\.card\[data-loud="true"\] \.card-state/);
});

test('run line: the state pill is a status badge and follows the run', () => {
  const page$ = installTree();
  const dashboard = createDashboard();
  const $ = dashboardProbe(dashboard, page$);
  const tone = (state) => {
    dashboard.render(state);
    return [$('run-status').dataset.status, $('run-status').dataset.tone];
  };
  assert.deepEqual(tone(null), ['idle', 'quiet']);
  assert.deepEqual(tone(run()), ['running', 'run']);
  assert.deepEqual(tone(run([['hitl_request', { milestoneId: 'm1', reason: 'Why', options: ['retry'] }]])), ['paused', 'warn']);
  assert.deepEqual(tone(run([['run_finished', { status: 'success' }]])), ['finished', 'ok']);
  assert.deepEqual(tone(run([['run_finished', { status: 'aborted' }]])), ['aborted', 'bad']);
  assert.match(readFileSync(new URL('../../visualizer/src/dashboard/dashboard.jsx', import.meta.url), 'utf8'), /<span className="pill badge" id="run-status" data-status=\{s\.pill\.status\} data-tone=\{s\.pill\.tone\}/);
});

test('chat header: the title and the project carry their full text, and the title takes two lines before it is cut', () => {
  const page$ = installDom();
  globalThis.fetch = async () => { throw new Error('network'); };
  const long = 'Rework the onboarding flow so that a new user reaches a first passing run without reading the documentation';
  const doc = parseProjects({ mode: 'registry', projects: [{ id: 'core', name: 'A project with a long name', workspace: 'C:\\code\\core', chats: [{ id: 'a', title: long, status: 'done', runs: 1 }] }] });
  const thread = createThread({
    scope: createScope({ project: 'core', chat: 'a' }),
    nav: { doc: () => doc, refresh() {}, newChat() {}, newProject() {}, rename() {} },
    control: { snapshot: () => ({ control: { enabled: true }, mode: 'live', gates: { alive: false, recovery: false } }), openRun() {}, startFollowUp: async () => ({ ok: true }) },
    onReplay() {},
  });
  const $ = chatHeadProbe(thread.head, page$);
  thread.activate();
  assert.deepEqual([$('thread-title').textContent, $('thread-title').title], [long, long]);
  assert.deepEqual([$('thread-project').textContent, $('thread-project').title], ['A project with a long name', 'A project with a long name\nC:\\code\\core']);
  // the sidebar's chat links say theirs as well
  assert.match(readFileSync(new URL('../../visualizer/src/nav/sidebar.jsx', import.meta.url), 'utf8'), /title=\{`\$\{c\.title\} · \$\{c\.label\}/);

  // the chat header island: the title gives way and takes two lines at most, the project is not cut while the title
  // can give way, the picker takes what it needs
  const head = readFileSync(new URL('../../visualizer/src/thread/chat-head.jsx', import.meta.url), 'utf8');
  assert.match(head, /const CLAMP = \{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden', overflowWrap: 'anywhere', minWidth: 0, flex: '0 1 auto' \};/);
  assert.match(head, /id="thread-project" title=\{name\.projectTitle\} maxLines=\{1\} style=\{\{ flex: '0 0 auto', maxWidth: '50%' \}\}/);
  assert.match(head, /<div id="thread-runs" title=\{picker\.title\} style=\{\{ flex: '0 1 20rem', minWidth: '12rem' \}\}>/);
});

test('scrollbars: the webkit parts without buttons, the standard properties only where the parts are unknown', () => {
  assert.match(rule('::-webkit-scrollbar'), /width: 0\.625rem; height: 0\.625rem;/);
  assert.match(rule('::-webkit-scrollbar-button'), /display: none;/);
  assert.match(rule('::-webkit-scrollbar-thumb'), /background: var\(--scroll-thumb\);/);
  // Chromium drops the parts for an element whose scrollbar-width or scrollbar-color is not auto
  const source = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const guarded = source.match(/@supports not selector\(::-webkit-scrollbar\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(guarded, /\* \{ scrollbar-width: thin; \}\s*html \{ scrollbar-color: var\(--scroll-thumb\) transparent; \}/);
  const unguarded = source.replace(guarded, '');
  assert.doesNotMatch(unguarded, /scrollbar-(?:width|color):/, 'no standard property outside the Firefox branch, including higher contrast');
  const contrast = source.slice(source.indexOf('@media (prefers-contrast: more)'));
  assert.match(contrast, /:root \{ --scroll-thumb: var\(--text-4\); \}/, 'contrast changes the thumb token, not the rendering engine');
  assert.doesNotMatch(source, /scrollbar-[^;]*!important/, 'no override guard is needed');
});

test('activity panel: the filter wraps instead of scrolling, the log keeps its header and its cells their padding', () => {
  const filter = rule('.segmented');
  assert.match(filter, /flex-wrap: wrap;/);
  assert.doesNotMatch(filter, /overflow/);
  assert.match(rule('.log thead th'), /position: sticky;\s*top: 0;/);
  assert.match(rule('.log td'), /padding: var\(--s2\) var\(--s3\);/);
  const table = rule('.log');
  assert.match(table, /--c-source: calc\(15ch \+ 1\.5rem\);/, 'an instance like "Developer · m12" fits the Source column');
  // narrow: the Detail heading is laid out like the detail cell, not hidden in one pixel
  const narrow = css.slice(css.indexOf('@container (max-width: 34.9rem)'), css.indexOf('.log[data-filter="main"] tbody tr[data-cat="ticks"]'));
  assert.match(narrow, /\.log thead \{ position: sticky; top: 0;/);
  assert.match(narrow, /\.log thead th:last-child \{ grid-column: 1 \/ -1;/);
  assert.doesNotMatch(narrow, /width: 1px|clip:/);
  // a tab change fades, and only for a reader who has not asked for less motion
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.tabpanel \{ animation: tab-in var\(--dur\) var\(--ease-out\); \}\s*\}/);
  assert.equal(css.split('animation: tab-in').length, 2, 'nowhere else');
});
