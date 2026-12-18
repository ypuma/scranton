// Follow a growing transcript until the reader scrolls back. Keep the top visible entry
// at its offset when the column reflows. Only scroll and resize events measure a reader's place.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FOLLOW_SLACK_PX } from '/js/chat-view.js';

// Runs and their direct entries are in document order. Avoid walking every DOM node on scroll.
function firstVisible(parent, top) {
  const items = parent.children;
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rect = items[mid].getBoundingClientRect();
    if (!rect.height && items[mid].dataset.docked) {
      // The exact same question may already be visible in the decision panel.
      const prev = items[mid - 1];
      if (!prev || prev.getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    } else if (rect.bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  return items[lo];
}

function anchorAt(list, box) {
  const top = box.getBoundingClientRect().top;
  // A sliver of the preceding line can cross the top as glyphs are rounded.
  const inside = top + 2;
  const run = firstVisible(list, inside);
  let node = run && firstVisible(run, inside);
  if (node?.open) node = firstVisible(node, inside) ?? node;
  if (node?.classList.contains('chat-slice')) node = firstVisible(node, inside) ?? node;
  node ??= run;
  return node && { node, offset: node.getBoundingClientRect().top - top };
}

function position(scroller, list, button, setJump) {
  let follow = true;
  let top = 0;
  let height = 0;
  let interacted = false;
  let lastInput = -Infinity;
  let anchor;
  const unread = new Set();
  let toggling = false;
  const seen = new Set();

  function publish() {
    if (follow) {
      unread.clear();
      anchor = null;
      if (document.activeElement === button.current) scroller.current.focus({ preventScroll: true });
    }
    const next = { follow, unseen: unread.size };
    setJump((prev) => prev.follow === next.follow && prev.unseen === next.unseen ? prev : next);
  }

  function pin() {
    const el = scroller.current;
    height = el.clientHeight;
    if (el.scrollHeight - el.scrollTop > height) el.scrollTop = el.scrollHeight;
    top = el.scrollTop; // clamped by the browser before its asynchronous scroll event
    follow = true;
    publish();
  }

  function restore() {
    const el = scroller.current;
    if (!el?.clientHeight || toggling) return;
    if (follow) return pin();
    let target = top;
    if (anchor && list.current.contains(anchor.node)) {
      target = el.scrollTop + anchor.node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    }
    if (Math.abs(el.scrollTop - target) > 0.5) el.scrollTop = target;
    top = el.scrollTop;
  }

  function stillReading(runId) {
    if (!runId) return true;
    const toggle = [...list.current.querySelectorAll('.chat-run-expand')].find(el => el.dataset.runId === runId);
    if (!toggle) return false;
    const view = scroller.current.getBoundingClientRect();
    const rect = toggle.getBoundingClientRect();
    return !view.height || (rect.top < view.bottom && rect.bottom > view.top);
  }

  function read() {
    toggling = false;
    const el = scroller.current;
    if (!el.clientHeight) return;
    top = el.scrollTop;
    height = el.clientHeight;
    follow = el.scrollHeight - top - el.clientHeight <= FOLLOW_SLACK_PX;
    if (!follow) anchor = anchorAt(list.current, el);
    publish();
  }

  return {
    pin, restore, read,
    opening() { toggling = true; },
    interact() { interacted = true; lastInput = performance.now(); },
    focus: () => scroller.current.focus({ preventScroll: true }),
    atStart: () => !follow && scroller.current.scrollTop < 1,
    scrolling: () => !follow && performance.now() - lastInput < 150,
    scroll() {
      const el = scroller.current;
      if (!el.clientHeight || toggling) return;
      // Restoring an anchor clamps the browser offset to device pixels. Capturing
      // its resulting scroll event as fresh input would accumulate rounding drift.
      if (!follow && !interacted && el.scrollTop === top) return;
      // A late event from pin() can arrive after the dock grows, before ResizeObserver.
      // WebKit can also clamp the old position while swapping panels. A gesture
      // or keyboard action during that resize still gets to move the reader up.
      const resized = height !== el.clientHeight && !interacted;
      interacted = false;
      if (follow && (resized || el.scrollTop >= top - 1)) pin();
      else read();
    },
    update(s, prev) {
      if (s.epoch !== prev?.epoch) {
        seen.clear();
        interacted = false;
        follow = true;
        toggling = false;
      }
      if (s.groups !== prev?.groups) {
        const remaining = new Set(unread);
        for (const g of s.groups) {
          for (const { x } of g.entries) {
            if (!g.earlier) remaining.delete(x.id);
            if (seen.has(x.id)) continue;
            seen.add(x.id);
            if (!follow && !g.earlier) unread.add(x.id);
          }
        }
        for (const id of remaining) unread.delete(id);
      }
      if (!prev || s.epoch !== prev.epoch || s.bottom !== prev.bottom) pin();
      else if (s.measure !== prev.measure && stillReading(s.reading)) read();
      else {
        restore();
        publish();
      }
    },
  };
}

export function useTranscriptPosition(s, live) {
  const scroller = useRef(null);
  const list = useRef(null);
  const jumpRef = useRef(null);
  const prev = useRef(null);
  const [jump, setJump] = useState({ follow: true, unseen: 0 });
  const reader = useMemo(() => position(scroller, list, jumpRef, setJump), []);
  const held = scroller.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (held && !scroller.current.contains(document.activeElement)) scroller.current.focus({ preventScroll: true });
    reader.update(s, prev.current);
    prev.current = s;
  }, [s, live, jump.follow, reader]);
  useLayoutEffect(() => {
    if (!globalThis.ResizeObserver) return undefined;
    // Offscreen history reuses its measured heights. A new line width invalidates
    // all those measurements, including sections the reader has never revisited.
    let width = list.current.clientWidth;
    const ro = new ResizeObserver(() => {
      const current = list.current;
      if (!current) return;
      const next = current.clientWidth;
      if (width && next && width !== next) {
        for (const block of current.querySelectorAll('.chat-slice')) block.style.contentVisibility = '';
      }
      if (next) width = next;
      reader.restore();
    });
    ro.observe(scroller.current);
    ro.observe(list.current);
    return () => ro.disconnect();
  }, [reader]);
  return { scroller, list, jumpRef, reader, jump };
}
