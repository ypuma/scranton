// The Chat view island (visualizer/src/chat-view/) in happy-dom, with the harness its tests had on the tree fake DOM:
// a scroll box of VIEW_PX where each entry is a row of ROW_PX (a browser's clamping), a ResizeObserver that reports
// on observe() and when the box shows, hides or changes height, and the nodes through fixtures/flow.js's tree in
// the tree-dom shape (text nodes as { nodeType: 3 }). The store's render, reset, reveal and toBottom are flushed.
import { loadIsland, host } from './islands.js';
import { tree, setActor } from './flow.js';
import { createChatView } from '../../../visualizer/public/js/chat-view.js';
import { createChatLive } from '../../../visualizer/public/js/chat-live.js';

export const ROW_PX = 20;
export const VIEW_PX = 100;

// options: what createChatView takes; live: a chat-live.js store (a quiet one by default)
export async function chatViewMount(options, { live = createChatLive(), visible } = {}) {
  const lib = await loadIsland('chat-view/index.jsx');
  const watching = [];
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; watching.push(this); }
    // a browser reports the size once on observe(), so the first change seen is a real one
    observe() { this.cb([]); }
    disconnect() { watching.splice(watching.indexOf(this), 1); }
  };
  const store = createChatView(options);
  const el = host('chat-view-island');
  lib.act(() => { lib.mountChatView(el, { store, live, visible }); });
  setActor(lib.act);
  const scroller = el.querySelector('#chat-view-scroll');
  let top = 0;
  let height = VIEW_PX;
  const rows = () => el.querySelectorAll('.chat-entry').length;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => height, configurable: true },
    scrollHeight: { get: () => (height ? rows() * ROW_PX : 0), configurable: true },
    scrollTop: { get: () => top, set: (v) => { top = Math.max(0, Math.min(v, scroller.scrollHeight - scroller.clientHeight)); }, configurable: true },
  });
  scroller.bottom = () => scroller.scrollHeight - scroller.clientHeight;
  scroller.fire = (type) => lib.act(() => { scroller.dispatchEvent(new Event(type)); });
  const observed = () => lib.act(() => { for (const o of [...watching]) o.cb([]); });
  const flushed = (fn) => (...args) => { let out; lib.act(() => { out = fn(...args); }); return out; };
  const view = { ...store, render: flushed(store.render), reset: flushed(store.reset), reveal: flushed(store.reveal), toBottom: flushed(store.toBottom) };
  return {
    lib, store, view, live: { ...live, render: flushed(live.render), reset: flushed(live.reset) }, scroller,
    $: (id) => tree(document.getElementById(id), 'node'),
    list: tree(el.querySelector('#chat-view-list'), 'node'),
    // the box gets (or loses) its size, what the view switch does; hidden, it forgets its offset
    show: (on) => {
      height = on ? VIEW_PX : 0;
      if (!on) top = 0;
      observed();
    },
    // the box changes height while shown; a browser clamps the offset and says so with a scroll event first
    // (notify false: a render that runs after the change but before the observer does)
    resize: (px, notify = true) => {
      height = px;
      const before = top;
      scroller.scrollTop = before;
      if (top !== before) scroller.fire('scroll');
      if (notify) observed();
    },
    readBack: (to) => { scroller.scrollTop = to; scroller.fire('scroll'); },
    // a promise the view awaits (an earlier run loading) settles, and React draws what followed
    // (setImmediate: a test may mock setTimeout)
    settle: () => lib.act(async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); }),
  };
}
