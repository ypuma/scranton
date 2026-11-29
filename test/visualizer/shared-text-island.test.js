// The shared pieces the islands draw long text with (visualizer/src/shared/text.jsx, fold.jsx): the copy button, a
// code block line by line, the Markdown subset of a model's text, a path that wraps between its folders, and the
// fold of a long block. Their pure helpers are tested in copy.test.js and long-text.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { COPIED_MS } from '../../visualizer/public/js/copy.js';
import { islandsSkip, loadIsland, host } from './fixtures/islands.js';

// renders one element of a bundle into a fresh host; draw(element) renders it again
async function mount(entry, make, id = 'shared') {
  const lib = await loadIsland(entry);
  const el = host(id);
  let root;
  await lib.act(async () => { root = lib.mountIsland(el, make(lib)); });
  return { lib, el, draw: (next) => lib.act(async () => { root.render(next(lib)); await sleep(10); }), act: (fn) => lib.act(async () => { await fn(); for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); }) };
}
const tags = (nodes) => [...nodes].map((n) => n.tagName);

test('copy button: an icon and a name, a word only with a label; a click copies, says so for a while, and stays in its row', { skip: islandsSkip }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const copied = [];
  let fail = false;
  let rowClicks = 0;
  let n = 0;
  const { el, act } = await mount('shared/text.jsx', ({ h, CopyButton }) => h('div', { onClick: () => { rowClicks += 1; } },
    h(CopyButton, { text: 'x', what: 'the workspace path' }),
    h(CopyButton, { text: 'the text', what: 'block', label: 'Copy' }),
    h(CopyButton, { text: () => `value ${n += 1}` }),
    h(CopyButton, { text: () => { throw new Error('gone'); } })));
  // (after the first island: happy-dom's registration installs its own navigator; React reads its userAgent)
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: globalThis.navigator?.userAgent ?? '', clipboard: { writeText: async (s) => { if (fail) throw new Error('no'); copied.push(s); } } } });
  const [plain, labelled, asked, broken] = el.querySelectorAll('.copy-btn');
  assert.deepEqual([plain.tagName, plain.type, plain.className, plain.dataset.state], ['BUTTON', 'button', 'copy-btn', 'idle']);
  assert.deepEqual([plain.getAttribute('aria-label'), plain.title], ['Copy the workspace path', 'Copy the workspace path']);
  assert.deepEqual(tags(plain.children), ['svg']);
  assert.equal(plain.children[0].getAttribute('aria-hidden'), 'true');
  assert.equal(plain.textContent, '', 'the icon alone: the name is the label');
  assert.deepEqual([...labelled.children].map((c) => c.getAttribute('class') ?? ''), ['', 'copy-btn-label']);
  assert.equal(asked.getAttribute('aria-label'), 'Copy text', 'the default name');

  await act(() => labelled.click());
  assert.deepEqual(copied, ['the text']);
  assert.equal(rowClicks, 0, 'the click does not reach the row it sits in');
  assert.deepEqual([labelled.dataset.state, labelled.getAttribute('aria-label'), labelled.querySelector('.copy-btn-label').textContent], ['copied', 'Copied', 'Copied']);
  assert.equal(COPIED_MS, 1600);
  await act(() => t.mock.timers.tick(COPIED_MS));
  assert.deepEqual([labelled.dataset.state, labelled.getAttribute('aria-label'), labelled.querySelector('.copy-btn-label').textContent], ['idle', 'Copy block', 'Copy']);

  // a function is asked at the click; a copy that fails, or a text that cannot be read, says so
  await act(() => asked.click());
  await act(() => asked.click());
  assert.deepEqual(copied.slice(1), ['value 1', 'value 2'], 'read when it is pressed, not when it was drawn');
  fail = true;
  await act(() => asked.click());
  assert.deepEqual([asked.dataset.state, asked.getAttribute('aria-label')], ['failed', 'Copy failed']);
  await act(() => broken.click());
  assert.equal(broken.dataset.state, 'failed', 'a text that cannot be read is not reported as copied');
});

test('code block: a line per element, the text unchanged, the indent as a custom property, and a copy button', { skip: islandsSkip }, async () => {
  const copied = [];
  const src = 'function a() {\n  return `<b>${x}</b>`;\n}\n';
  const { el, act } = await mount('shared/text.jsx', ({ h, CodeBlock }) => h('div', null,
    h(CodeBlock, { text: src, lang: 'js' }), h(CodeBlock, { text: '{\n  "a": 1\n}', lang: 'json', copy: 'JSON', source: '{"a":1}' }), h(CodeBlock, { text: 'x', copy: '' })));
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: globalThis.navigator?.userAgent ?? '', clipboard: { writeText: async (s) => { copied.push(s); } } } });
  const [pre, laid, bare] = el.querySelectorAll('pre');
  assert.deepEqual([pre.className, pre.dataset.lang, tags(pre.children)], ['code-block copy-host', 'js', ['CODE', 'BUTTON']]);
  assert.deepEqual([...pre.querySelector('code').children].map((l) => [l.className, l.textContent, l.style.getPropertyValue('--indent') || undefined]), [
    ['code-line', 'function a() {\n', undefined], ['code-line', '  return `<b>${x}</b>`;\n', '2'], ['code-line', '}\n', undefined], ['code-line', '', undefined],
  ]);
  assert.equal(pre.querySelector('code').textContent, src, 'selecting the block gives the text as it was written');
  assert.equal(pre.querySelectorAll('b').length, 0, 'code is text');
  assert.equal(pre.querySelector('.copy-btn').getAttribute('aria-label'), 'Copy code');
  await act(() => pre.querySelector('.copy-btn').click());
  await act(() => laid.querySelector('.copy-btn').click());
  assert.deepEqual(copied, [src, '{"a":1}'], 'what is copied may be the text before it was laid out');
  assert.deepEqual([bare.className, tags(bare.children)], ['code-block', ['CODE']], 'a block may do without the button');
});

test('rich text: the Markdown subset with its code blocks line by line; JSON as a whole is one code block', { skip: islandsSkip }, async () => {
  const text = '# Title\n\nSome **bold** text.\n\n```sh\nnpm test\n```\n\n- a\n- b';
  const { el, draw } = await mount('shared/text.jsx', ({ h, RichText }) => h('div', { className: 'probe' }, h(RichText, { text })));
  const box = el.querySelector('.probe');
  assert.deepEqual([...box.children].map((n) => [n.tagName, n.className]), [['H3', ''], ['P', ''], ['PRE', 'code-block copy-host'], ['UL', '']]);
  assert.equal(box.querySelector('code').textContent, 'npm test');
  await draw(({ h, RichText }) => h('div', { className: 'probe' }, h(RichText, { text: '{"a":[1,2]}' })));
  const json = el.querySelector('pre');
  assert.deepEqual([json.dataset.lang, json.querySelector('code').textContent], ['json', '{\n  "a": [\n    1,\n    2\n  ]\n}']);
  await draw(({ h, RichText }) => h('div', { className: 'probe' }, h(RichText, { text: '<img src=x onerror=alert(1)>\n\n```\n<script>alert(2)</script>\n```' })));
  assert.deepEqual([...new Set([...el.querySelector('.probe').querySelectorAll('*')].map((n) => n.tagName.toUpperCase()))].sort(), ['BUTTON', 'CODE', 'P', 'PATH', 'PRE', 'SPAN', 'SVG']);
  await draw(({ h, RichText }) => h('div', { className: 'probe' }, h(RichText, { text: '' })));
  assert.equal(el.querySelector('.probe').children.length, 0);
});

test('a path wraps after a separator, never in the middle of a name, and says itself whole in its title', { skip: islandsSkip }, async () => {
  const { el } = await mount('shared/text.jsx', ({ h, PathText }) => h('div', { className: 'probe' }, h(PathText, { path: 'C:\\ws\\todo' }), h(PathText, { path: 'src/a.js', className: 'changes-path mono' })));
  const [node, other] = el.querySelectorAll('.probe > span');
  assert.deepEqual([node.className, node.title, node.textContent], ['path mono', 'C:\\ws\\todo', 'C:\\ws\\todo']);
  assert.deepEqual([...node.children].map((part) => [...part.childNodes].map((n) => (n.nodeType === 3 ? n.data : n.tagName))), [['C:\\'], ['WBR', 'ws\\'], ['WBR', 'todo']]);
  assert.equal(other.className, 'changes-path mono');
});

test('fold: short text has no control; a long one is closed until pressed, can be pinned open, and output folds later', { skip: islandsSkip }, async () => {
  let open = false;
  const toggles = [];
  const fold = ({ h, FoldMore, clampOf }, lines, pinned = false, limit = undefined) => h('div', { className: 'probe', 'data-clamp': clampOf({ lines, open, pinned, limit }) },
    h(FoldMore, { lines, open, pinned, limit, onToggle: (on) => { toggles.push(on); open = on; } }));
  const { el, draw, act } = await mount('shared/fold.jsx', (lib) => fold(lib, 0));
  const box = () => el.querySelector('.probe');
  const more = () => el.querySelector('button');
  assert.deepEqual([more().className, more().type, more().hidden, box().dataset.clamp], ['msg-more clamp-more', 'button', true, undefined]);
  await draw((lib) => fold(lib, 16));
  assert.deepEqual([more().hidden, box().dataset.clamp], [true, undefined], 'four lines over the fold are shown');
  await draw((lib) => fold(lib, 40));
  assert.deepEqual([more().hidden, more().textContent, more().getAttribute('aria-expanded'), box().dataset.clamp], [false, 'Show all (40 lines)', 'false', 'closed']);
  await act(() => more().click());
  await draw((lib) => fold(lib, 40));
  assert.deepEqual([more().textContent, more().getAttribute('aria-expanded'), box().dataset.clamp, toggles], ['Show less', 'true', 'open', [true]]);
  // a text that may not be folded now (it is still being written): no cut and no button, and the choice is kept
  await draw((lib) => fold(lib, 40, true));
  assert.deepEqual([box().dataset.clamp, more().hidden], [undefined, true]);
  await draw((lib) => fold(lib, 40, false));
  assert.deepEqual([box().dataset.clamp, more().hidden], ['open', false]);
  // a longer fold for output that is read in the page
  open = false;
  await draw((lib) => fold(lib, 28, false, 24));
  assert.equal(more().hidden, true);
  await draw((lib) => fold(lib, 29, false, 24));
  assert.equal(more().hidden, false);
});
