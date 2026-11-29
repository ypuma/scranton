// The event log island (visualizer/src/log/) in happy-dom, with the harness the log tests had on their own fake DOM:
// a scroll box of VIEW_PX whose rows the filter shows are ROW_PX each (a browser's clamping, scrollIntoView that
// scrolls only as far as needed and says so with a scroll event), rAF frames that wait for frame() when asked, the
// text selection, and the nodes through fixtures/flow.js's tree (arrays, .text, .focusOptions).
import { loadIsland, host } from './islands.js';
import { tree, setActor } from './flow.js';
import { createLog } from '../../../visualizer/public/js/log.js';

export const ROW_PX = 20;
export const VIEW_PX = 100;
export const ENTRY_TS = (seq) => new Date(Date.UTC(2026, 10, 8, 12, 0, seq)).toISOString();

// observers: a ResizeObserver that reports on observe() and whenever show() or resize() change the box, as a
// browser does (fixtures/fake-scroll.js for the older panels); without it the log has none
export async function logHarness({ frames = false, laidOut = true, observers = false } = {}) {
  const lib = await loadIsland('log/index.jsx');
  const queued = [];
  globalThis.requestAnimationFrame = (fn) => { if (frames) queued.push(fn); else fn(); return 0; };
  const watching = [];
  globalThis.ResizeObserver = observers ? class {
    constructor(cb) { this.cb = cb; watching.push(this); }
    // a browser reports the size once on observe(), so the first change seen is a real one
    observe() { this.cb([]); }
    disconnect() { watching.splice(watching.indexOf(this), 1); }
  } : undefined;
  let selection = '';
  globalThis.getSelection = () => selection;
  const focus = HTMLElement.prototype.focus;
  if (!focus.recording) {
    HTMLElement.prototype.focus = Object.assign(function focusing(opts) { this.__focusOptions = opts; return focus.call(this, opts); }, { recording: true });
  }
  const store = createLog();
  const el = host('log-island');
  lib.act(() => { lib.mountLog(el, { store }); });
  setActor(lib.act);
  const $ = (sel) => el.querySelector(sel);
  const table = $('#log');
  const body = $('#log-body');
  const scroller = $('#log-scroll');
  const shown = () => [...body.children].filter((tr) => {
    const f = table.dataset.filter;
    return f === 'all' || (f === 'main' ? tr.dataset.cat !== 'ticks' : tr.dataset.cat === f);
  });
  let top = 0;
  let height = laidOut ? VIEW_PX : 0;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => height, configurable: true },
    scrollHeight: { get: () => (height ? shown().length * ROW_PX : 0), configurable: true },
    scrollTop: { get: () => top, set: (v) => { top = Math.max(0, Math.min(v, scroller.scrollHeight - scroller.clientHeight)); }, configurable: true },
  });
  scroller.bottom = () => scroller.scrollHeight - scroller.clientHeight;
  const observed = () => lib.act(() => { for (const o of [...watching]) o.cb([]); });
  const fireScroll = () => lib.act(() => { scroller.dispatchEvent(new Event('scroll')); });
  HTMLTableRowElement.prototype.scrollIntoView = function scrollIntoView() {
    const at = shown().indexOf(this) * ROW_PX;
    const before = scroller.scrollTop;
    if (at < before) scroller.scrollTop = at;
    else if (at + ROW_PX > before + VIEW_PX) scroller.scrollTop = at + ROW_PX - VIEW_PX;
    if (scroller.scrollTop !== before) scroller.dispatchEvent(new Event('scroll'));
  };
  const flushed = (fn) => (...args) => { lib.act(() => { fn(...args); }); };
  const log = { ...store, render: flushed(store.render), reveal: flushed(store.reveal) };

  let entries = [];
  let keep = Infinity;
  let runId = 'r1';
  const render = () => log.render({ runId, log: entries.slice(-keep) });
  const add = (n, category) => {
    for (let i = 0; i < n; i++) {
      const seq = entries.length + 1;
      entries.push({ seq, ts: ENTRY_TS(seq), source: 'dwight', type: seq % 2 ? 'tool_call' : 'handoff', category: category ?? (seq % 2 ? 'tools' : 'handoffs'), tone: '', text: `row ${seq}` });
    }
    render();
  };
  const t = (node) => tree(node);
  const row = (seq) => t(body.querySelector(`tr[data-seq="${seq}"]`)) ?? undefined;
  const cell = (seq) => row(seq)?.querySelector('.t-detail');
  const cellAt = (seq, col) => row(seq).children[col];
  const stopCells = () => [...body.querySelectorAll('td[tabindex="0"]')].map(t);
  const stops = () => stopCells().map((td) => Number(td.parentNode.dataset.seq));
  const focused = () => Number(document.activeElement?.parentElement?.dataset?.seq);
  // column of the focused cell, -1 when the focus is not on a cell
  const col = () => (document.activeElement?.tagName === 'TD' ? [...document.activeElement.parentElement.children].indexOf(document.activeElement) : -1);
  // a key on what has the focus (or on target): whether the log took it
  const key = (k, mods = {}, target = document.activeElement) => {
    const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods });
    lib.act(() => { (target?.el ?? target).dispatchEvent(ev); });
    return { prevented: ev.defaultPrevented };
  };
  const filter = (name) => lib.act(() => { el.querySelector(`button[data-filter="${name}"]`).click(); });
  const click = (target) => lib.act(() => { (target?.el ?? target).click(); });
  // the old harness started on All; the island starts on Key events
  filter('all');
  return {
    log, store, act: lib.act, table: t(table), body: t(body), scroller, get jump() { return t($('#log-jump')); }, add, row, cell, cellAt, stopCells, stops, focused, col, key, filter, click,
    focus: (node) => lib.act(() => { (node?.el ?? node).focus(); }),
    // what has the focus, as the same wrapper the other helpers give
    active: () => t(document.activeElement),
    scroll: (to) => { scroller.scrollTop = to; fireScroll(); },
    frame: () => lib.act(() => { for (const fn of queued.splice(0)) fn(); }),
    expanded: (seq) => row(seq).children.map((td) => td.getAttribute('aria-expanded')),
    // the rows of the scroll box on screen
    inView: (seq) => {
      const at = (Number(seq) - 1) * ROW_PX;
      return at >= scroller.scrollTop && at + ROW_PX <= scroller.scrollTop + VIEW_PX;
    },
    select: (text) => { selection = text; },
    // the box gets (or loses) its size, what a tab switch or the dashboard appearing does; hidden, it forgets its offset
    show: (on) => {
      height = on ? VIEW_PX : 0;
      if (!on) top = 0;
      observed();
    },
    // the box changes height while shown; a browser clamps the offset and says so with a scroll event before the
    // observer runs (notify false: a render that runs after the change but before the observer does)
    resize: (px, notify = true) => {
      height = px;
      const before = top;
      scroller.scrollTop = before;
      if (top !== before) fireScroll();
      if (notify) observed();
    },
    readBack: (to) => { scroller.scrollTop = to; fireScroll(); },
    // the reducer keeps the newest n rows: the next row pushes the oldest out
    trimTo: (n) => { keep = n; add(1); },
    newRun: (id, n) => { runId = id; entries = []; keep = Infinity; add(n); },
  };
}
