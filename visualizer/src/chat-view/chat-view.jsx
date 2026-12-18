// The Chat view's transcript: a chat's runs as one conversation (public/js/chat-view.js), the agents working now at
// its end (chat-live.js), and Jump to latest. It follows the newest entry unless the reader scrolled back, keeps
// their place while the view is hidden, and never answers anything itself.
import { memo, useLayoutEffect, useRef, useState } from 'react';
import { useTranscriptPosition } from './position.js';
import { splitKeyword, keywordWords, isLong, entryLabel, REPLY_LABEL } from '/js/chat-entries.js';
import { formatWhen } from '/js/format.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { useStore } from '../use-store.js';
import { CopyButton, RichText } from '../shared/text.jsx';
import { Mark } from '../shared/mark.jsx';
import { PlanBrief } from '../shared/plan.jsx';

function Time({ ts }) {
  if (!ts) return null;
  return <time className="chat-time mono" dateTime={ts} title={ts}>{formatWhen(ts)}</time>;
}

function Head({ x, keyword, copy }) {
  // the keyword in the run panel's words; the protocol word stays at hand for whoever looks for it
  const waiting = !keyword && x.kind === 'question' && x.tone === 'warn';
  return (
    <div className="chat-head">
      {x.kind === 'reply' && <Mark />}
      {x.kind === 'reply' && <span className="chat-kind">{REPLY_LABEL[x.replyKind] ?? 'Reply'}</span>}
      <span className="chat-who">{x.who?.name || 'Scranton'}</span>
      {x.kind !== 'reply' && x.who?.title && <span className="chat-role">{x.who.title}</span>}
      {x.kind !== 'reply' && x.context && <span className="chat-context">{x.context}</span>}
      {keyword && <span className="badge chat-keyword" data-tone="quiet" data-keyword={keyword} title={`[${keyword}]`}>{keywordWords(keyword)}</span>}
      {waiting && <span className="badge" data-tone="loud">waiting for an answer</span>}
      <Time ts={x.ts} />
      {copy}
    </div>
  );
}

// cont: the entry follows its speaker's label line (chat-entries.js followers), so it does without its own
const Entry = memo(function Entry({ item, open, store, plan }) {
  const { x, cont, offer } = item;
  // one quiet line: who, where, what
  if (x.kind === 'activity') {
    const text = [x.who?.name, x.context, x.text].filter(Boolean).join(' · ');
    const prefix = [x.who?.name, x.context].filter(Boolean).join(' · ');
    return (
      <p className="chat-entry" data-entry={x.id} data-kind={x.kind} data-cont={String(cont)} data-tone={x.tone || undefined}>
        <span className="chat-act" title={x.keyword ? `${text} [${x.keyword}]` : text}>
          {cont ? <>{prefix && <span className="sr-only">{`${prefix} · `}</span>}{x.text ?? ''}</> : text}
        </span>
        <time className="chat-time mono" title={x.ts ?? ''}>{x.ts ? formatWhen(x.ts) : ''}</time>
      </p>
    );
  }
  const model = x.kind === 'agent' || x.kind === 'reply';
  const { text, keyword } = x.kind === 'agent' ? splitKeyword(x.text) : { text: x.text ?? '', keyword: null };
  // what a run hands over (a reply, an agent's final message) can be taken along as it was written
  const copyable = Boolean(text.trim()) && (x.kind === 'reply' || x.final === true);
  // an entry that carries a plan (the planner's message) is read as one, not as a long line of JSON
  const planned = Boolean(plan) && Array.isArray(x.plan) && x.plan.length > 0;
  // a plan shown as its titles is short whatever the length of the JSON it came as
  const brief = Boolean(plan?.brief && planned);
  const long = !brief && isLong(text);
  return (
    <article className={copyable ? 'chat-entry copy-host' : 'chat-entry'} data-entry={x.id} data-kind={x.kind} data-cont={String(cont)} data-tone={x.tone || undefined}
      data-docked={x.docked || undefined} aria-label={entryLabel(x)} data-final={x.kind === 'agent' ? String(x.final === true) : undefined} data-long={String(long)} data-open={open ? '' : undefined}>
      <Head x={x} keyword={keyword} copy={copyable && <CopyButton text={text} what={x.kind === 'reply' ? `the ${(REPLY_LABEL[x.replyKind] ?? 'Reply').toLowerCase()}` : 'this message'} />} />
      {text.trim() && (
        // what a person typed is shown as typed; what a model wrote goes through the Markdown subset
        <div className={model ? 'chat-body md' : 'chat-body'}>
          {planned ? <>
            <PlanBrief items={x.plan} />
            {/* the message as the planner wrote it, JSON and all, for whoever wants to read or copy it */}
            {brief && open && <div className="chat-raw"><RichText text={text} /></div>}
          </> : model ? <RichText text={text} /> : text}
        </div>
      )}
      {text.trim() && planned && plan.open && <button type="button" className="btn btn-small chat-plan" data-plan={x.id} onClick={() => store.openPlan()}>Open the plan</button>}
      {(long || (brief && text.trim())) && (
        <button type="button" className="msg-more" data-toggle={x.id} aria-expanded={open} onClick={() => store.toggle(x.id)}>
          {brief ? (open ? 'Hide the raw message' : 'Show the raw message') : open ? 'Show less' : 'Show more'}
        </button>
      )}
      {x.truncated && <p className="chat-note">This text was shortened.</p>}
      {x.kind === 'reply' && x.context && <p className="chat-outcome">{x.context}</p>}
      {offer && <button type="button" className="btn btn-small chat-ask" data-ask={x.id} onClick={() => store.ask(x.id)}>{offer}</button>}
    </article>
  );
});

function Tools({ g, store }) {
  const t = g.tools;
  return (
    <div className="chat-run-tools">
      <button type="button" className="msg-more chat-run-expand" data-run-id={g.runId} aria-expanded={t.open} aria-busy={t.loading} onClick={() => store.toggleRun(g.runId)}>
        {t.loading ? 'Loading agent messages...' : t.open ? 'Hide agent messages' : 'Show agent messages'}
      </button>
      {/* the outcome of a load the human asked for; the transcript itself is no live region */}
      <span className="chat-run-note" role="status">{t.note}</span>
    </div>
  );
}

// Give the newest part of a large replay one frame of its own. A stable end id
// per batch lets WebKit lay out the newly inserted siblings independently.
const BATCH = 64;
function useHistory(g, active, reader) {
  const [ends] = useState(() => {
    if (g.earlier || g.entries.length <= 360) return null;
    const ids = new Set();
    for (let i = g.entries.length - 1; i > 0; i -= BATCH) ids.add(g.entries[i].x.id);
    return ids;
  });
  const [cursor, setCursor] = useState(() => ends && g.entries.at(-BATCH).x.id);
  const index = cursor && !g.earlier ? g.entries.findIndex(item => item.x.id === cursor) : 0;
  const pending = index > 0;
  // A new tail event every frame must not keep cancelling the scheduled prepend.
  const nextId = index > BATCH ? g.entries[index - BATCH].x.id : null;
  const filling = useRef(false);
  const finish = () => { filling.current = true; setCursor(null); };
  useLayoutEffect(() => {
    if (filling.current) reader.restore();
    filling.current = false;
    if (!active || !pending) return undefined;
    let frame;
    function next() {
      if (reader.atStart() || nextId == null) return finish();
      if (reader.scrolling()) {
        frame = requestAnimationFrame(next);
        return;
      }
      filling.current = true;
      setCursor(nextId);
    }
    frame = requestAnimationFrame(next);
    return () => cancelAnimationFrame(frame);
  }, [pending, nextId, active, reader]);
  return { ends, index: Math.max(0, index), finish };
}

// Measure once before allowing the browser to skip offscreen layout. Keep
// the actual entries in the document for selection and find-in-page.
function HistorySlice({ children }) {
  const box = useRef(null);
  useLayoutEffect(() => {
    const node = box.current;
    const height = node.getBoundingClientRect().height;
    if (height && globalThis.ResizeObserver) {
      node.style.containIntrinsicBlockSize = 'auto ' + height + 'px';
      node.style.contentVisibility = 'auto';
    }
  }, []);
  return <section ref={box} role="presentation" className="chat-slice">{children}</section>;
}

function batches(rows, ends, draw) {
  if (!ends) return rows.map(draw);
  const blocks = [];
  let page = [];
  for (const item of rows) {
    page.push(draw(item));
    if (ends.has(item.x.id)) {
      blocks.push(<HistorySlice key={'batch-' + item.x.id}>{page}</HistorySlice>);
      page = [];
    }
  }
  if (page.length) blocks.push(<section key="latest" role="presentation" className="chat-slice">{page}</section>);
  return blocks;
}

const Run = memo(function Run({ g, expanded, plan, day, store, reader, follow, active }) {
  const { ends, index, finish } = useHistory(g, active, reader);
  const draw = item => <Entry key={item.x.id} item={item} open={expanded.has(item.x.id)} store={store} plan={plan} day={day} />;
  // Only fold routine work between request and reply. A reply must not reparent
  // a message being read. Already folded exchanges stay folded on scroll.
  const unfolded = useRef(false);
  const request = g.entries[0]?.x.kind === 'request';
  const reply = g.entries.at(-1)?.x;
  const work = g.entries.slice(1, -1);
  const fold = (follow || !unfolded.current) && !g.tools && request && reply?.kind === 'reply' && reply.tone === 'ok'
    && (work.length >= 3 || work.some(({ x }) => x.kind === 'agent' && x.text?.trim() && x.text.trim() === reply.text?.trim()))
    && work.every(({ x, offer }) => (x.kind === 'activity' || x.kind === 'agent')
      && (!x.tone || x.tone === 'ok') && !x.plan?.length && !offer);
  useLayoutEffect(() => { unfolded.current = !fold; });
  const items = [];
  if (request) items.push(draw(g.entries[0]));
  const start = Math.max(index, request ? 1 : 0);
  if (fold) {
    const label = work.length === 1 ? work[0].x.who?.name || '1 step' : work.length + ' steps';
    items.push(
      <details className="work-log" key="work" onToggle={reader.read}>
        <summary onClick={() => { reader.opening(); if (index) finish(); }}>Agent activity · {label}</summary>
        {batches(g.entries.slice(start, -1), ends, draw)}
      </details>,
      draw(g.entries.at(-1)),
    );
  } else {
    if (index) items.push(<button type="button" className="msg-more" key="fill" onClick={() => { reader.focus(); finish(); }}>
      Show all earlier messages now
    </button>);
    items.push(...batches(g.entries.slice(start), ends, draw));
  }
  if (g.tools) items.splice(Math.min(1, items.length), 0, <Tools key="tools" g={g} store={store} />);
  return <section className="chat-run" data-run-id={g.runId} aria-busy={index ? true : undefined}>{items}</section>;
});

const LiveEntry = memo(function LiveEntry({ a, canThink, live }) {
  const body = useRef(null);
  const t = a.text;
  // the newest lines are the ones to read: the box shows its end
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = body.current.scrollHeight; });
  return (
    <article className="chat-live-entry" data-status={a.status} data-kind={t?.kind} aria-label={`${a.name}, ${a.role}, working: ${a.line}`}>
      <div className="chat-head">
        <span className="chat-live-glyph" aria-hidden="true">{STATUS_GLYPH[a.status] ?? '●'}</span>
        <span className="chat-who">{a.name}</span><span className="chat-role">{a.role}</span><span className="chat-live-line" title={a.line}>{a.line}</span>
      </div>
      <span className="chat-live-label" hidden={!t}>{t?.label}</span>
      <p className="chat-live-body mono" aria-live="off" hidden={!t} ref={body}>{t ? `${t.cut ? '... ' : ''}${t.body}` : ''}</p>
      <button type="button" className="msg-more chat-live-more" hidden={!canThink} onClick={() => live.openThinking()}>Open in Thinking</button>
    </article>
  );
});

export function ChatView({ store, live, visible }) {
  const active = useStore(visible) ?? true;
  const s = useStore(store, active);
  const l = useStore(live, active);
  const { scroller, list, jumpRef, reader, jump } = useTranscriptPosition(s, l);
  return (
    <>
      <div className="chatview-scroll" id="chat-view-scroll" tabIndex={0} role="group" aria-label="Conversation, newest at the bottom" ref={scroller}
        onScroll={reader.scroll} onWheelCapture={reader.interact} onTouchStartCapture={reader.interact}
        onKeyDownCapture={reader.interact} onPointerDownCapture={reader.interact}>
        <div className="chatview-list" id="chat-view-list" ref={list}>
          {s.groups.map((g) => <Run key={g.runId} g={g} expanded={s.expanded} plan={s.plan} day={s.day} store={store} reader={reader} follow={jump.follow} active={active} />)}
        </div>
        <div className="chat-live" id="chat-live" role="group" aria-label="Agents working now" hidden={!l.agents.length}>
          {l.agents.map((a) => <LiveEntry key={a.id} a={a} canThink={l.canThink} live={live} />)}
        </div>
      </div>
      <button type="button" className="jump" id="chat-view-jump" hidden={jump.follow} ref={jumpRef} onClick={reader.pin}>{jump.unseen ? `${jump.unseen} new · Jump to latest` : 'Jump to latest'}</button>
    </>
  );
}
