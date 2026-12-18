// The Messages transcript: one item per chat message with its route, delivery state and time; a long one opens with
// Show all. It follows the newest message unless the reader scrolled back, and keeps their place while the tab is
// hidden and has no box. Drawn from public/js/chat-panel.js.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FOLLOW_SLACK_PX } from '/js/chat-panel.js';
import { useStore } from '../use-store.js';

function Message({ m, open, onToggle }) {
  return (
    <li className="msg" data-delivery={m.delivery} data-human={String(m.human)} data-expanded={open ? '' : undefined}>
      <div className="msg-head">
        <span className="msg-route mono" title={m.route}><b>{m.from}</b>{' -> '}<b>{m.to}</b></span>
        {m.milestone && <span className="msg-ms mono">{m.milestone}</span>}
        <span className="badge msg-state" data-tone={m.tone} title={m.stateTitle}>{m.state}</span>
        <span className="msg-time mono" title={m.ts}>{m.time}</span>
      </div>
      <p className="msg-text">{m.text}</p>
      {m.truncated && <p className="msg-reason">{m.truncated}</p>}
      {m.long && <button type="button" className="msg-more" data-toggle={m.id} aria-expanded={open} onClick={onToggle}>{open ? 'Show less' : 'Show all'}</button>}
      {m.reason && <p className="msg-reason">{m.reason}</p>}
    </li>
  );
}

// skips the first run of an effect: it answers a count that went up, not the one it started with
function useBumped(value, fn) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    fn();
  }, [value]);
}

export function MessagesList({ store, active = true }) {
  const snap = useStore(store, active);
  const scroller = useRef(null);
  const [expanded, setExpanded] = useState(() => new Set());
  const [chat, setChat] = useState(null);
  const r = useRef({ follow: true, readTop: 0, lastHeight: 0, ids: new Set(), added: false, stick: false, measure: false }).current;
  // another run or another chat: nothing opened carries over, and the newest message is followed again
  const key = `${snap.epoch}:${snap.runId ?? ''}`;
  if (key !== chat) {
    setChat(key);
    setExpanded(new Set());
    r.follow = true;
    r.ids = new Set();
  }
  // A hidden tab has no box: every measurement is 0, so it would always read as at the bottom.
  const laidOut = () => (scroller.current?.clientHeight ?? 0) > 0;
  const atBottom = () => {
    const el = scroller.current;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  };
  const toBottom = () => {
    if (!scroller.current) return;
    scroller.current.scrollTop = scroller.current.scrollHeight;
    r.follow = true;
  };
  // before the page changes: follow, not only the position (a box that just shrank, the composer grown on focus,
  // is off the bottom)
  if (snap.messages.some((m) => !r.ids.has(m.id))) {
    r.added = true;
    r.stick = r.follow || (laidOut() && atBottom());
  }
  r.ids = new Set(snap.messages.map((m) => m.id));
  useLayoutEffect(() => {
    if (r.added) {
      r.added = false;
      if (r.stick) toBottom();
    }
    // opening a message near the end is reading it: the next one must not scroll it away
    if (r.measure) {
      r.measure = false;
      if (laidOut()) r.follow = atBottom();
    }
  });
  const showAgain = () => {
    if (!laidOut()) return;
    if (r.follow) toBottom();
    else scroller.current.scrollTop = r.readTop;
  };
  useBumped(snap.reveal, showAgain);
  useBumped(snap.bottom, toBottom);
  useBumped(snap.scroll, () => scroller.current?.closest('.tabpanel')?.scrollIntoView({ block: 'nearest' }));
  // shown again without a tab switch (the dashboard appears with the first run): the same as a tab switch. Any
  // other resize (composer focus, the window) keeps a follower on the newest message.
  useEffect(() => {
    if (!globalThis.ResizeObserver) return undefined;
    const ro = new ResizeObserver(() => {
      const h = scroller.current.clientHeight;
      if (h > 0 && r.lastHeight === 0) {
        store.composer.seen();
        showAgain();
      } else if (h > 0 && r.follow) toBottom();
      r.lastHeight = h;
    });
    ro.observe(scroller.current);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    if (!laidOut()) return;
    r.follow = atBottom();
    r.readTop = scroller.current.scrollTop;
  };
  const toggle = (id) => {
    r.measure = true;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return (
    <div className="chat-scroll" id="chat-scroll" tabIndex={0} aria-label="Message transcript, newest at the bottom" ref={scroller} onScroll={onScroll}>
      <ol className="chat-list" id="chat-list">
        {snap.messages.map((m) => <Message key={m.id} m={m} open={expanded.has(m.id)} onToggle={() => toggle(m.id)} />)}
      </ol>
      <p className="log-empty" id="chat-empty" hidden={snap.messages.length > 0}>No messages yet</p>
    </div>
  );
}
