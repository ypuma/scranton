// The event log of the activity panel: a WAI-ARIA data grid with one tab stop (a roving tabindex on one cell, kept
// by row seq and column so it survives new rows, filters and the trim), the APG grid keys, rows that open on Enter,
// Space or a click, and tail-follow that pauses while the reader is on an older row. Drawn from public/js/log.js.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DETAIL, FOLLOW_SLACK_PX, KEYS, logCounts, logRow, matchingRows } from '/js/log.js';
import { useStore } from '../use-store.js';
import { FilterField } from '../shared/filter-field.jsx';
import { CopyButton } from '../shared/text.jsx';

const FILTERS = [
  { id: 'main', label: 'Key events', title: 'Everything but the status ticks of the agents' },
  { id: 'all', label: 'All', count: 'all' }, { id: 'handoffs', label: 'Handoffs', count: 'handoffs' },
  { id: 'tools', label: 'Tools', count: 'tools' }, { id: 'results', label: 'Results', count: 'results' },
];
const shownBy = (filter) => (row) => filter === 'all' || (filter === 'main' ? row.cat !== 'ticks' : row.cat === filter);

const Row = memo(function Row({ row, open, stop, fresh }) {
  const cell = (c, className, children) => (
    <td className={className} tabIndex={stop === c ? 0 : -1} aria-expanded={open}>{children}</td>
  );
  return (
    <tr data-cat={row.cat} data-tone={row.tone} data-seq={String(row.seq)} data-expanded={open ? '' : undefined} className={fresh ? 'fresh' : undefined}>
      {cell(0, 't-time', <time dateTime={row.entry.ts ?? undefined} title={row.entry.ts ?? ''}>{row.when}</time>)}
      {cell(1, 't-source', row.source)}
      {cell(2, 't-type', <span>{row.type}</span>)}
      {/* the text has a box of its own: a table cell cannot cut after two lines */}
      {cell(DETAIL, 't-detail', <>
        <span className="t-text">{row.entry.text}</span>
        {/* opened: the text in full and below it what the narrow columns clip, with a button that copies the text;
            the button is no cell, so the grid keys pass it by and Tab reaches it */}
        {open && (
          <div className="t-more">
            {[['Time', row.entry.ts ?? '-'], ['Source', row.sourceFull], ['Type', row.entry.type]].map(([label, value]) => (
              <span key={label} className="t-fact"><span className="meta-label">{`${label} `}</span><span>{value}</span></span>
            ))}
            <CopyButton text={row.entry.text} what="event detail" />
          </div>
        )}
      </>)}
    </tr>
  );
});

export function EventLog({ store, active = true }) {
  const { s, counts: totals, reveal, inspection } = useStore(store, active);
  const source = inspection?.source;
  const [query, setQuery] = useState('');
  const scroller = useRef(null);
  const table = useRef(null);
  const body = useRef(null);
  const [filter, setFilter] = useState('main');
  const [open, setOpen] = useState(() => new Set());
  // where the reader last was: the seq of the row (null for the newest) and the column of the stop
  const [at, setAt] = useState({ current: null, col: DETAIL });
  const [jump, setJump] = useState({ hidden: true, unseen: 0 });
  const [runId, setRunId] = useState(null);
  const r = useRef({
    lastSeq: 0, follow: true, held: false, programmatic: false, readTop: 0, unseen: 0, lastHeight: 0,
    // what a render found before the page changed, for the layout effect after it
    fresh: 0, wasFollowing: false, newRun: false, focused: false, freshSeqs: new Set(), views: new Map(),
  }).current;

  const id = s?.runId ?? null;
  if (id !== runId) {
    // another run: a clean grid (state set while rendering, so React draws the new run at once)
    setRunId(id);
    setQuery('');
    setOpen(new Set());
    setAt({ current: null, col: DETAIL });
    r.lastSeq = 0;
    r.newRun = true;
    r.freshSeqs = new Set();
    r.views = new Map();
  }
  const entries = s?.log ?? [];
  // The cache follows the reducer's bounded log, including a long-lived run with many open rows.
  const oldest = entries[0]?.seq ?? Infinity;
  for (const seq of r.views.keys()) {
    if (seq >= oldest) break;
    r.views.delete(seq);
    r.freshSeqs.delete(seq);
  }
  if ([...open].some(seq => seq < oldest)) setOpen(new Set([...open].filter(seq => seq >= oldest)));
  const all = entries.map((e) => {
    let v = r.views.get(e.seq);
    if (v?.entry !== e) r.views.set(e.seq, (v = logRow(e, s)));
    return v;
  });
  const rows = matchingRows(all, source, query);
  const counts = rows === all ? totals : logCounts({ log: rows.map(r => r.entry) });
  const visible = rows.filter(shownBy(filter));
  // a row the filter hides cannot take focus, so the stop moves to the next newer row, else to the newest
  const stopRow = (at.current === null ? null : visible.find((v) => v.seq >= at.current)) ?? visible.at(-1);

  // A hidden scroller (another tab, or the dashboard before its first run) has no box: every measurement is 0, so
  // it would always read as at the bottom.
  const laidOut = () => (scroller.current?.clientHeight ?? 0) > 0;
  const atBottom = () => {
    const el = scroller.current;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  };
  // before the page changes: whether the reader followed the newest row, and whether the focus was in the log
  const fresh = visible.filter((e) => e.seq > r.lastSeq);
  if (fresh.length) {
    r.wasFollowing = r.newRun || r.follow || (!r.held && laidOut() && atBottom());
    r.fresh = fresh.length;
    if (fresh.length <= 3) for (const e of fresh) r.freshSeqs.add(e.seq);
  }
  r.lastSeq = entries.at(-1)?.seq ?? 0;
  r.focused = Boolean(table.current?.contains(document.activeElement));

  function toBottom() {
    const el = scroller.current;
    if (!el) return;
    r.programmatic = true;
    el.scrollTop = el.scrollHeight;
    r.follow = true;
    r.held = false;
    r.unseen = 0;
    setJump({ hidden: true, unseen: 0 });
    requestAnimationFrame(() => { r.programmatic = false; });
  }

  useLayoutEffect(() => {
    if (r.newRun) {
      r.newRun = false;
      r.follow = true;
      r.held = false;
      r.unseen = 0;
      setJump({ hidden: true, unseen: 0 });
    }
    if (r.fresh) {
      const n = r.fresh;
      r.fresh = 0;
      if (r.wasFollowing) toBottom();
      else {
        r.unseen += n;
        setJump({ hidden: false, unseen: r.unseen });
      }
    }
    // the focused row went (trim, new run): the stop takes the focus, else the grid, never the page
    if (r.focused && !body.current.contains(document.activeElement)) {
      (body.current.querySelector('td[tabindex="0"]') ?? table.current).focus({ preventScroll: true });
    }
  });

  // back on screen: rows that arrived while it had no box could not scroll it, so the follower goes to the newest
  // row and a reader gets the place they left, with the count of what came in meanwhile
  function showAgain() {
    if (!laidOut()) return;
    if (r.follow) toBottom();
    else if (scroller.current.scrollTop !== r.readTop) {
      r.programmatic = true;
      scroller.current.scrollTop = r.readTop;
      requestAnimationFrame(() => { r.programmatic = false; });
    }
  }
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    showAgain();
  }, [reveal]);
  // the first rows of a run land while the dashboard is still hidden, and the tab or the window can change size at
  // any time, so the scroller says itself when it has a box again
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
    if (r.programmatic || !laidOut()) return;
    r.follow = atBottom();
    r.held = false;
    r.readTop = scroller.current.scrollTop;
    if (r.follow) {
      r.unseen = 0;
      setJump({ hidden: true, unseen: 0 });
    }
  };

  // The row the reader acts on decides tail-follow, not a scroll event: an older row in view does not scroll, and
  // the event of one that does can land while a render's toBottom still holds programmatic.
  function readAt(seq) {
    if (seq === visible.at(-1)?.seq) return toBottom();
    r.follow = false;
    r.held = true;
    if (laidOut()) r.readTop = scroller.current.scrollTop;
  }
  const rowEl = (seq) => body.current.querySelector(`tr[data-seq="${seq}"]`);
  const toggle = (seq) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(seq)) next.delete(seq);
    else next.add(seq);
    return next;
  });
  // focus moves without the browser's own jump
  function moveTo(seq, c) {
    setAt({ current: seq, col: c });
    const tr = rowEl(seq);
    tr.children[c].focus({ preventScroll: true });
    r.programmatic = true;
    tr.scrollIntoView({ block: 'nearest' });
    requestAnimationFrame(() => { r.programmatic = false; });
    readAt(seq);
  }
  const seqOf = (tr) => Number(tr.dataset.seq);

  const onClick = (ev) => {
    const tr = ev.target.closest('tr');
    // selecting text inside a row must not collapse it
    if (!tr || String(getSelection()).length) return;
    const seq = seqOf(tr);
    toggle(seq);
    readAt(seq);
    const td = ev.target.closest('td');
    (td && td.parentElement === tr ? td : tr.children[at.col]).focus({ preventScroll: true });
  };
  // the APG data-grid keys, and only with no modifier but Ctrl on Home and End: the rest stays the browser's
  const onKeyDown = (ev) => {
    const td = ev.target.closest?.('td');
    const tr = td?.parentElement;
    if (!tr || td !== ev.target || !KEYS.has(ev.key) || ev.shiftKey || ev.altKey || ev.metaKey) return;
    if (ev.ctrlKey && ev.key !== 'Home' && ev.key !== 'End') return;
    ev.preventDefault();
    const seq = seqOf(tr);
    const c = [...tr.children].indexOf(td);
    if (ev.key === 'Enter' || ev.key === ' ') {
      toggle(seq);
      readAt(seq);
      return;
    }
    const i = visible.findIndex((v) => v.seq === seq);
    const [ri, to] = ev.ctrlKey
      ? [ev.key === 'Home' ? 0 : visible.length - 1, c]
      : { ArrowUp: [i - 1, c], ArrowDown: [i + 1, c], ArrowLeft: [i, c - 1], ArrowRight: [i, c + 1], Home: [i, 0], End: [i, 3] }[ev.key];
    if (visible[ri] && to >= 0 && to <= DETAIL) moveTo(visible[ri].seq, to);
  };
  const onFocus = (ev) => {
    const td = ev.target.closest?.('td');
    if (!td || td !== ev.target) return;
    const tr = td.parentElement;
    const c = [...tr.children].indexOf(td);
    setAt({ current: seqOf(tr), col: c >= 0 ? c : at.col });
  };
  // left on the newest row, the stop keeps going to the newest one as rows arrive
  const onBlur = (ev) => {
    if (!body.current.contains(ev.relatedTarget) && stopRow && stopRow === visible.at(-1)) setAt((prev) => ({ ...prev, current: null }));
  };

  function clearSource() {
    store.inspect(null);
    const lane = [...document.querySelectorAll('button[data-events]')].find(el => el.dataset.events === source);
    (lane ?? document.getElementById('log-search'))?.focus();
  }
  useLayoutEffect(() => {
    if (!inspection) return;
    setFilter('all');
    setQuery('');
    const input = document.getElementById('log-search');
    input?.focus({ preventScroll: true });
    input?.scrollIntoView?.({ block: 'nearest' });
  }, [inspection]);
  const pick = (name) => setFilter(name);
  // once the filter took effect: the newest row of what it shows
  const firstFilter = useRef(true);
  useLayoutEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false;
      return;
    }
    toBottom();
  }, [filter, inspection, query]);
  // a row of another day says its date, and the column makes room for it
  const dated = rows.some((v) => v.when.length > 8);
  return (
    <>
      <FilterField id="log-search" label="Filter events by text" placeholder="Find events, tools or agents"
        value={query} onChange={setQuery} onKeyDown={event => {
          if (source && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); clearSource(); }
        }}>
        {source && <button className="log-source" type="button" onClick={clearSource} title="Return to lane"
          aria-label={`Clear lane filter for ${source}`}>{source} ×</button>}
      </FilterField>
      <div className="panel-tools">
        <div className="segmented" role="group" aria-label="Filter events" id="log-filters">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className="seg" data-filter={f.id} aria-pressed={filter === f.id} title={f.title} onClick={() => pick(f.id)}>
              {f.label}{f.count && <> <span className="seg-count" data-count={f.count}>{String(counts[f.count] ?? 0)}</span></>}
            </button>
          ))}
        </div>
      </div>
      <div className="log-scroll" id="log-scroll" ref={scroller} onScroll={onScroll}>
        <table className="log" id="log" ref={table} data-filter={filter} data-dated={dated ? 'true' : undefined} role="grid" aria-readonly="true" aria-label="Event log, newest at the bottom" tabIndex={-1}>
          <colgroup><col className="c-time" /><col className="c-source" /><col className="c-type" /><col /></colgroup>
          <thead><tr><th scope="col">Time</th><th scope="col">Source</th><th scope="col">Type</th><th scope="col">Detail</th></tr></thead>
          <tbody id="log-body" ref={body} onClick={onClick} onKeyDown={onKeyDown} onFocus={onFocus} onBlur={onBlur}>
            {/* keyed by run and seq: another run draws new rows, so a focused row of the old one goes with it */}
            {rows.map((v) => <Row key={`${id}:${v.seq}`} row={v} open={open.has(v.seq)} stop={v === stopRow ? at.col : -1} fresh={r.freshSeqs.has(v.seq)} />)}
          </tbody>
        </table>
        <p className="log-empty" id="log-empty" role="status" hidden={visible.length > 0}>
          {entries.length ? 'No matching events' : 'No events yet'}
        </p>
      </div>
      <button type="button" className="jump" id="log-jump" hidden={jump.hidden} onClick={toBottom}>{jump.unseen ? `${jump.unseen} new · Jump to latest` : 'Jump to latest'}</button>
    </>
  );
}
