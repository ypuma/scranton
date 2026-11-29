// The Chat view's transcript: a chat's runs as one conversation (public/js/chat-view.js), the agents working now at
// its end (chat-live.js), and Jump to latest. It follows the newest entry unless the reader scrolled back, keeps
// their place while the view is hidden, and never answers anything itself.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FOLLOW_SLACK_PX } from '/js/chat-view.js';
import { splitKeyword, keywordWords, isLong, entryLabel, REPLY_LABEL } from '/js/chat-entries.js';
import { formatWhen } from '/js/format.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { useStore } from '../use-store.js';
import { CopyButton, RichText } from '../shared/text.jsx';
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
      {/* a reply is named by what it is, then by who wrote it */}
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
function Entry({ item, open, store, plan }) {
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
      aria-label={entryLabel(x)} data-final={x.kind === 'agent' ? String(x.final === true) : undefined} data-long={String(long)} data-open={open ? '' : undefined}>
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
}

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

function Run({ g, s, store }) {
  const items = g.entries.map((item) => <Entry key={item.x.id} item={item} open={s.expanded.has(item.x.id)} store={store} plan={s.plan} />);
  if (g.tools) items.splice(Math.min(1, items.length), 0, <Tools key="tools" g={g} store={store} />);
  return <section className="chat-run" data-run-id={g.runId}>{items}</section>;
}

function LiveEntry({ a, live }) {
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
      <button type="button" className="msg-more chat-live-more" hidden={!live.canThink} onClick={() => live.openThinking()}>Open in Thinking</button>
    </article>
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

export function ChatView({ store, live }) {
  const s = useStore(store);
  const l = useStore(live);
  const scroller = useRef(null);
  const list = useRef(null);
  const jumpRef = useRef(null);
  const [jump, setJump] = useState({ follow: true, unseen: 0 });
  const r = useRef({ follow: true, readTop: 0, unseen: 0, lastHeight: 0, seen: new Set(), drawn: null, lived: null, changed: false, added: 0, stick: false, epoch: s.epoch }).current;

  // A hidden view has no box: every measurement is 0, so it would always read as at the bottom.
  const laidOut = () => (scroller.current?.clientHeight ?? 0) > 0;
  const atBottom = () => {
    const el = scroller.current;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  };
  const showJump = () => {
    // the button is about to go: the transcript it belongs to takes the focus, not the page
    if (r.follow && document.activeElement === jumpRef.current) scroller.current?.focus({ preventScroll: true });
    setJump({ follow: r.follow, unseen: r.unseen });
  };
  const toBottom = () => {
    if (!scroller.current) return;
    scroller.current.scrollTop = scroller.current.scrollHeight;
    r.follow = true;
    r.unseen = 0;
    showJump();
  };
  if (s.epoch !== r.epoch) {
    // another chat: nothing of the previous conversation carries over
    r.epoch = s.epoch;
    r.follow = true;
    r.readTop = 0;
    r.unseen = 0;
    r.seen = new Set();
  }
  // before the page changes: whether the reader followed (follow, not only the position: a box that just shrank
  // because the dock grew is off the bottom), and how many entries of the run on screen are new
  if (s !== r.drawn || l !== r.lived) {
    r.stick = r.follow || (laidOut() && atBottom());
    if (s !== r.drawn) {
      r.changed = true;
      for (const g of s.groups) {
        for (const { x } of g.entries) {
          if (r.seen.has(x.id)) continue;
          r.seen.add(x.id);
          if (!g.earlier) r.added += 1;
        }
      }
    }
    r.drawn = s;
    r.lived = l;
    r.liveChanged = true;
  }
  // an entry that goes takes its button, and the focus with it: the transcript gets the focus, never the page
  r.held = Boolean(list.current?.contains(document.activeElement));
  useLayoutEffect(() => {
    if (r.held && !list.current.contains(document.activeElement)) scroller.current.focus({ preventScroll: true });
    if (r.changed) {
      r.changed = false;
      const added = r.added;
      r.added = 0;
      if (r.stick) toBottom();
      else {
        r.unseen += added;
        showJump();
      }
    } else if (r.liveChanged && r.stick && scroller.current) {
      // a reader at the end of the transcript stays there while the working agents grow
      scroller.current.scrollTop = scroller.current.scrollHeight;
    }
    r.liveChanged = false;
  });
  // opening a run or an entry is reading it: the next entry must not scroll it away
  useBumped(s.measure, () => {
    if (laidOut()) r.follow = atBottom();
    showJump();
  });
  useBumped(s.bottom, toBottom);
  // on screen again: entries that came in while the view had no box could not scroll it, so a follower gets the
  // newest entry and a reader the place they left
  const showAgain = () => {
    if (!laidOut()) return;
    if (r.follow) toBottom();
    else scroller.current.scrollTop = r.readTop;
  };
  useBumped(s.reveal, showAgain);
  // shown by the view switch, or resized by the dock growing under it: the scroller says so itself
  useEffect(() => {
    if (!globalThis.ResizeObserver) return undefined;
    const ro = new ResizeObserver(() => {
      const h = scroller.current.clientHeight;
      if (h > 0 && r.lastHeight === 0) showAgain();
      else if (h > 0 && r.follow) toBottom();
      r.lastHeight = h;
    });
    ro.observe(scroller.current);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    if (!laidOut()) return;
    r.follow = atBottom();
    r.readTop = scroller.current.scrollTop;
    if (r.follow) r.unseen = 0;
    showJump();
  };
  return (
    <>
      <div className="chatview-scroll" id="chat-view-scroll" tabIndex={0} role="group" aria-label="Conversation, newest at the bottom" ref={scroller} onScroll={onScroll}>
        <div className="chatview-list" id="chat-view-list" ref={list}>
          {s.groups.map((g) => <Run key={g.runId} g={g} s={s} store={store} />)}
        </div>
        <div className="chat-live" id="chat-live" role="group" aria-label="Agents working now" hidden={!l.agents.length}>
          {l.agents.map((a) => <LiveEntry key={a.id} a={a} live={live} />)}
        </div>
      </div>
      <button type="button" className="jump" id="chat-view-jump" hidden={jump.follow} ref={jumpRef} onClick={toBottom}>{jump.unseen ? `${jump.unseen} new · Jump to latest` : 'Jump to latest'}</button>
    </>
  );
}
