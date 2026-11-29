// The Agents section's row (and the lanes list, below) as their tests read them: the island (visualizer/src/flow/) rendered in happy-dom from a
// pipeline.js store, seen through the tree the older fake DOMs gave (childNodes as arrays, a text node as its
// string, querySelectorAll as an array). Wrappers are kept per node, so "the same node" still means one.
// render() flushes React synchronously (act with a sync callback), so a test reads the page right after it.
import { loadIsland, host } from './islands.js';
import { createPipeline } from '../../../visualizer/public/js/pipeline.js';
import { createLanes } from '../../../visualizer/public/js/lanes.js';

const wrapped = { string: new WeakMap(), node: new WeakMap() };
// what runs a focus or a click a test does through a wrapper: React's act once an island is mounted, so the page is
// drawn again before the test reads it
let actor = (fn) => fn();
export const setActor = (act) => { actor = (fn) => act(() => { fn(); }); };

// A node as the older fake DOMs showed it. Its parts are getters on the prototype: Node's assert prints a failure with
// custom inspection off and getters on, and own getters would walk the whole happy-dom tree behind every node.
class TreeView {
  #node;
  #text;
  constructor(node, text) {
    this.#node = node;
    this.#text = text;
  }
  #wrap(n) { return tree(n, this.#text); }
  get el() { return this.#node; }
  get nodeType() { return 1; }
  get childNodes() { return [...this.#node.childNodes].filter((n) => n.nodeType === 1 || n.nodeType === 3).map((n) => this.#wrap(n)); }
  get children() { return [...this.#node.children].map((n) => this.#wrap(n)); }
  get firstElementChild() { return this.#wrap(this.#node.firstElementChild); }
  get dataset() { return this.#node.dataset; }
  get className() { return this.#node.getAttribute('class') ?? ''; }
  get classList() { return this.#node.classList; }
  get tagName() { return this.#node.tagName.toUpperCase(); }
  get textContent() { return this.#node.textContent; }
  // what is on screen as text: the node's own text, then its children's, apart
  get text() { return [[...this.#node.childNodes].filter((c) => c.nodeType === 3).map((c) => c.data).join(''), ...this.children.map((c) => c.text)].join(' '); }
  // the options of the last focus() (fixtures/log.js records them)
  get focusOptions() { return this.#node.__focusOptions; }
  get tabIndex() { return this.#node.tabIndex; }
  get value() { return this.#node.value; }
  set value(v) { this.#node.value = v; }
  get disabled() { return this.#node.disabled; }
  get dateTime() { return this.#node.getAttribute('datetime') ?? undefined; }
  // style['--indent']: a custom property as the older fake set it, undefined when it is not set
  get style() { const st = this.#node.style; return new Proxy({}, { get: (_, k) => (typeof k === 'string' ? st.getPropertyValue(k) || st[k] || undefined : undefined) }); }
  getBoundingClientRect() { return this.#node.getBoundingClientRect(); }
  get type() { return this.#node.getAttribute('type'); }
  get title() { return this.#node.getAttribute('title') ?? ''; }
  get hidden() { return this.#node.hasAttribute('hidden'); }
  get open() { return this.#node.open; }
  set open(v) { this.#node.open = v; }
  get id() { return this.#node.id; }
  get parentNode() { return this.#wrap(this.#node.parentElement); }
  getAttribute(k) { return this.#node.getAttribute(k); }
  hasAttribute(k) { return this.#node.hasAttribute(k); }
  querySelector(sel) { return this.#wrap(this.#node.querySelector(sel)); }
  querySelectorAll(sel) { return [...this.#node.querySelectorAll(sel)].map((n) => this.#wrap(n)); }
  closest(sel) { return this.#wrap(this.#node.closest(sel)); }
  contains(other) { return this.#node.contains(other?.el ?? other); }
  focus(opts) { actor(() => this.#node.focus(opts)); }
  click() { actor(() => this.#node.click()); }
  // an event on the node, as a test of the older fake DOMs fired it
  fire(type) { actor(() => this.#node.dispatchEvent(new Event(type, { bubbles: type !== 'scroll', cancelable: true }))); }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    const n = this.#node;
    return `<${n.localName}${n.id ? `#${n.id}` : ''}${typeof n.className === 'string' && n.className.trim() ? `.${n.className.trim().split(/\s+/).join('.')}` : ''}>`;
  }
}

// text: 'string' (the fake-dom.js tree: a text node is its string) or 'node' (tree-dom.js: { nodeType: 3, textContent })
export function tree(node, text = 'string') {
  if (!node) return null;
  const cache = wrapped[text];
  if (cache.has(node)) return cache.get(node);
  if (node.nodeType === 3) {
    if (text === 'string') return node.data;
    const t = { nodeType: 3, get textContent() { return node.data; } };
    cache.set(node, t);
    return t;
  }
  const view = new TreeView(node, text);
  cache.set(node, view);
  return view;
}

// -> { root (the .pipeline row), pipeline (the store, render flushed), card(id) }
export async function flowMount({ text = 'string' } = {}) {
  const lib = await loadIsland('flow/index.jsx');
  const store = createPipeline();
  const el = host('pipeline-island');
  lib.act(() => { lib.mountFlow(el, { store }); });
  setActor(lib.act);
  const flushed = (fn) => (...args) => { lib.act(() => { fn(...args); }); };
  const pipeline = { ...store, render: flushed(store.render), setHumanWhere: flushed(store.setHumanWhere), animateMessage: flushed(store.animateMessage), clear: flushed(store.clear) };
  const root = tree(el.querySelector('#pipeline'), text);
  return { root, pipeline, store, act: lib.act, card: (id) => root.querySelector(`[data-node="${id}"]`) ?? undefined };
}

// The lanes list of the Dashboard's work column (src/dash/), the same way: -> { list (the ul), lanes (render
// flushed), messages (the ids its Message buttons sent) }
export async function lanesMount({ text = 'string', canMessage = null } = {}) {
  const lib = await loadIsland('dash/index.jsx');
  const store = createLanes();
  if (canMessage) store.setMessageable(canMessage);
  const messages = [];
  const el = host('lanes-island');
  lib.act(() => { lib.mountLanes(el, { store, onMessage: (id) => messages.push(id) }); });
  setActor(lib.act);
  const lanes = { ...store, render: (...args) => { lib.act(() => { store.render(...args); }); } };
  return { list: tree(el.querySelector('#lanes'), text), lanes, store, messages, act: lib.act };
}
