// The Agents section of the dashboard: Human -> Planner -> Developer -> the run's gate stages, one card per role,
// a parallel stage as a column of stacked cards, drawn from public/js/pipeline.js's snapshot with the classes of
// the older page. A message between two cards travels along a path measured from the cards on screen.
import { Fragment, useEffect, useRef } from 'react';
import { useStore } from '../use-store.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
// the system's setting, or Animations: Off in Settings
const reducedMotion = () => document.documentElement?.dataset?.motion === 'off' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// one part of a card's meta line: its label and its value, which the opened line sets side by side
const Fact = ({ label, children }) => <><span className="meta-label">{`${label} `}</span><span className="meta-value">{children}</span></>;

// the keyword as text that wraps after an underscore, never inside a word
const Keyword = ({ parts, bad }) => (
  <span className={bad ? 'keyword-bad' : undefined}>{parts.map((p, i) => <Fragment key={i}>{i > 0 && <wbr />}{p}</Fragment>)}</span>
);

function Card({ c }) {
  return (
    <article className="agent" data-node={c.id} aria-labelledby={`agent-${c.id}`} data-status={c.status} data-active={String(c.active)} data-gate={c.gate?.result}>
      <header className="agent-head">
        <h3 id={`agent-${c.id}`} title={c.nameTitle}>{c.name}</h3>
        <span className="badge status" data-tone={c.tone}><span className="glyph" aria-hidden="true">{c.glyph}</span><span className="status-word">{c.status}</span></span>
      </header>
      {/* a card's lane count behind what its agent does: it wraps in one piece, its separator stays with the text before */}
      <span className="role" title={c.roleTitle}>{c.role}{c.lanes && <span className="role-lanes">{' · '}<span>{c.lanes}</span></span>}</span>
      <p className="activity" title={c.gate ? c.gate.title : c.activity} hidden={!c.gate && !c.activity}>
        {c.gate ? <><span className="verdict">{c.gate.verdict}</span>{c.gate.where && <>{' '}<span className="gate-where mono">{c.gate.where}</span></>}</> : c.activity}
      </p>
      <details className="agent-more" hidden={!c.more}>
        <summary className="agent-meta">
          <span className="fact-keyword">{c.keyword && <Fact label="Keyword"><Keyword parts={c.keyword.parts} bad={c.keyword.bad} /></Fact>}</span>
          <span className="fact-tool">{c.tool && <Fact label="Last tool"><span className="tool-name">{c.tool.name}</span>{` ${c.tool.detail}`}</Fact>}</span>
          {/* each figure stays in one piece when the line wraps, with its separator behind it */}
          <span className="agent-totals"><Fact label="Totals">{c.figures.map((f, i) => <Fragment key={i}>{i > 0 && ' · '}<span>{f}</span></Fragment>)}</Fact></span>
        </summary>
      </details>
    </article>
  );
}

// ------------------------------------------------------------ the message animation, in the row's own coordinates

function geometry(root, column) {
  const base = root.getBoundingClientRect();
  const anchor = (id) => {
    const r = root.querySelector(`[data-node="${id}"]`).getBoundingClientRect();
    return { l: r.left - base.left, r: r.right - base.left, t: r.top - base.top, b: r.bottom - base.top, cx: r.left - base.left + r.width / 2, cy: r.top - base.top + r.height / 2 };
  };
  // a message that skips a column arcs over every card, stacked ones included
  const topOfRow = () => Math.min(...Object.keys(column).map((id) => anchor(id).t));
  return function pathBetween(from, to) {
    const a = anchor(from);
    const b = anchor(to);
    const adjacent = Math.abs(column[from] - column[to]) === 1;
    const horizontal = Math.abs(a.cy - b.cy) < Math.min(a.b - a.t, b.b - b.t) / 2;
    // side by side but not level: a card of a parallel stage and its neighbour column
    const beside = column[from] !== column[to] && (a.r <= b.l + 1 || b.r <= a.l + 1);
    if (beside && !horizontal) {
      const forward = b.cx > a.cx;
      const x1 = forward ? a.r : a.l;
      const x2 = forward ? b.l : b.r;
      if (adjacent) {
        const mx = (x1 + x2) / 2;
        const lift = forward ? 0 : 10;
        return `M ${x1} ${a.cy + lift} C ${mx} ${a.cy + lift}, ${mx} ${b.cy + lift}, ${x2} ${b.cy + lift}`;
      }
      const y = topOfRow() + 1;
      return `M ${a.cx} ${a.t} C ${a.cx} ${y - 18}, ${b.cx} ${y - 18}, ${b.cx} ${b.t}`;
    }
    if (horizontal) {
      const forward = b.cx > a.cx;
      const x1 = forward ? a.r : a.l;
      const x2 = forward ? b.l : b.r;
      // returning messages ride just below the centre line so both directions read apart
      if (adjacent) return `M ${x1} ${a.cy + (forward ? 0 : 10)} L ${x2} ${a.cy + (forward ? 0 : 10)}`;
      const y = topOfRow() + 1;
      return `M ${a.cx} ${a.t} C ${a.cx} ${y - 18}, ${b.cx} ${y - 18}, ${b.cx} ${b.t}`;
    }
    const down = b.cy > a.cy;
    return `M ${a.cx + 10} ${down ? a.b : a.t} L ${b.cx + 10} ${down ? b.t : b.b}`;
  };
}

function flash(root, id) {
  const n = root.querySelector(`[data-node="${id}"]`);
  if (!n) return;
  n.classList.remove('received');
  void n.offsetWidth;
  n.classList.add('received');
  n.addEventListener('animationend', () => n.classList.remove('received'), { once: true });
}

function travel(root, svg, column, { from, to, kind }) {
  if (!(from in column) || !(to in column)) return;
  if (reducedMotion() || document.hidden) {
    flash(root, to);
    return;
  }
  const box = root.getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', geometry(root, column)(from, to));
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('r', '3.5');
  const label = document.createElementNS(SVG_NS, 'g');
  label.classList.add('flow-label');
  const text = document.createElementNS(SVG_NS, 'text');
  text.textContent = kind;
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('rx', '3');
  label.append(rect, text);
  svg.append(path, dot, label);
  const tw = text.getComputedTextLength();
  rect.setAttribute('width', String(tw + 10));
  rect.setAttribute('height', '15');
  rect.setAttribute('x', String(-tw / 2 - 5));
  rect.setAttribute('y', '-22');
  text.setAttribute('x', String(-tw / 2));
  text.setAttribute('y', '-11');
  const len = path.getTotalLength();
  const dur = Math.min(1300, 650 + len * 0.9);
  const start = performance.now();
  const step = (t) => {
    if (!path.isConnected) return;
    const k = Math.min(1, (t - start) / dur);
    const e = k < 0.5 ? 2 * k * k : 1 - ((-2 * k + 2) ** 2) / 2;
    const p = path.getPointAtLength(len * e);
    dot.setAttribute('cx', String(p.x));
    dot.setAttribute('cy', String(p.y));
    label.setAttribute('transform', `translate(${p.x} ${p.y})`);
    const fade = k > 0.85 ? (1 - k) / 0.15 : Math.min(1, k / 0.1);
    path.style.opacity = String(0.9 * fade);
    label.style.opacity = String(fade);
    if (k < 1) requestAnimationFrame(step);
    else {
      path.remove();
      dot.remove();
      label.remove();
      flash(root, to);
    }
  };
  requestAnimationFrame(step);
}

export function Flow({ store }) {
  const s = useStore(store);
  const root = useRef(null);
  const svg = useRef(null);
  const seen = useRef(s.message?.seq ?? 0);
  // column index of every node on screen, for the message paths
  const column = { human: 0 };
  s.cols.forEach((ids, i) => { for (const id of ids) column[id] = i + 1; });
  useEffect(() => {
    if (!s.message || s.message.seq === seen.current) return;
    seen.current = s.message.seq;
    if (root.current && svg.current) travel(root.current, svg.current, column, s.message);
  });
  // another run: what still travels is gone
  useEffect(() => { svg.current?.replaceChildren(); }, [s.epoch]);
  return (
    <div className="pipeline" id="pipeline" ref={root} data-stacked={String(s.stacked)} data-wide={String(s.wide)} data-columns={String(s.cols.length)} data-many={s.many ? 'true' : undefined}>
      <div className="node-human" data-node="human" data-state={s.human.state}>
        <span className="glyph">{s.human.glyph}</span><span className="node-name">Human</span><span className="node-note">{s.human.note}</span>
      </div>
      {s.cols.map((ids, i) => (
        <Fragment key={ids.join('+')}>
          <div className="connector" />
          {ids.length === 1 ? <Card c={s.cards[ids[0]]} /> : (
            <div className="stage-column agent-stack" role="group" aria-label={s.stages[i]} data-count={String(ids.length)}>
              {ids.map((id) => <div key={id} className="stack-slot"><Card c={s.cards[id]} /></div>)}
            </div>
          )}
        </Fragment>
      ))}
      <svg className="flow" aria-hidden="true" ref={svg} />
    </div>
  );
}
