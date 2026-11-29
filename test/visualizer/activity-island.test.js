// The board and the usage display as the islands draw them (visualizer/src/shared/board.jsx and usage-chart.jsx),
// from the run views activity-model.js derives: the dashboard, the pipeline view, the board sheet and the run rail
// all use these two. Asserts compare text and booleans, never happy-dom nodes (a failing one would print the tree).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { reduce, reduceAll } from '../../visualizer/public/js/state.js';
import { teamRunView, NO_REASONING } from '../../visualizer/public/js/activity-model.js';
import { tailIsLong } from '../../visualizer/public/js/agent-live.js';
import { readFileSync } from 'node:fs';
import { attemptText, GATE_MARK, cardTone } from '../../visualizer/public/js/board.js';
import { islandsSkip, loadIsland, host, assertSameNode } from './fixtures/islands.js';

const RUN = 'run-live';
const T0 = Date.UTC(2026, 10, 12, 9, 0, 0);
const EVIL = '<img src=x onerror=alert(1)> <script>alert(2)</script>';

function journal() {
  let seq = 0;
  return (type, fields = {}) => ({ v: 1, seq: ++seq, ts: new Date(T0 + seq * 1000).toISOString(), runId: RUN, type, ...fields });
}

// a run with a planner that waits, a developer editing a file and a reviewer thinking
function run() {
  const e = journal();
  const state = reduceAll([
    e('run_started', { request: 'Build it', workspace: 'C:\\ws', execution: { workflow: { gates: [['oscar'], ['angela']] } } }),
    e('plan_ready', { milestones: [{ id: 'm1', title: 'Storage', acceptanceCriteria: ['todos persist'] }, { id: 'm2', title: EVIL, dependsOn: ['m1'] }] }),
    e('instance_started', { instanceId: 'michael', agent: 'michael', milestoneId: null }),
    e('agent_status', { agent: 'michael', instanceId: 'michael', status: 'waiting', activity: 'Overseeing' }),
    e('milestone_started', { milestoneId: 'm1', title: 'Storage', index: 0, total: 2 }),
    e('instance_started', { instanceId: 'dwight-m1', agent: 'dwight', milestoneId: 'm1' }),
    e('agent_status', { agent: 'dwight', instanceId: 'dwight-m1', milestoneId: 'm1', status: 'working', activity: 'Working...' }),
    e('agent_usage', { agent: 'dwight', instanceId: 'dwight-m1', usage: { input: 900, output: 100, cost: 0.01 } }),
    e('agent_tool', { agent: 'dwight', instanceId: 'dwight-m1', tool: 'read', detail: 'README.md', targetFile: 'README.md' }),
    e('agent_tool', { agent: 'dwight', instanceId: 'dwight-m1', tool: 'edit', detail: 'src/cli.js', targetFile: 'src/cli.js' }),
  ]);
  return { e, state };
}

const texts = (nodes) => [...nodes].map((n) => n.textContent);
const settle = () => sleep(20);

// renders one component in a fresh host; draw(props) renders it again with other props
async function place(entry, name, props, id = 'place') {
  const lib = await loadIsland(entry);
  const el = host(id);
  let root;
  await lib.act(async () => { root = lib.mountIsland(el, lib.h(lib[name], props)); await settle(); });
  const draw = (next) => lib.act(async () => { root.render(lib.h(lib[name], next)); await settle(); });
  const act = (fn) => lib.act(async () => { await fn(); await settle(); });
  return { el, draw, act };
}

// ------------------------------------------------------------ the board

test('board: five labelled columns; a card says id, title, state, who works on it, the cycle and the gates', { skip: islandsSkip }, async () => {
  const { e, state } = run();
  const { el, draw } = await place('shared/board.jsx', 'Board', { b: teamRunView({ state }).board, name: 'board' });
  const cols = [...el.querySelectorAll('.board-col')];
  assert.deepEqual(cols.map((c) => [c.dataset.column, c.querySelector('h3').textContent, c.querySelector('.board-count').textContent, c.dataset.empty]), [
    ['todo', 'To do', '1', 'false'], ['in_progress', 'In progress', '1', 'false'], ['in_review', 'In review', '0', 'true'], ['blocked', 'Blocked', '0', 'true'], ['done', 'Done', '0', 'true'],
  ]);
  for (const c of cols) assert.equal(c.getAttribute('aria-labelledby'), c.querySelector('h3').id, 'each column is a labelled region');
  const cardIn = (column) => el.querySelector(`.board-col[data-column="${column}"] .card`);
  const card = cardIn('in_progress');
  assert.deepEqual([card.querySelector('.card-id').textContent, card.querySelector('.card-title').textContent, card.querySelector('.card-state').textContent, card.dataset.loud], ['m1', 'Storage', 'in progress', 'false']);
  assert.deepEqual([...card.querySelector('.card-agents').children].map((li) => texts(li.children)), [['●', 'Developer', 'Editing src/cli.js']]);
  assert.equal(card.querySelector('.card-attempt').textContent, 'cycle 1');
  assert.deepEqual([...card.querySelectorAll('.card-gate')].map((g) => [g.dataset.result, g.textContent, g.title]), [['pending', '○ Reviewer not run yet', 'Code Reviewer: not run yet'], ['pending', '○ QA not run yet', 'QA Tester: not run yet']]);
  assert.equal(card.querySelector('summary').textContent, '1 acceptance criterion');
  const todo = cardIn('todo');
  assert.deepEqual([todo.querySelector('.card-state').textContent, todo.querySelector('.card-note').textContent], ['waiting', 'waiting on m1']);
  assert.equal(todo.querySelector('.card-foot') === null, true, 'nothing about cycles or gates before it started');
  assert.equal(todo.querySelector('.card-title').textContent, EVIL, 'a hostile title is text');
  assert.equal(el.querySelectorAll('img, script, a').length, 0);

  // the cycle fails and the breaker trips: the card moves, inverted, with its count and the gate's glyph
  const s = [
    ['agent_finished', { agent: 'dwight', instanceId: 'dwight-m1', milestoneId: 'm1', cycle: 1, keyword: 'TASK_COMPLETE', exitCode: 0, durationMs: 1 }],
    ['gate_result', { agent: 'oscar', milestoneId: 'm1', cycle: 1, stage: 0, result: 'failed', keyword: 'CHANGES_REQUESTED' }],
    ['cycle_result', { milestoneId: 'm1', cycle: 1, result: 'failed', failedCycles: 1, reason: 'Oscar requested changes' }],
    ['circuit_breaker', { state: 'tripped', failedCycles: 1, maxFailedCycles: 1 }],
    ['hitl_request', { milestoneId: 'm1', reason: 'One cycle failed.', options: ['retry'] }],
  ].reduce((st, [type, f]) => reduce(st, e(type, f)), state);
  await draw({ b: teamRunView({ state: s }).board, name: 'board' });
  assert.equal(cardIn('in_progress') === null, true);
  const blocked = cardIn('blocked');
  assert.deepEqual([blocked.dataset.loud, blocked.querySelector('.card-state').textContent, blocked.querySelector('.card-attempt').textContent], ['true', 'breaker tripped', 'cycle 1 · 1 failed']);
  assert.equal(blocked.querySelector('.card-reason').textContent, 'last failure Oscar requested changes');
  assert.deepEqual(texts(blocked.querySelectorAll('.card-gate')), ['✕ Reviewer failed', '○ QA not run yet']);
  const notice = el.querySelector('.board-notice');
  assert.deepEqual([notice.textContent, notice.dataset.loud, notice.getAttribute('role'), notice.getAttribute('aria-live')], ['Waiting for your answer: One cycle failed.', 'true', 'status', 'polite']);
  assert.deepEqual([GATE_MARK.passed, GATE_MARK.failed, GATE_MARK.blocked, GATE_MARK.running, GATE_MARK.pending], ['✓', '✕', '■', '◐', '○'], 'the glyphs the lanes use');
  assert.deepEqual([attemptText({ attempt: 0, failed: 0 }, 'milestone'), attemptText({ attempt: 2, failed: 1 }, 'step'), attemptText({ attempt: 3, failed: 0 }, 'milestone')], ['', 'attempt 2 · 1 failed', 'cycle 3']);
});

test('board: a card stays the same node; an open disclosure stays open and keeps the focus; empty and noted boards', { skip: islandsSkip }, async () => {
  const { e, state } = run();
  const { el, draw, act } = await place('shared/board.jsx', 'Board', { b: teamRunView({ state }).board, name: 'board' });
  const cardIn = (column) => el.querySelector(`.board-col[data-column="${column}"] .card`);
  const m1 = cardIn('in_progress');
  await act(() => { const d = m1.querySelector('details'); d.open = true; d.dispatchEvent(new Event('toggle')); m1.querySelector('summary').focus(); });

  // the developer runs another tool: the card says so, in the same node, with its disclosure open and focused
  const next = reduce(state, e('agent_tool', { agent: 'dwight', instanceId: 'dwight-m1', tool: 'bash', detail: 'node --test', command: 'node --test' }));
  await draw({ b: teamRunView({ state: next }).board, name: 'board' });
  const again = cardIn('in_progress');
  assertSameNode(again, m1, 'the card is updated in place');
  assert.equal(again.querySelector('.card-line').textContent, 'Running node --test');
  assert.equal(again.querySelector('details').open, true, 'the disclosure the reader opened is still open');
  assertSameNode(document.activeElement, again.querySelector('summary'), 'and the focus stays on it');

  // an empty board says why, instead of five empty columns
  await draw({ b: teamRunView({ state: reduceAll([journal()('run_started', { request: 'x' })]) }).board, name: 'board' });
  assert.deepEqual([el.querySelector('.board-empty')?.textContent, el.querySelector('.board-cols') === null], ['Waiting for the plan...', true]);
  // one quiet note for derived pipeline steps, on the board and not on a card
  await draw({ b: { kind: 'step', columns: [], total: 1, counts: {}, notice: null, note: 'Step states are approximate for this run.', empty: '' }, name: 'board' });
  assert.equal(el.querySelector('.board-note')?.textContent, 'Step states are approximate for this run.');
});

test('board: the state of a card is a status badge, its tone from its column, a failure bad in any column', { skip: islandsSkip }, async () => {
  const card = (column, state) => ({ id: `${column}-${state}`, title: 'T', column, state, loud: column === 'blocked', note: '', reason: '', check: null, agents: [], gates: [], attempt: 0, failed: 0, criteria: [], description: '' });
  const cards = [card('todo', 'waiting'), card('in_progress', 'in progress'), card('in_review', 'in review'), card('blocked', 'needs you'), card('blocked', 'failed'), card('in_progress', 'lane failed'), card('done', 'done')];
  assert.deepEqual(cards.map(cardTone), ['quiet', 'run', 'run', 'warn', 'bad', 'bad', 'ok']);
  const b = { kind: 'milestone', notice: null, note: '', empty: '', columns: ['todo', 'in_progress', 'in_review', 'blocked', 'done'].map((id) => ({ id, cards: cards.filter((c) => c.column === id).slice(0, 1) })) };
  const { el } = await place('shared/board.jsx', 'Board', { b });
  assert.deepEqual([...el.querySelectorAll('.card-state')].map((n) => [n.className, n.textContent, n.dataset.tone]), [
    ['badge card-state', 'waiting', 'quiet'], ['badge card-state', 'in progress', 'run'], ['badge card-state', 'in review', 'run'],
    ['badge card-state', 'needs you', 'warn'], ['badge card-state', 'done', 'ok'],
  ]);
});

// ------------------------------------------------------------ cost and usage

const usageOf = () => {
  const { e, state } = run();
  const s = [
    ['agent_usage', { agent: 'dwight', instanceId: 'dwight-m1', usage: { input: 1900, output: 100, cost: 0.02 } }],
    ['agent_usage', { agent: 'angela', instanceId: 'angela-m1', usage: { input: 400, output: 100, cost: 0.005 } }],
  ].reduce((st, [type, f]) => reduce(st, e(type, f)), state);
  return { e, s };
};
const parts = (el) => ({ chart: el.querySelector('.chart'), readout: el.querySelector('.chart-readout'), svg: el.querySelector('.chart svg') });

test('usage: the run\'s cost and tokens as figures, the diagram as SVG built in code, and a real empty state', { skip: islandsSkip }, async () => {
  const empty = teamRunView({ state: reduceAll([journal()('run_started', { request: 'x' })]) }).usage;
  const { el, draw } = await place('shared/usage-chart.jsx', 'UsageChart', { usage: empty, live: true, table: true, id: 'u' });
  let { chart } = parts(el);
  assert.deepEqual([chart.dataset.empty, el.querySelector('.chart-empty')?.textContent], ['true', 'No usage yet. The diagram starts with the first model call.']);
  assert.equal(el.querySelectorAll('.chart svg path').length, 0);
  assert.equal(el.querySelector('.chart-data') === null, true, 'no table of an empty diagram');
  assert.equal(el.querySelector('.usage-value').textContent, '$0.00', 'the figures are there from the start');
  assert.match(chart.getAttribute('aria-label') ?? '', /nothing to show yet/);

  const { s } = usageOf();
  await draw({ usage: teamRunView({ state: s, runs: [{ runId: 'r-old', usage: { tokens: 1000, cost: 0.1 } }] }).usage, live: false, table: true, id: 'u' });
  const figs = [...el.querySelectorAll('.usage-fig')];
  assert.deepEqual(figs.map((f) => [f.querySelector('dt').textContent, f.querySelector('.usage-value').textContent, f.querySelector('.usage-tokens').textContent, f.querySelector('.usage-sub').textContent, f.hidden]), [
    ['This run', '$0.035', '3.5k tokens', 'in 3.2k · out 300 · 3 model calls', false],
    ['This chat', '$0.135', '4.5k tokens', '2 runs', false],
  ]);
  assert.equal(figs[0].querySelector('.usage-est') === null, true, 'a reported cost is not marked');

  ({ chart } = parts(el));
  const { svg, readout } = parts(el);
  assert.deepEqual([svg.getAttribute('aria-hidden'), svg.getAttribute('viewBox'), chart.dataset.empty], ['true', '0 0 320 150', 'false']);
  assert.deepEqual([...svg.querySelectorAll('path')].map((p) => [p.getAttribute('class'), p.getAttribute('data-band')]), [['chart-band', 'dwight'], ['chart-band', 'angela'], ['chart-total', null]], 'the agents stacked, the total drawn last, on top');
  assert.ok(svg.querySelectorAll('line').length >= 3, 'a grid');
  assert.ok([...svg.querySelectorAll('text')].every((t) => t.textContent), 'labelled ticks');
  assert.equal(readout.textContent, 'Latest: $0.035 after 4s');
  assert.equal(readout.getAttribute('aria-live'), 'off', 'the diagram redraws as the run goes: not a live region');
  assert.equal(chart.getAttribute('aria-label'), 'Cumulative cost over 4s: $0.035 (Developer $0.030, QA $0.005). Arrow keys read the points.');
  assert.deepEqual([chart.tabIndex, chart.getAttribute('role'), chart.getAttribute('aria-describedby')], [0, 'group', readout.id]);

  // the table every agent has a row in: calls, tokens, cost, share
  const table = el.querySelector('table.usage-table');
  assert.deepEqual(texts(table.querySelectorAll('thead th')), ['Agent', 'Calls', 'Tokens', 'Cost', 'Cost share']);
  assert.deepEqual([...table.querySelector('tbody').children].map((tr) => texts(tr.children)), [['Developer', '2', '3.0k', '$0.030', '86%'], ['QA', '1', '500', '$0.005', '14%']]);
  assert.deepEqual([...table.querySelectorAll('tbody .chart-swatch')].map((x) => x.dataset.tone), ['0', '1'], 'the swatch of its band');
  // the diagram as a table, for whoever cannot use the picture
  const data = el.querySelector('.chart-data');
  assert.equal(data.querySelector('summary').textContent, 'Diagram as a table');
  assert.deepEqual(texts(data.querySelectorAll('thead th')), ['Elapsed', 'Total', 'Developer', 'QA']);
  assert.deepEqual(texts([...data.querySelector('tbody').children].at(-1).children), ['4s', '$0.035', '$0.030', '$0.005']);
});

test('usage: the diagram is read with the pointer and with the keys, and switches to tokens', { skip: islandsSkip }, async () => {
  const { e, s } = usageOf();
  const { el, draw, act } = await place('shared/usage-chart.jsx', 'UsageChart', { usage: teamRunView({ state: s }).usage, id: 'u' });
  const { chart, readout } = parts(el);
  const spoken = el.querySelector('p[role="status"]');
  assert.deepEqual([spoken.getAttribute('aria-live'), spoken.className, spoken.textContent], ['polite', 'sr-only', '']);
  const pressed = () => [...el.querySelectorAll('button[data-metric]')].map((b) => [b.textContent, b.getAttribute('aria-pressed'), b.type]);
  assert.deepEqual(pressed(), [['Cost', 'true', 'button'], ['Tokens', 'false', 'button']]);
  const key = async (k) => {
    const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    await act(() => chart.dispatchEvent(ev));
    return ev.defaultPrevented;
  };
  const last = () => el.querySelector('.chart svg').lastElementChild?.getAttribute('class');

  // keys: the newest point first, then back and forth; each point is shown and said once
  await key('ArrowLeft');
  assert.equal(readout.textContent, '3s · $0.030 total · Developer $0.030');
  assert.equal(spoken.textContent, readout.textContent, 'what the keys reach is announced politely');
  assert.equal(last(), 'chart-cursor', 'a marker on the point');
  await key('Home');
  assert.equal(readout.textContent, '0s · $0.010 total · Developer $0.010');
  await key('ArrowLeft');
  assert.equal(readout.textContent, '0s · $0.010 total · Developer $0.010', 'it stops at the first point');
  await key('End');
  assert.equal(readout.textContent, '4s · $0.035 total · Developer $0.030 · QA $0.005');
  assert.deepEqual([await key('ArrowRight'), await key('Tab')], [true, false], 'only the keys it uses are taken');
  await key('Escape');
  assert.equal(readout.textContent, 'Latest: $0.035 after 4s');
  assert.notEqual(last(), 'chart-cursor');

  // the pointer: the value under it is that of the last call before it, and nothing new is announced
  el.querySelector('.chart svg').getBoundingClientRect = () => ({ left: 100, width: 640 });
  const said = spoken.textContent;
  await act(() => chart.dispatchEvent(new PointerEvent('pointermove', { clientX: 100 + 640 * 0.9, bubbles: true })));
  assert.match(readout.textContent, /^3s · \$0\.030 total/);
  assert.equal(spoken.textContent, said);
  await act(() => chart.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })));
  assert.equal(readout.textContent, 'Latest: $0.035 after 4s');

  // tokens instead of cost: the same component, another series
  await act(() => el.querySelectorAll('button[data-metric]')[1].click());
  assert.deepEqual(pressed().map((p) => p[1]), ['false', 'true']);
  assert.equal(readout.textContent, 'Latest: 3.5k after 4s');
  assert.match(chart.getAttribute('aria-label'), /^Cumulative tokens over 4s: 3\.5k \(Developer 3\.0k, QA 500\)/);
  // the choice holds when the next figures come in
  await draw({ usage: teamRunView({ state: reduce(s, e('agent_usage', { agent: 'dwight', instanceId: 'dwight-m1', usage: { input: 500, output: 0, cost: 0.001 } })) }).usage, id: 'u' });
  assert.equal(readout.textContent, 'Latest: 4.0k after 5s');
});

test('usage: an estimated cost is marked, and a run without cost per call draws tokens and says why cost is empty', { skip: islandsSkip }, async () => {
  const usage = {
    run: { cost: 0.031, tokens: 14200, input: 12400, output: 1800, calls: 4, estimated: true }, hasCost: true, costSeries: false, chat: null,
    agents: [{ id: 'planner', name: 'Planner', calls: 1, tokens: 10000, input: 9000, output: 1000, cost: 0, share: 1 }],
    series: [{ at: T0 + 5000, tokens: 10000, cost: null, by: { planner: { tokens: 10000, cost: null } } }], startedAt: T0,
  };
  const { el, act } = await place('shared/usage-chart.jsx', 'UsageChart', { usage, id: 'u' });
  const fig = el.querySelector('.usage-fig');
  assert.deepEqual([fig.querySelector('.usage-value').textContent, fig.querySelector('.usage-est')?.textContent], ['~$0.031', 'estimated']);
  assert.ok(fig.querySelector('.usage-est').title, 'and it says what estimated means');
  assert.equal(el.querySelectorAll('.usage-fig').length, 1, 'no chat total where the server reports none');
  const metric = () => [...el.querySelectorAll('button[data-metric]')];
  assert.deepEqual(metric().map((b) => b.getAttribute('aria-pressed')), ['false', 'true'], 'tokens, because there is no cost to draw');
  assert.equal(el.querySelector('.chart').dataset.empty, 'false');
  await act(() => metric()[0].click());
  assert.deepEqual([el.querySelector('.chart').dataset.empty, el.querySelector('.chart-empty')?.textContent], ['true', 'This run reports no cost per call. Tokens can be shown instead.']);
  // the legend of the rail names the bands
  await act(() => metric()[1].click());
  assert.deepEqual([...el.querySelector('.chart-legend').children].map((li) => texts(li.children)), [['', 'Planner', '10.0k']]);
});

test('usage: token shares are named when a priced Pipeline run has no per-agent costs', { skip: islandsSkip }, async () => {
  const { el } = await place('shared/usage-chart.jsx', 'UsageChart', { table: true, id: 'u', usage: {
    run: { cost: 0.031, tokens: 400, input: 320, output: 80, calls: 2, estimated: true },
    shareMetric: 'tokens', hasCost: true, costSeries: false, chat: null, startedAt: T0,
    agents: [{ id: 'planner', name: 'Planner', tokens: 300, calls: 1, cost: null, share: 0.75 }, { id: 'implementer', name: 'Implementer', tokens: 100, calls: 1, cost: null, share: 0.25 }],
    series: [{ at: T0 + 1000, tokens: 400, cost: null, by: { planner: { tokens: 300, cost: null }, implementer: { tokens: 100, cost: null } } }],
  } });
  const table = el.querySelector('.usage-table');
  assert.equal([...table.querySelectorAll('thead th')].at(-1).textContent, 'Token share');
  assert.deepEqual([...table.querySelector('tbody').children].map((r) => texts([...r.children].slice(-2))), [['-', '75%'], ['-', '25%']]);
  assert.equal(el.querySelector('.usage-value').textContent, '~$0.031');
});

// ------------------------------------------------------------ the live text under an agent (rail and lanes)

test('live block: text only, no live region, the newest lines, and it opens when there is more', { skip: islandsSkip }, async () => {
  const agent = (text, extra = {}) => ({ id: 'dwight-m1', name: 'dwight-m1', text, note: '', files: [], ...extra });
  let open = false;
  const props = (a) => ({ agent: a, open, onToggle: (on) => { open = on; } });
  const { el, draw } = await place('shared/text.jsx', 'LiveBlock', props(agent(null)));
  assert.equal(el.querySelector('.live') === null, true, 'nothing to show: no empty box');

  await draw(props(agent({ kind: 'reasoning', label: 'Reasoning', body: `Checking ${EVIL}`, cut: false })));
  const body = el.querySelector('.live-body');
  assert.equal(body.getAttribute('aria-live'), 'off', 'it changes many times a second: not a live region');
  assert.equal(body.getAttribute('role'), null);
  assert.equal(body.textContent, `Checking ${EVIL}`);
  assert.equal(el.querySelector('.live-label').textContent, 'Reasoning');
  assert.equal(el.querySelectorAll('img, script').length, 0, 'model text never becomes markup');
  assert.equal(el.querySelector('.live-more') === null, true, 'a short text needs no button');

  // the same node carries the next text
  const text = el.querySelector('.live-text');
  const long = Array.from({ length: 9 }, (_, i) => `Line ${i + 1}`).join('\n');
  await draw(props(agent({ kind: 'reasoning', label: 'Reasoning', body: long, cut: true })));
  assertSameNode(el.querySelector('.live-text'), text, 'the text node is kept');
  assert.equal(text.textContent, `... ${long}`, 'a dropped head is said by an ellipsis');
  let more = el.querySelector('.live-more');
  assert.deepEqual([more.textContent, more.getAttribute('aria-expanded'), more.type, el.querySelector('.live').getAttribute('data-open')], ['Show all of the reasoning', 'false', 'button', null]);
  more.click();
  await draw(props(agent({ kind: 'reasoning', label: 'Reasoning', body: long, cut: true })));
  more = el.querySelector('.live-more');
  assert.deepEqual([more.textContent, more.getAttribute('aria-expanded'), el.querySelector('.live').getAttribute('data-open'), open], ['Show less', 'true', 'true', true]);
  await draw(props(agent({ kind: 'reasoning', label: 'Reasoning', body: `${long}\nLine 10`, cut: true })));
  assert.equal(el.querySelector('.live').hasAttribute('data-open'), true, 'it stays open while the text grows');
  el.querySelector('.live-more').click();
  await draw(props(agent({ kind: 'reasoning', label: 'Reasoning', body: `${long}\nLine 10`, cut: true })));
  assert.equal(el.querySelector('.live').hasAttribute('data-open'), false);
  assert.deepEqual([tailIsLong(null), tailIsLong({ body: 'a\nb\nc', cut: false }), tailIsLong({ body: 'a\nb\nc\nd', cut: false }), tailIsLong({ body: 'x', cut: true })], [false, false, true, true]);

  // the note that a model shows no reasoning is one quiet line, and the recent files are a labelled list
  await draw(props(agent({ kind: 'answer', label: 'Answer', body: 'Done.', cut: false }, { note: NO_REASONING, files: [{ path: 'src/cli.js', kind: 'edit', ts: null }, { path: 'README.md', kind: 'read', ts: null }] })));
  assert.equal(el.querySelector('.live-note').textContent, NO_REASONING);
  assert.deepEqual([...el.querySelector('.live-files').children].map((li) => texts(li.children)), [['edited', 'src/cli.js'], ['read', 'README.md']]);
  assert.equal(el.querySelector('.live-files').getAttribute('aria-label'), 'Recent files of dwight-m1');
  const css = readFileSync(new URL('../../visualizer/public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.live-body \{[^}]*justify-content: flex-end;[^}]*max-height: 4\.5em;[^}]*overflow: hidden;/, 'clamped to a few lines, the newest at the bottom');
  assert.match(css, /\.live\[data-open\] \.live-body \{ max-height: none; \}/);
});
