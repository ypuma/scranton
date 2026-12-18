// The Thinking view on screen (js/thinking-view.js): blocks with a label row, payloads as code, tool calls as one
// run, folding that survives a redraw, copy, agent modules, focus and comparison, and "Jump to latest".
// Driven with the tree fake DOM; the stream of a column is made in thoughts.js (thinking.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createThinkingView } from '../../visualizer/public/js/thinking-view.js';
import { createViewbarStore } from '../../visualizer/public/js/viewbar-store.js';
import { groupTools, columnText, entryText } from '../../visualizer/public/js/thoughts.js';
import { islandsSkip, loadIsland, host } from './fixtures/islands.js';
import { tree, setActor } from './fixtures/flow.js';

// every element under a node, the node first (the tree-dom helper, over the wrappers)
const all = (n) => [n, ...n.children.flatMap(all)];

const read = (file) => readFileSync(new URL(`../../visualizer/public/${file}`, import.meta.url), 'utf8');
const EVIL = '<img src=x onerror=alert(1)> <script>alert(2)</script>';
const LINES = (n, word = 'Line') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n');
const at = (s) => `2026-11-16T10:00:${String(s).padStart(2, '0')}Z`;
const item = (id, kind, text, ts = at(1)) => ({ id, kind, ts, text, cut: false });
const col = (over = {}) => ({ id: 'dwight-m1', name: 'dwight-m1', role: 'Developer · m1', status: 'working', live: true, line: 'Editing cli.js', items: [], open: null, ...over });

// The view, opened. draw(columns): what main.js gives it about once a second. The view is an island
// (src/thinking/), rendered in happy-dom and read through fixtures/flow.js's tree (tree-dom shapes).
async function harness() {
  const lib = await loadIsland('thinking/index.jsx');
  for (const key of ['layout', 'open.r1', 'open.other', 'open.second']) localStorage.removeItem('scranton.thinking.' + key);
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (t) => { copied.push(t); } } } });
  globalThis.ResizeObserver = undefined;
  // the Thinking button is the view bar's (an island): pressing it is pressing that part of its store
  const viewbar = createViewbarStore();
  const store = createThinkingView({ viewbar });
  const el = host('think-island');
  lib.act(() => { lib.mountThinking(el, { think: store }); });
  setActor(lib.act);
  const flushed = (fn) => (...args) => { let out; lib.act(() => { out = fn(...args); }); return out; };
  const view = { ...store, render: flushed(store.render), reset: flushed(store.reset), open: flushed(store.open), close: flushed(store.close) };
  const $ = (id) => tree(document.getElementById(id), 'node');
  const h = { $, view, copied, viewbar, act: lib.act, settle: () => lib.act(async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); }) };
  h.draw = (columns, live = true) => view.render({ runId: 'r1', columns, off: false, live });
  h.cols = () => $('think-cols').children;
  h.column = (id) => h.cols().find((c) => c.querySelector('.think-name').textContent === id);
  h.blocks = (id) => h.column(id).querySelectorAll('.think-item');
  lib.act(() => { viewbar.press('think'); });
  return h;
}

test('the stream as it is laid out: a run of tool calls is one entry that grows, and a column copies as plain text', () => {
  const items = [item('t1', 'reasoning', 'Look first'), item('e7', 'tool', 'Reading cli.js', at(3)), item('e8', 'tool', 'Editing cli.js', at(5)), item('t2', 'answer', 'Done.', at(6)), item('e9', 'tool', 'Running node --test', at(7))];
  const groups = groupTools(items);
  assert.deepEqual(groups.map((x) => [x.id, x.kind, x.calls?.map((c) => c.text)]), [
    ['t1', 'reasoning', undefined], ['ge7', 'tools', ['Reading cli.js', 'Editing cli.js']], ['t2', 'answer', undefined], ['ge9', 'tools', ['Running node --test']],
  ]);
  assert.equal(groupTools([...items, item('e10', 'tool', 'Reading a.js', at(8))]).at(-1).id, 'ge9', 'a run that grows keeps its name');
  assert.deepEqual(groupTools(undefined), []);
  assert.equal(entryText(groups[1]), 'Reading cli.js\nEditing cli.js');
  assert.equal(columnText(col({ items, open: { kind: 'reasoning', label: 'Reasoning', body: 'Now the tests', cut: true } })), [
    'dwight-m1 · Developer · m1',
    `Reasoning · ${at(1)}\nLook first`,
    `Tools · ${at(3)}\nReading cli.js\nEditing cli.js`,
    `Answer · ${at(6)}\nDone.`,
    `Tools · ${at(7)}\nRunning node --test`,
    'Reasoning · in progress\n... Now the tests',
  ].join('\n\n'));
});

test('a block: a label row with its time and a copy button, the text under it; tool calls of a run are one list', { skip: islandsSkip }, async () => {
  const h = await harness();
  h.draw([col({ items: [item('t1', 'reasoning', `Check ${EVIL}`), item('e7', 'tool', 'Reading cli.js', at(3)), item('e8', 'tool', 'Editing cli.js', at(5)), item('t2', 'answer', '## Result\n- one\n- two', at(6))] })]);
  const [reasoning, tools, answer] = h.blocks('dwight-m1');
  assert.deepEqual(h.blocks('dwight-m1').map((b) => [b.tagName, b.dataset.kind]), [['ARTICLE', 'reasoning'], ['SECTION', 'tools'], ['ARTICLE', 'answer']]);
  assert.deepEqual(reasoning.querySelector('.think-item-head').children.map((n) => [n.tagName, n.className]), [['SPAN', 'think-label'], ['TIME', 'chat-time mono'], ['BUTTON', 'copy-btn']]);
  assert.equal(reasoning.querySelector('.think-label').textContent, 'Reasoning');
  assert.equal(reasoning.querySelector('time').dateTime, at(1));
  assert.equal(reasoning.querySelector('.copy-btn').getAttribute('aria-label'), 'Copy reasoning');
  assert.equal(reasoning.querySelector('.think-body').textContent, `Check ${EVIL}`);
  assert.ok(!all(h.$('think-cols')).some((n) => ['IMG', 'SCRIPT'].includes(n.tagName)), 'model text never becomes markup');
  // an answer goes through the Markdown subset of the Chat view
  assert.deepEqual(answer.querySelector('.think-body').children.map((n) => n.tagName), ['H4', 'UL']);
  // the two calls read as one run
  assert.equal(tools.getAttribute('aria-label'), '2 tool calls');
  assert.deepEqual(tools.querySelector('.think-tools').children.map((li) => li.children.map((n) => [n.className, n.textContent])), [
    [['think-tool-time', tools.querySelector('time').textContent], ['think-tool-text', 'Reading cli.js']],
    [['think-tool-time', tools.querySelectorAll('time')[1].textContent], ['think-tool-text', 'Editing cli.js']],
  ]);
  assert.equal(h.column('dwight-m1').querySelector('.think-scroll').getAttribute('aria-live'), 'off');

  // the next tick: the same nodes; a third call joins the run it belongs to
  h.draw([col({ items: [item('t1', 'reasoning', `Check ${EVIL}`), item('e7', 'tool', 'Reading cli.js', at(3)), item('e8', 'tool', 'Editing cli.js', at(5)), item('e9', 'tool', 'Running node --test', at(5)), item('t2', 'answer', '## Result\n- one\n- two', at(6))] })]);
  assert.deepEqual(h.blocks('dwight-m1'), [reasoning, tools, answer], 'no block is built again');
  assert.equal(tools.querySelector('.think-tools').children.length, 3);
  assert.equal(tools.getAttribute('aria-label'), '3 tool calls');
});

test('a payload is a code block: JSON as a whole, a fence inside prose, and the block being written from its first line', { skip: islandsSkip }, async () => {
  const h = await harness();
  const plan = { milestones: [{ id: 'm1', title: 'Storage', dependsOn: [] }] };
  const fence = '`'.repeat(3);
  h.draw([col({ id: 'michael', name: 'michael', live: false, status: 'done', items: [
    item('t1', 'answer', JSON.stringify(plan)), item('t2', 'answer', `Run it:\n${fence}sh\nnpm test\n  --watch=false\n${fence}\nThen read the output.`, at(2)), item('t3', 'reasoning', 'Plain prose [not a payload].', at(3)),
  ] })], false);
  const [json, fenced, prose] = h.blocks('michael');
  const pre = json.querySelector('pre');
  assert.deepEqual([pre.className, pre.dataset.lang], ['code-block copy-host', 'json']);
  assert.equal(pre.querySelector('code').textContent, JSON.stringify(plan, null, 2), 'one line of JSON is laid out, every key and value as it was');
  const lines = pre.querySelectorAll('.code-line');
  assert.deepEqual(lines.slice(0, 4).map((l) => [l.textContent, l.style['--indent']]), [['{\n', undefined], ['  "milestones": [\n', '2'], ['    {\n', '4'], ['      "id": "m1",\n', '6']],
    'each line knows its indent, so a wrapped line hangs under it');
  assert.deepEqual(fenced.querySelector('.think-body').children.map((n) => n.tagName), ['P', 'PRE', 'P']);
  assert.equal(fenced.querySelector('pre').querySelector('code').textContent, 'npm test\n  --watch=false');
  assert.equal(prose.querySelector('pre'), null);

  // the block in progress cannot be parsed yet: it is set as code when it starts like a payload
  h.draw([col({ id: 'michael', name: 'michael', open: { kind: 'answer', label: 'Answer', body: '{\n  "milestones": [', cut: false } })]);
  const open = h.blocks('michael').at(-1);
  assert.deepEqual([open.dataset.open, open.dataset.kind, open.dataset.payload, open.querySelector('.think-text').textContent], ['true', 'answer', 'true', '{\n  "milestones": [']);
  h.draw([col({ id: 'michael', name: 'michael', open: { kind: 'reasoning', label: 'Reasoning', body: 'The plan needs [three] steps', cut: true } })]);
  assert.deepEqual([open.dataset.payload, open.querySelector('.think-text').textContent, open.querySelector('.think-now').textContent], ['false', '... The plan needs [three] steps', 'now']);
  const css = read('styles.css');
  assert.match(css, /\.code-line \{[^}]*padding-left: calc\(var\(--indent, 0\) \* 1ch\); text-indent: calc\(var\(--indent, 0\) \* -1ch\); \}/);
  assert.match(css, /\.code-block code \{[^}]*white-space: pre-wrap; overflow-wrap: anywhere; \}/, 'a code block wraps: nothing scrolls sideways');
  assert.match(css, /\.think-item\[data-payload="true"\] \.think-text \{ font: var\(--fs-s\)\/1\.55 var\(--mono\); \}/);
});

test('folding: a long block shows about twelve lines until it is opened, and what the reader opened stays open across redraws', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', LINES(30)), item('t2', 'answer', 'Short.', at(2)), item('t3', 'answer', LINES(40, 'Row'), at(3))];
  h.draw([col({ live: false, status: 'done', items })], false);
  const [long, short, last] = h.blocks('dwight-m1');
  const more = long.querySelector('.clamp-more');
  assert.deepEqual([long.querySelector('.think-body').dataset.clamp, more.hidden, more.textContent, more.getAttribute('aria-expanded'), more.type], ['closed', false, 'Show all (30 lines)', 'false', 'button']);
  assert.ok(long.querySelector('.think-body').textContent.includes('Line 30'), 'the whole text is in the page; the stylesheet cuts it');
  assert.deepEqual([short.querySelector('.think-body').dataset.clamp, short.querySelector('.clamp-more').hidden], [undefined, true], 'a short block has nothing to fold');
  assert.equal(last.querySelector('.think-body').dataset.clamp, 'closed', 'an agent that is done: its last block folds like the others');

  await more.click();
  assert.deepEqual([long.querySelector('.think-body').dataset.clamp, more.textContent, more.getAttribute('aria-expanded')], ['open', 'Show less', 'true']);
  // the view is drawn again, with one more block
  h.draw([col({ live: false, status: 'done', items: [...items, item('t4', 'reasoning', 'After.', at(4))] })], false);
  assert.equal(h.blocks('dwight-m1')[0], long, 'the same node');
  assert.equal(long.querySelector('.think-body').dataset.clamp, 'open', 'still open');
  assert.equal(last.querySelector('.think-body').dataset.clamp, 'closed', 'and what was not opened is still folded');
  await more.click();
  h.draw([col({ live: false, status: 'done', items })], false);
  assert.deepEqual([long.querySelector('.think-body').dataset.clamp, more.textContent], ['closed', 'Show all (30 lines)'], 'closed again, and it stays closed');
  assert.match(read('styles.css'), /\[data-clamp="closed"\] \{\s*max-height: var\(--clamp-h, 19\.2em\);\s*overflow: hidden;/);
});

test('folding: the block being written is never folded, nor the newest block of an agent at work', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', LINES(30)), item('t2', 'answer', LINES(40, 'Row'), at(2))];
  h.draw([col({ items })]);
  const [first, newest] = h.blocks('dwight-m1');
  assert.equal(first.querySelector('.think-body').dataset.clamp, 'closed');
  assert.deepEqual([newest.querySelector('.think-body').dataset.clamp, newest.querySelector('.clamp-more').hidden], [undefined, true], 'the agent works: its newest block is read as it stands');
  // it starts the next block: that one is being written, the one before folds
  h.draw([col({ items, open: { kind: 'reasoning', label: 'Reasoning', body: LINES(60), cut: false } })]);
  const open = h.blocks('dwight-m1').at(-1);
  assert.equal(newest.querySelector('.think-body').dataset.clamp, 'closed');
  assert.deepEqual([open.dataset.open, open.querySelector('.think-body').dataset.clamp, open.querySelector('.clamp-more')], ['true', undefined, null], 'no fold and no button on the block in progress');
  // a long run of tool calls folds like a text, and not while it is the newest thing of a working agent
  const calls = Array.from({ length: 20 }, (_, i) => item(`e${i}`, 'tool', `Reading f${i}.js`, at(i)));
  h.draw([col({ items: calls })]);
  const run = h.blocks('dwight-m1')[0];
  assert.equal(run.querySelector('.think-tools').dataset.clamp, undefined);
  h.draw([col({ items: [...calls, item('t9', 'answer', 'Done.', at(30))] })]);
  assert.deepEqual([run.querySelector('.think-tools').dataset.clamp, run.querySelector('.clamp-more').textContent], ['closed', 'Show all (20 lines)']);
});

test('Expand all / Collapse all per column: every long block at once, new ones included, one closed by hand stays closed', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', LINES(30)), item('t2', 'answer', LINES(40, 'Row'), at(2))];
  const done = (list) => [col({ live: false, status: 'done', items: list }), col({ id: 'angela-m1', name: 'angela-m1', live: false, status: 'done', items: [item('a1', 'answer', LINES(25), at(1))] })];
  h.draw(done(items), false);
  press(h, 'Expand all');
  const expand = h.column('dwight-m1').querySelector('.think-expand');
  const clamps = (id = 'dwight-m1') => h.blocks(id).map((b) => b.querySelector('.think-body').dataset.clamp);
  assert.deepEqual([expand.hidden, expand.textContent, expand.type], [false, 'Expand all', 'button']);
  await expand.click();
  assert.deepEqual([clamps(), expand.textContent], [['open', 'open'], 'Collapse all']);
  assert.deepEqual(clamps('angela-m1'), ['closed'], 'the other column is left alone');
  // a block that arrives afterwards is open too, and the redraw keeps the rest
  const more = [...items, item('t3', 'reasoning', LINES(20, 'New'), at(3))];
  h.draw(done(more), false);
  assert.deepEqual(clamps(), ['open', 'open', 'open']);
  // one closed by hand: the column no longer says "Collapse all", and the redraw keeps the choice
  await h.blocks('dwight-m1')[1].querySelector('.clamp-more').click();
  assert.deepEqual([clamps(), expand.textContent], [['open', 'closed', 'open'], 'Expand all']);
  h.draw(done(more), false);
  assert.deepEqual(clamps(), ['open', 'closed', 'open']);
  await expand.click();
  await expand.click();
  assert.deepEqual([clamps(), expand.textContent], [['closed', 'closed', 'closed'], 'Expand all']);
  // nothing to fold: no button
  h.draw([col({ live: false, items: [item('t9', 'answer', 'Short.')] })], false);
  assert.equal(h.column('dwight-m1').querySelector('.think-expand').hidden, true);
});

test('copy: every block copies its own text as it was written, and "Copy all" the whole column', { skip: islandsSkip }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await harness();
  const json = '{"milestones":[{"id":"m1"}]}';
  const items = [item('t1', 'reasoning', '**Plan** it'), item('e7', 'tool', 'Reading cli.js', at(3)), item('e8', 'tool', 'Editing cli.js', at(4)), item('t2', 'answer', json, at(5))];
  const column = col({ items, open: { kind: 'answer', label: 'Answer', body: 'Writing', cut: false } });
  h.draw([column]);
  const [reasoning, tools, answer, open] = h.blocks('dwight-m1');
  await h.act(async () => reasoning.querySelector('.copy-btn').click());
  await h.act(async () => tools.querySelector('.copy-btn').click());
  await h.act(async () => answer.querySelector('.think-item-head').querySelector('.copy-btn').click());
  await h.act(async () => answer.querySelector('pre').querySelector('.copy-btn').click());
  await h.act(async () => open.querySelector('.copy-btn').click());
  await h.settle();
  assert.deepEqual(h.copied, ['**Plan** it', 'Reading cli.js\nEditing cli.js', json, json, 'Writing'], 'the text of the model, not the laid out one');
  assert.equal(reasoning.querySelector('.copy-btn').dataset.state, 'copied');
  for (const b of h.blocks('dwight-m1')) assert.ok(b.className.split(' ').includes('copy-host'), 'the button shows on hover and focus of its block');

  const all = h.column('dwight-m1').querySelector('.think-col-tools').querySelector('.copy-btn');
  assert.deepEqual([all.querySelector('.copy-btn-label').textContent, all.getAttribute('aria-label')], ['Copy all', 'Copy all of dwight-m1']);
  await h.act(async () => all.click());
  assert.equal(h.copied.at(-1), columnText(column));
  // the column moved on: the button copies what is there now
  const next = col({ items: [...items, item('t3', 'answer', 'Done.', at(9))] });
  h.draw([next]);
  await h.act(async () => all.click());
  assert.equal(h.copied.at(-1), columnText(next));
  assert.ok(h.copied.at(-1).endsWith(`Answer · ${at(9)}\nDone.`));
});

const recorded = name => col({ id: name, name, live: false, status: 'done', items: [item('t1', 'answer', 'Done')] });
const press = (h, name) => h.act(() => {
  const button = [...document.querySelectorAll('#think-view button')].find(el => (el.getAttribute('aria-label') || el.textContent.trim()) === name);
  assert.ok(button, name);
  button.click();
});
const pick = (h, label, name) => h.act(() => {
  const select = document.querySelector('select[aria-label="' + label + '"]');
  select.value = name;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const shown = h => h.cols().filter(c => !c.hidden).map(c => c.dataset.col);
const expanded = h => h.cols().filter(c => c.dataset.expanded === 'true').map(c => c.dataset.col);

test('agent modules: the first working agent opens once, idle agents share one line and later starts stay closed', { skip: islandsSkip }, async () => {
  const h = await harness();
  const idle = col({ id: 'planner', name: 'Planner', status: 'idle', live: false });
  h.draw([idle]);
  assert.equal(h.cols().length, 0);
  assert.ok(h.$('think-note').textContent);
  h.draw([idle, col()]);
  assert.deepEqual(expanded(h), ['dwight-m1']);
  assert.match(document.querySelector('.think-idle').textContent, /Planner/);
  const control = h.column('dwight-m1').querySelector('.think-disclosure');
  assert.equal(control.getAttribute('aria-label'), 'dwight-m1, Developer · m1, working');
  assert.equal(control.getAttribute('aria-expanded'), 'true');
  await control.click();
  const two = [col(), { ...idle, status: 'working', live: true }];
  h.draw(two);
  assert.deepEqual(expanded(h), []);
  assert.equal(control.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(shown(h), ['dwight-m1', 'planner']);
  assert.equal(h.column('Planner').dataset.live, 'true');
  assert.ok(!document.querySelector('.think-idle'));
  press(h, 'Expand all');
  assert.deepEqual(expanded(h), ['dwight-m1', 'planner']);
  press(h, 'Collapse all');
  assert.deepEqual(expanded(h), []);
  h.view.render({ runId: 'other', columns: two, live: true });
  assert.deepEqual(expanded(h), ['dwight-m1']);
  h.draw(two);
  assert.deepEqual(expanded(h), [], 'choices belong to the run');
});

test('Focus switches agent without rebuilding the transcript and returns to the chosen disclosure', { skip: islandsSkip }, async () => {
  const h = await harness();
  const three = [recorded('Planner'), col(), recorded('Reviewer')];
  h.draw(three);
  const scroll = h.column('dwight-m1').querySelector('.think-scroll').el;
  press(h, 'Focus dwight-m1');
  assert.equal(h.$('think-cols').dataset.mode, 'focus');
  assert.deepEqual(shown(h), ['dwight-m1']);
  assert.ok(document.activeElement.classList.contains('think-back'));
  h.draw(three);
  pick(h, 'Focused agent', 'Planner');
  assert.deepEqual(shown(h), ['Planner']);
  press(h, 'All agents');
  assert.deepEqual(shown(h), ['Planner', 'dwight-m1', 'Reviewer']);
  assert.ok(document.activeElement === h.column('Planner').querySelector('.think-disclosure').el);
  assert.ok(scroll === h.column('dwight-m1').querySelector('.think-scroll').el);
  press(h, 'Focus dwight-m1');
  h.draw([three[0], three[2]]);
  assert.equal(h.$('think-cols').dataset.mode, 'modules');
  h.draw([three[0]], false);
  assert.ok(h.column('Planner').querySelector('.think-only').hidden);
});

test('Compare keeps two distinct transcripts, swaps duplicate picks and clears on run change', { skip: islandsSkip }, async () => {
  const h = await harness();
  const three = [recorded('A'), recorded('B'), recorded('C')];
  h.draw(three, false);
  press(h, 'Compare');
  assert.equal(h.$('think-cols').dataset.mode, 'compare');
  assert.deepEqual(shown(h), ['A', 'B']);
  pick(h, 'Second agent', 'C');
  assert.deepEqual(shown(h), ['A', 'C']);
  pick(h, 'First agent', 'C');
  assert.equal(h.column('C').dataset.slot, '0');
  assert.equal(h.column('A').dataset.slot, '1');
  press(h, 'A');
  assert.equal(h.$('think-cols').dataset.current, '1');
  h.view.render({ runId: 'second', columns: three, live: false });
  assert.equal(h.$('think-cols').dataset.mode, 'modules');
  assert.deepEqual(shown(h), ['A', 'B', 'C']);
});

test('Arrange and list preference persist across runs and reset independently of Details', { skip: islandsSkip }, async () => {
  const h = await harness();
  const two = [recorded('A'), recorded('B')];
  h.draw(two, false);
  press(h, 'Use list layout');
  press(h, 'Arrange');
  press(h, 'Move B up');
  press(h, 'Done');
  assert.deepEqual(shown(h), ['B', 'A']);
  h.view.render({ runId: 'other', columns: [...two, recorded('C')], live: false });
  assert.equal(h.$('think-cols').dataset.layout, 'list');
  assert.deepEqual(shown(h), ['B', 'A', 'C']);
  press(h, 'Arrange');
  press(h, 'Reset layout');
  press(h, 'Done');
  assert.deepEqual(shown(h), ['A', 'B', 'C']);
  assert.equal(h.$('think-cols').dataset.layout, 'grid');
  assert.equal(localStorage.getItem('scranton.details.layout'), null);
});

// a column whose scroll box has a size, as on screen
// (the element itself: its metrics are values a test sets, as a browser would lay them out)
function sized(h, id, { view = 100, height = 500 } = {}) {
  const scroll = h.column(id).querySelector('.think-scroll').el;
  metrics(scroll, { clientHeight: view, scrollHeight: height, scrollTop: 0 });
  scroll.fire = (type) => h.act(() => { scroll.dispatchEvent(new Event(type)); });
  return scroll;
}

// layout values of an element, writable by the test (happy-dom lays nothing out)
function metrics(el, values) {
  for (const [k, v] of Object.entries(values)) {
    let value = v;
    Object.defineProperty(el, k, { configurable: true, get: () => value, set: (next) => { value = next; } });
  }
}

test('"Jump to latest": a reader who scrolled up in a working agent\'s column keeps the place and gets the way back', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', 'One'), item('t2', 'answer', 'Two', at(2))];
  h.draw([col({ items })]);
  const scroll = sized(h, 'dwight-m1');
  const jump = h.column('dwight-m1').querySelector('.jump');
  assert.deepEqual([jump.tagName, jump.type, jump.textContent, jump.hidden], ['BUTTON', 'button', 'Jump to latest', true]);
  // a follower is taken to the newest block on every tick
  h.draw([col({ items })]);
  assert.equal(scroll.scrollTop, 500);
  // the reader scrolls up
  scroll.scrollTop = 120;
  await scroll.fire('scroll');
  assert.equal(jump.hidden, false);
  scroll.scrollHeight = 900;
  h.draw([col({ items: [...items, item('t3', 'reasoning', 'Three', at(3))], open: { kind: 'answer', label: 'Answer', body: 'Writing', cut: false } })]);
  assert.equal(scroll.scrollTop, 120, 'new blocks do not move the reader');
  assert.equal(jump.hidden, false);

  jump.focus();
  await jump.click();
  assert.deepEqual([scroll.scrollTop, jump.hidden, document.activeElement], [900, true, scroll], 'at the newest block; the focus goes to the column, not to the page');
  scroll.scrollHeight = 1200;
  h.draw([col({ items })]);
  assert.equal(scroll.scrollTop, 1200, 'following again');

  // back up, and the agent finishes: nothing more will come, so there is nothing to jump to
  scroll.scrollTop = 0;
  await scroll.fire('scroll');
  assert.equal(jump.hidden, false);
  h.draw([col({ items, live: false, status: 'done' })], false);
  assert.deepEqual([jump.hidden, scroll.scrollTop], [true, 0]);
  assert.match(read('styles.css'), /\.think-col > \.jump \{ right: var\(--s4\); bottom: var\(--s4\); \}/, 'the look of the chat\'s and the log\'s button, in the column');
});

test('following is a choice, not a measurement: a column without a box keeps it, and opening a block is reading it', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', LINES(30)), item('t2', 'answer', 'Two', at(2)), item('t3', 'answer', 'Three', at(3))];
  h.draw([col({ items })]);
  const scroll = sized(h, 'dwight-m1');
  scroll.scrollTop = 40;
  await scroll.fire('scroll');
  // the view is closed (or another agent has the width): no box, every measurement is 0
  Object.assign(scroll, { clientHeight: 0, scrollHeight: 0, scrollTop: 0 });
  await scroll.fire('scroll');
  h.draw([col({ items })]);
  // on screen again: the reader is where they were, not at the end
  Object.assign(scroll, { clientHeight: 100, scrollHeight: 500 });
  h.draw([col({ items })]);
  assert.equal(scroll.scrollTop, 40);
  assert.equal(h.column('dwight-m1').querySelector('.jump').hidden, false);

  // a follower opens a long block: the end is now far away, and the next tick must not scroll the block away
  await h.column('dwight-m1').querySelector('.jump').click();
  assert.equal(scroll.scrollTop, 500);
  scroll.scrollHeight = 1400;
  await h.blocks('dwight-m1')[0].querySelector('.clamp-more').click();
  h.draw([col({ items })]);
  assert.equal(scroll.scrollTop, 500, 'still reading the block that was opened');
});

test('the header of a column: name, role and status on one line, what it does on up to two, each said whole in its title', { skip: islandsSkip }, async () => {
  const h = await harness();
  h.draw([col({ line: 'Finished: REPORT_READY', items: [item('t1', 'answer', 'Report')] })]);
  const c = h.column('dwight-m1');
  assert.deepEqual([c.querySelector('.think-line').textContent, c.querySelector('.think-line').title, c.querySelector('.think-name').title, c.querySelector('.act-role').title],
    ['Report ready', 'Finished: REPORT_READY', 'dwight-m1', 'Developer · m1']);
  assert.deepEqual(c.querySelector('.think-col-tools').children.map((n) => n.className), ['msg-more think-expand', 'copy-btn', 'icon-btn think-only']);
  const css = read('styles.css');
  const line = css.match(/\.think-line \{([^}]+)\}/)[1];
  assert.match(line, /overflow-wrap: anywhere;[^}]*-webkit-line-clamp: 2;/);
  assert.doesNotMatch(line, /nowrap/, 'the line wraps instead of being cut after a few words');
  assert.match(css, /\.think-body \{ max-width: 72ch; line-height: 1\.6;/);
  assert.match(css, /\.think-scroll \{[^}]*overscroll-behavior: contain;[^}]*padding: var\(--s4\); \}/);
});
// A scroll box with browser-like clamping and block heights derived from the fold state, not fixed test values.
function readingBox(h, id, view = 600) {
  const column = h.column(id);
  const scroll = column.querySelector('.think-scroll').el;
  scroll.fire = (type) => h.act(() => { scroll.dispatchEvent(new Event(type)); });
  let top = 0;
  const blocks = () => h.blocks(id);
  const height = (b) => {
    const body = b.querySelector('.think-body') ?? b.querySelector('.think-tools');
    return 40 + (body.getAttribute('data-clamp') === 'closed' ? 252 : 756) + 32;
  };
  const content = () => 32 + blocks().reduce((n, b) => n + height(b) + 16, 0);
  const max = () => Math.max(0, content() - view);
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, get: () => view },
    scrollHeight: { configurable: true, get: content },
    scrollTop: { configurable: true, get: () => Math.min(top, max()), set: (n) => { top = Math.max(0, Math.min(n, max())); } },
  });
  scroll.getBoundingClientRect = () => ({ top: 100, bottom: 100 + view, height: view });
  for (const b of blocks()) {
    // the island sets data-clamp as an attribute; a browser can anchor to the focused fold button below the
    // growing body, and does so as the body changes
    const body = (b.querySelector('.think-body') ?? b.querySelector('.think-tools')).el;
    for (const name of ['setAttribute', 'removeAttribute']) {
      const own = body[name].bind(body);
      body[name] = (k, ...v) => {
        if (k !== 'data-clamp') return own(k, ...v);
        const before = content();
        const anchored = scroll.scrollTop === max();
        own(k, ...v);
        if (anchored && content() > before) scroll.scrollTop += content() - before;
        return undefined;
      };
    }
    b.el.getBoundingClientRect = () => {
      const offset = 16 + blocks().findIndex((x) => x.el === b.el) * 0 + blocks().slice(0, blocks().findIndex((x) => x.el === b.el)).reduce((n, x) => n + height(x) + 16, 0);
      return { top: 100 + offset - scroll.scrollTop, bottom: 100 + offset + height(b) - scroll.scrollTop, height: height(b) };
    };
  }
  return { scroll, max, blocks, column };
}

test('manual planner JSON folding keeps its header visible instead of following the newly revealed end', { skip: islandsSkip }, async () => {
  const h = await harness();
  const plan = JSON.stringify({ milestones: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, title: 'Read the existing code', dependsOn: [] })) });
  const planner = col({ id: 'michael', name: 'michael', status: 'done', live: false, items: [item('plan', 'answer', plan)] });
  h.draw([planner], false);
  const box = readingBox(h, 'michael');
  h.draw([planner], false);
  const block = box.blocks()[0];
  const fold = block.querySelector('.clamp-more');
  assert.equal(box.max(), 0, 'the folded planner answer fits in the column');
  await fold.click();
  assert.equal(box.scroll.scrollTop, 0, 'expansion leaves the start of the planner answer in view');
  h.draw([planner], false);
  assert.equal(box.scroll.scrollTop, 0, 'a redraw cannot revive tail-follow after a manual expansion');
  assert.ok(block.getBoundingClientRect().top >= box.scroll.getBoundingClientRect().top, 'the header is still visible');
});

test('manual collapse of a tall block reveals its header, holds reading across scroll events, and Jump explicitly resumes', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'answer', LINES(42)), item('t2', 'answer', LINES(42)), item('t3', 'answer', 'Newest')];
  h.draw([col({ items })]);
  const box = readingBox(h, 'dwight-m1');
  const block = box.blocks()[0];
  const fold = block.querySelector('.clamp-more');
  box.scroll.scrollTop = 0;
  await box.scroll.fire('scroll');
  await fold.click();
  box.scroll.scrollTop = 500;
  await box.scroll.fire('scroll');
  await fold.click();
  assert.equal(box.scroll.scrollTop, 16, 'when collapsing from below the header, return to that header');
  // Browser scroll anchoring/clamping can emit a scroll event after folding, even without user scrolling.
  box.scroll.scrollTop = box.max();
  await box.scroll.fire('scroll');
  const held = box.scroll.scrollTop;
  h.draw([col({ items, open: { kind: 'answer', label: 'Answer', body: 'More live output', cut: false } })]);
  assert.equal(box.scroll.scrollTop, held, 'a geometry-only scroll event does not resume following');
  const jump = box.column.querySelector('.jump');
  assert.equal(jump.hidden, false);
  await jump.click();
  assert.equal(box.scroll.scrollTop, box.max());
  assert.equal(jump.hidden, true);
});

test('per-column Expand all and Collapse all preserve a reader at the start while live redraws keep the fold choice', { skip: islandsSkip }, async () => {
  const h = await harness();
  const items = [item('t1', 'reasoning', LINES(42)), item('t2', 'answer', LINES(42))];
  const current = col({ live: false, status: 'done', items });
  h.draw([current], false);
  const box = readingBox(h, 'dwight-m1', 900);
  const expand = box.column.querySelector('.think-expand');
  assert.equal(box.max(), 0, 'the two folded blocks fit; the column is still following');
  for (const state of ['open', 'closed']) {
    await expand.click();
    assert.equal(box.scroll.scrollTop, 0, `${state}: no jump to newest during the action`);
    await box.scroll.fire('scroll');
    h.draw([current]);
    assert.equal(box.scroll.scrollTop, 0, `${state}: no jump on the next live redraw`);
    assert.deepEqual(box.blocks().slice(0, 2).map((b) => b.querySelector('.think-body').dataset.clamp), [state, state]);
    assert.equal(box.column.querySelector('.jump').hidden, true, 'a finished agent has no jump action');
  }
  h.draw([col({ items, open: { kind: 'reasoning', label: 'Reasoning', body: 'Still working', cut: false } })]);
  assert.equal(box.scroll.scrollTop, 0, 'live output does not resume following after the manual action');
  assert.equal(box.blocks().at(-1).querySelector('.clamp-more'), null, 'the active block stays pinned');
});
