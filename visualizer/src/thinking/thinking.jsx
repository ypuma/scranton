// The Thinking view: every agent of the run on screen in a column of its own, side by side, with what it reasoned,
// wrote and called, oldest first, and the block it is writing now at the end; a strip of chips names the agents,
// and one agent can have the whole width. Each column follows its newest block unless the reader scrolled back,
// keeps the blocks the reader opened, and holds its place while a block folds. Drawn from public/js/thinking-view.js.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LABEL, ALONE_ICON, thinkingSummary, thinkingNote } from '/js/thinking-view.js';
import { groupTools, entryText, columnText } from '/js/thoughts.js';
import { jsonPayload, countLines, looksStructured, isFoldable } from '/js/long-text.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { formatWhen } from '/js/format.js';
import { useStore } from '../use-store.js';
import { CopyButton, RichText } from '../shared/text.jsx';
import { FoldMore, clampOf } from '../shared/fold.jsx';

const FOLLOW_SLACK_PX = 24;
const EDGE_SLACK_PX = 4;

const Icon = ({ d }) => <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const When = ({ ts, className }) => <time className={className} dateTime={ts} title={ts}>{formatWhen(ts)}</time>;

function TextBlock({ x, open, pinned, onToggle, at }) {
  const lines = countLines(jsonPayload(x.text) ?? x.text);
  return (
    <article className="think-item copy-host" data-kind={x.kind} ref={at}>
      <div className="think-item-head">
        <span className="think-label">{LABEL[x.kind]}</span>
        {x.ts && <When ts={x.ts} className="chat-time mono" />}
        <CopyButton text={x.text} what={LABEL[x.kind].toLowerCase()} />
      </div>
      <div className="think-body md" data-clamp={clampOf({ lines, open, pinned })}><RichText text={x.text} /></div>
      {x.cut && <p className="chat-note">This block was shortened.</p>}
      <FoldMore lines={lines} open={open} pinned={pinned} onToggle={onToggle} />
    </article>
  );
}

// a run of tool calls: one list, a line per call
function ToolsBlock({ x, open, pinned, onToggle, at }) {
  const lines = x.calls.length;
  return (
    <section className="think-item copy-host" data-kind="tools" aria-label={`${x.calls.length} tool call${x.calls.length === 1 ? '' : 's'}`} ref={at}>
      <ul className="think-tools" data-clamp={clampOf({ lines, open, pinned })}>
        {x.calls.map((t) => <li key={t.id} className="think-tool">{t.ts ? <When ts={t.ts} className="think-tool-time" /> : <span className="think-tool-time" />}<span className="think-tool-text">{t.text}</span></li>)}
      </ul>
      <FoldMore lines={lines} open={open} pinned={pinned} onToggle={onToggle} />
      <CopyButton text={entryText(x)} what="tool calls" />
    </section>
  );
}

// the block that is being written: its text replaced as it grows
function OpenBlock({ o }) {
  const body = `${o.cut ? '... ' : ''}${o.body}`;
  return (
    <article className="think-item copy-host" data-open="true" data-kind={o.kind} data-payload={String(looksStructured(o.body))}>
      <div className="think-item-head">
        <span className="think-label">{o.label}</span><span className="think-now">now</span>
        <CopyButton text={body} what="the block being written" />
      </div>
      {/* a plan or a result that arrives as JSON reads as code from its first line on */}
      <div className="think-body"><p className="think-text">{body}</p></div>
    </article>
  );
}

function Column({ col, alone, many, think }) {
  const scroll = useRef(null);
  const jumpRef = useRef(null);
  // the blocks the human opened or closed one by one, and how every other long block stands
  const [folds, setFolds] = useState(() => new Map());
  const [allOpen, setAllOpen] = useState(false);
  const [jump, setJump] = useState(true);
  // follow the newest block unless the reader scrolled back; kept while the column has no box
  const r = useRef({ follow: true, held: false, readTop: 0, seen: false, restore: null }).current;
  const laidOut = () => (scroll.current?.clientHeight ?? 0) > 0;
  const atBottom = () => scroll.current.scrollHeight - scroll.current.scrollTop - scroll.current.clientHeight <= FOLLOW_SLACK_PX;
  const showJump = () => {
    const hide = r.follow || !col.live;
    // the button is about to go: the column it belongs to takes the focus, not the page
    if (hide && document.activeElement === jumpRef.current) scroll.current.focus({ preventScroll: true });
    setJump(hide);
  };
  const toBottom = () => {
    scroll.current.scrollTop = scroll.current.scrollHeight;
    r.follow = true;
    r.held = false;
    showJump();
  };
  // Folding is reading, not new output: the place is taken before the page changes and given back after it.
  const hold = (anchor = null) => {
    const top = scroll.current.scrollTop;
    const offset = laidOut() && anchor ? anchor.getBoundingClientRect().top - scroll.current.getBoundingClientRect().top + top : top;
    r.follow = false;
    r.held = true;
    r.restore = () => {
      scroll.current.scrollTop = Math.min(top, Math.max(0, offset));
      r.readTop = scroll.current.scrollTop;
      showJump();
    };
  };
  const entries = groupTools(col.items);
  const isOpen = (id) => folds.get(id) ?? allOpen;
  const toggle = (id, anchor) => (on) => {
    hold(anchor);
    setFolds((prev) => new Map(prev).set(id, on));
  };
  const long = entries.filter((x) => isFoldable(x.kind === 'tools' ? x.calls.length : countLines(jsonPayload(x.text) ?? x.text)));
  const all = long.length > 0 && long.every((x) => isOpen(x.id));
  useLayoutEffect(() => {
    if (r.restore) {
      const restore = r.restore;
      r.restore = null;
      restore();
      return;
    }
    // on screen again (the view was closed, or another agent had the width): a reader gets the place they left
    const shown = laidOut();
    if (shown && !r.seen && !r.follow) scroll.current.scrollTop = r.readTop;
    r.seen = shown;
    if (r.follow) toBottom();
    else showJump();
  });
  const onScroll = () => {
    if (!laidOut()) return;
    r.follow = !r.held && atBottom();
    r.readTop = scroll.current.scrollTop;
    showJump();
  };
  // a real scroll gesture may resume following; the scroll events of a fold's layout may not
  const gesture = () => { r.held = false; };
  const blocks = useRef(new Map());
  return (
    <section className="think-col" data-col={col.id} data-status={col.status} data-live={String(col.live)} aria-label={`${col.name}${col.role ? `, ${col.role}` : ''}`} hidden={Boolean(alone) && alone !== col.id}>
      <header className="think-head">
        <div className="act-head">
          <span className="act-glyph" aria-hidden="true">{STATUS_GLYPH[col.status] ?? '○'}</span>
          {/* what the agent does and the id of the instance are a hover away */}
          <h3 className="think-name" title={[col.name, col.about].filter(Boolean).join(': ')}>{col.name}</h3>
          <span className="act-role" title={col.role}>{col.role}</span>
          <span className="act-status">{col.status}</span>
        </div>
        <div className="think-sub">
          <p className="think-line" title={col.line}>{col.line}</p>
          <div className="think-col-tools">
            <button type="button" className="msg-more think-expand" hidden={long.length === 0} data-all={String(all)}
              onClick={() => { hold(); setAllOpen(!all); setFolds(new Map()); }}>{all ? 'Collapse all' : 'Expand all'}</button>
            <CopyButton text={columnText(col)} what={`all of ${col.name}`} label="Copy all" />
            <button type="button" className="icon-btn think-only" hidden={!many} aria-pressed={alone === col.id} aria-label={`Show only ${col.name}`}
              title={alone === col.id ? 'Show all agents side by side' : `Show only ${col.name}`} onClick={(ev) => { think.only(col.id); ev.currentTarget.focus(); }}><Icon d={ALONE_ICON} /></button>
          </div>
        </div>
      </header>
      {/* it grows many times a second while its agent works: never read out as it changes */}
      <div className="think-scroll" tabIndex={0} aria-live="off" aria-label={`What ${col.name} thought and did, oldest first`} ref={scroll}
        onScroll={onScroll} onWheel={gesture} onTouchMove={gesture} onPointerDown={gesture}
        onKeyDown={(ev) => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(ev.key)) gesture(); }}>
        <p className="placeholder" hidden={entries.length > 0 || Boolean(col.open)}>Nothing recorded for this agent.</p>
        {entries.map((x, i) => {
          // the newest block of an agent at work may still grow and is the one being read: it is not folded
          const pinned = col.live && !col.open && i === entries.length - 1;
          const props = { x, open: isOpen(x.id), pinned, onToggle: (on) => toggle(x.id, blocks.current.get(x.id))(on), at: (n) => { if (n) blocks.current.set(x.id, n); } };
          return x.kind === 'tools' ? <ToolsBlock key={x.id} {...props} /> : <TextBlock key={x.id} {...props} />;
        })}
        {col.open && <OpenBlock o={col.open} />}
      </div>
      <button type="button" className="jump" hidden={jump} ref={jumpRef} onClick={toBottom}>Jump to latest</button>
    </section>
  );
}

export function ThinkingView({ think }) {
  const s = useStore(think);
  const cols = useRef(null);
  const { runId = null, columns = [], off = false, live = false } = s.data;
  const note = thinkingNote({ runId, columns, off, live });
  const many = columns.length >= 2;
  useEffect(() => {
    if (s.focus.to) document.getElementById(s.focus.to)?.focus();
    else if (s.focus.chip) document.querySelector(`.think-chip[data-chip="${CSS.escape(s.focus.chip)}"]`)?.focus();
  }, [s.focus.seq]);
  // which side of the strip of columns has more: the stylesheet fades that edge
  const edges = () => {
    const el = cols.current;
    if (!el) return;
    const room = el.scrollWidth - el.clientWidth;
    const start = el.scrollLeft > EDGE_SLACK_PX;
    const end = room - el.scrollLeft > EDGE_SLACK_PX;
    el.dataset.more = start && end ? 'both' : start ? 'start' : end ? 'end' : 'none';
  };
  useLayoutEffect(edges);
  useEffect(() => {
    if (!globalThis.ResizeObserver || !cols.current) return undefined;
    const ro = new ResizeObserver(edges);
    ro.observe(cols.current);
    return () => ro.disconnect();
  }, []);
  // side by side a chip brings its column into view; while one agent has the width it is the one shown
  const chip = (id) => (s.alone ? think.pick(id) : cols.current?.querySelector(`[data-col="${CSS.escape(id)}"]`)?.scrollIntoView({ inline: 'start', block: 'nearest' }));
  return (
    <section className="think" id="think-view" aria-labelledby="think-title" hidden={!s.open}>
      <header className="think-top">
        <h2 id="think-title" tabIndex={-1}>Thinking</h2>
        <span className="section-aside" id="think-aside">{thinkingSummary(columns)}</span>
        <button type="button" className="icon-btn think-close" id="think-close" aria-label="Close the Thinking view" title="Close the Thinking view" onClick={() => think.leave()}>
          <Icon d="M4 4l8 8M12 4l-8 8" />
        </button>
      </header>
      <div className="think-strip" role="group" aria-label="Agents of this run" hidden={columns.length < 2}>
        <button type="button" className="think-chip think-chip-all" hidden={!s.alone} onClick={() => think.everyone()}>All agents</button>
        {columns.map((c) => {
          // the chip says it short; its name and its tooltip say it in full
          const about = [c.name, c.role, c.status].filter(Boolean).join(', ');
          return (
            <button key={c.id} type="button" className="think-chip" data-chip={c.id} data-status={c.status} data-live={String(c.live)} title={about} aria-label={about}
              aria-current={s.alone === c.id ? 'true' : undefined} onClick={() => chip(c.id)}>
              <span className="think-chip-glyph" aria-hidden="true">{STATUS_GLYPH[c.status] ?? '○'}</span><span className="think-chip-name">{c.short ?? c.name}</span>
            </button>
          );
        })}
      </div>
      <p className="think-note" id="think-note" hidden={!note}>{note}</p>
      {/* one agent, alone by choice or because it is the only one, is a reading column in the middle */}
      <div className="think-cols" id="think-cols" ref={cols} hidden={columns.length === 0} data-mode={s.alone || columns.length === 1 ? 'one' : 'all'} onScroll={edges}>
        {columns.map((c) => <Column key={`${s.epoch}:${c.id}`} col={c} alone={s.alone} many={many} think={think} />)}
      </div>
    </section>
  );
}
