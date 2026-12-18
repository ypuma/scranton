// The dashboard's run line (status, elapsed, connection, key figures, "More figures"), its alert bar and the
// inboxes of the Messages tab, drawn from public/js/dashboard.js's snapshot with the ids and classes of the older
// page, whose styles.css still lays them out.
import { useEffect, useRef, useState } from 'react';
import { motionOK } from '/js/motion.js';
import { useStore } from '../use-store.js';

// A figure that runs from the value before to the new one, where motion is wanted (motion.js decides, as for the
// older page's countUp); the first value and every value without motion are shown at once.
function CountUp({ n, format, id, className }) {
  const [shown, setShown] = useState(n);
  const from = useRef(n);
  useEffect(() => {
    const start = from.current;
    if (!Number.isFinite(start) || !Number.isFinite(n) || start === n || !motionOK()) {
      from.current = n;
      setShown(n);
      return undefined;
    }
    const t0 = performance.now();
    let frame = 0;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / 600);
      from.current = k < 1 ? start + (n - start) * (1 - (1 - k) ** 3) : n;
      setShown(from.current);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [n]);
  return <span className={className} id={id}>{format(shown)}</span>;
}

const Segments = ({ id, fills, className = 'segments' }) => (
  <span className={className} id={id} aria-hidden="true">{fills.map((f, i) => <i key={i} data-fill={f} />)}</span>
);

export function RunLine({ store, format }) {
  const s = useStore(store);
  if (!s) return null;
  const f = s.figs;
  return (
    <div className="runline" id="runline" hidden={s.hidden} data-run={String(s.run)}>
      <div className="run-row">
        <div className="run-state">
          <span className="pill badge" id="run-status" data-status={s.pill.status} data-tone={s.pill.tone} title={s.pill.title}>
            <span className="pill-glyph" aria-hidden="true">{s.pill.glyph}</span><span className="pill-text">{s.pill.label}</span>
          </span>
          <span className="elapsed" id="elapsed" title="Elapsed run time">{s.elapsed}</span>
          <span className="conn" id="conn" data-mode={s.conn.mode} title={s.conn.title}><span className="conn-dot" aria-hidden="true" /><span className="conn-label" id="conn-label">{s.conn.label}</span></span>
        </div>
        <dl className="summary" aria-label="Key figures">
          <div className="fig">
            <dt>Milestones</dt>
            <dd><span className="fig-value" id="kpi-milestones">{f.milestones.value}</span> <span className="fig-sub" id="kpi-milestones-sub">{f.milestones.sub}</span> <Segments id="kpi-milestone-bar" fills={f.milestones.bar} /></dd>
          </div>
          <div className="fig fig-current" id="kpi-current-fig" hidden={!f.current.shown}>
            <dt>Current</dt>
            <dd><span className="fig-value" id="kpi-current" title={f.current.title}>{f.current.value}</span> <span className="fig-sub" id="kpi-current-sub">{f.current.sub}</span></dd>
          </div>
          <div className="fig" id="kpi-breaker-tile" data-critical={String(f.breaker.critical)} data-progress={String(f.breaker.progress)}>
            <dt id="kpi-breaker-label">{f.breaker.label}</dt>
            <dd>
              <span className="fig-value" id="kpi-breaker">{f.breaker.value}</span> <Segments id="kpi-breaker-meter" className="segments meter" fills={f.breaker.meter} />{' '}
              <span className="fig-sub" id="kpi-breaker-sub">{f.breaker.sub}</span> <span className="fig-sub fig-reason" id="kpi-breaker-reason" title={f.breaker.reason} hidden={!f.breaker.reason}>{f.breaker.reason}</span>
            </dd>
          </div>
          <div className="fig"><dt>{f.simulated ? 'Demo tokens' : 'Tokens'}</dt><dd><CountUp className="fig-value" id="kpi-tokens" key={s.runId} n={f.tokens.n} format={format.tokens} /></dd></div>
          <div className="fig"><dt>Cost</dt><dd><CountUp className="fig-value" id="kpi-cost" key={f.simulated ? null : s.runId} n={f.cost.n} format={f.simulated ? () => f.cost.text : format.cost} /></dd></div>
        </dl>
        <button type="button" className="icon-btn more-toggle" id="run-more-toggle" aria-expanded={s.more} aria-controls="run-more" title="More figures" onClick={() => store.toggleMore()}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>
          <span className="sr-only">More figures</span>
        </button>
      </div>
      <dl className="run-more" id="run-more" aria-label="More figures" hidden={!s.more}>
        <div className="more-request"><dt>Request</dt><dd id="run-request">{s.request}</dd></div>
        <div><dt>Run</dt><dd className="mono run-id" id="run-id" title={s.runTitle}>{s.runId}</dd></div>
        <div><dt>Gates</dt><dd id="run-workflow" title={f.workflowTitle}>{f.workflow}</dd></div>
        <div><dt>Tokens</dt><dd className="mono" id="kpi-tokens-sub">{f.tokens.sub}</dd></div>
        <div><dt>Agents</dt><dd id="kpi-cost-sub">{f.cost.sub}</dd></div>
        <div><dt>Duration</dt><dd><span className="mono" id="kpi-duration">{s.elapsed}</span> · <span id="kpi-duration-sub">{f.durationSub}</span></dd></div>
      </dl>
    </div>
  );
}

export function Alert({ store }) {
  const s = useStore(store);
  const a = s?.alert;
  if (!a) return null;
  return (
    <div className="alert" id="alert" role={a.role} data-tone={a.tone} data-kind={a.kind}>
      <strong className="alert-title" id="alert-title">{a.title}</strong>
      <span className="alert-detail" id="alert-detail" title={a.detail}>{a.detail}</span>
    </div>
  );
}

export function Inboxes({ store, active = true }) {
  const s = useStore(store, active);
  const boxes = s?.mail ?? [];
  if (!boxes.length) return null;
  return (
    <details className="inboxes" id="inboxes">
      <summary>Inboxes <span className="tab-count" id="inbox-count">{String(boxes.length)}</span> <span className="hint">latest message per agent</span></summary>
      <ul className="mailboxes" id="mailboxes">
        {boxes.map((m) => (
          <li key={m.id} className="mailbox" data-read={String(m.read)}>
            <div className="mb-head">
              <span className="mb-unread" aria-label={m.read ? undefined : 'unread'}>{m.read ? '' : '●'}</span>
              <span className="mb-to" title={m.toTitle}>{m.to}</span>
              <span className="mb-time mono" title={m.timeTitle}>{m.time}</span>
            </div>
            <div className="mb-meta"><span className="mb-kind" data-kind={m.kind}>{m.kindLabel}</span>{m.meta}</div>
            <p className="mb-summary" title={m.summary}>{m.summary}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}
