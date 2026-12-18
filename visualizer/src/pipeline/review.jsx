// The gate owns the decision, its target and keyboard order. It never grants
// approval itself. The store verifies the currently displayed digest again.
import { useRef } from 'react';
import { riskFlagText } from '/js/pipeline-model.js';

export function Gate({ gate, shown, title, deciding, view, actions, children, target, blocked, footer, failure, flags }) {
  const decision = useRef(null);
  const sent = deciding?.gate === gate && !deciding.error;
  function goToDecision() {
    decision.current?.focus({ preventScroll: true });
    decision.current?.scrollIntoView?.({ block: 'nearest' });
  }
  return (
    <article className="pv-gate" data-gate={gate}>
      <header className="pv-gate-head">
        <strong className="pv-gate-title" tabIndex={-1} data-focus="gate-title">{title}</strong>
        <button type="button" tabIndex={0} className="pv-skip" onClick={goToDecision}>Go to decision</button>
      </header>
      {target}
      {failure && <p className="pv-review-note" role="status">{failure}</p>}
      {flags.length > 0 && <RiskFlags flags={flags} />}
      {children}
      <footer className="pv-decision" tabIndex={-1} role="group" aria-label={title} ref={decision}>
        {footer}
        <section className="hitl-actions" aria-label="Decision">
        {actions.map(([label, decision, primary, extra = {}]) => (
          <button key={decision} tabIndex={0} type="button" className={primary ? 'btn btn-primary' : 'btn'} data-focus={`${gate}-${decision}`} data-decision={decision} disabled={sent || blocked}
            onClick={() => view.decide(gate, decision, shown)} {...extra}>{label}</button>
        ))}
        </section>
        <p className="hitl-status" tabIndex={-1} data-focus="gate-status" role="status"
          data-tone={deciding?.gate === gate ? (deciding.error ? 'error' : 'busy') : undefined}>
          {deciding?.gate === gate ? deciding.error || 'Decision sent. Waiting for the engine…' : ''}
        </p>
      </footer>
    </article>
  );
}

const RiskFlags = ({ flags }) => <ul className="pv-flags">{flags.map((f, i) => <li key={i} className="badge" data-tone="loud">{riskFlagText(f)}</li>)}</ul>;

const countOf = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');
const Id = ({ children }) => <code className="mono pv-id">{children}</code>;

function ProbeResults({ pairs }) {
  const count = pairs.filter(p => !p.confirmed && !p.unchanged).length;
  return (
    <details className="pv-probe">
      <summary>With and without the change <small>{count ? count + ' inconclusive' : countOf(pairs.length, 'check')}</small></summary>
      <ul>
        {pairs.map((pair, i) => <li key={i}>
          <header><strong>{pair.id}</strong><small data-tone={pair.confirmed ? 'ok' : pair.unchanged ? 'neutral' : 'warn'}>{pair.outcome}</small></header>
          <dl>
            <dt>With change</dt><dd>{pair.withChange.join(' · ')}</dd>
            <dt>Without change</dt><dd>{pair.withoutChange.join(' · ')}</dd>
          </dl>
        </li>)}
      </ul>
    </details>
  );
}

function Criteria({ rows }) {
  if (!rows.length) return null;
  return (
        <ul className="pv-list" aria-label="Acceptance criteria">
          {rows.map((c) => {
            const more = [c.detail, c.checks].filter(Boolean).join(' · ');
            return (
              <li key={c.id}>
                <Id>{c.id}</Id>{c.text !== c.id && <> <span>{c.text}</span></>}
                <span className="pv-block pv-crit"><span className="pv-crit-state" data-loud={c.loud ? 'true' : undefined}>{c.label}</span>{more && <span className="hint">{` · ${more}`}</span>}</span>
                {c.note && <span className="hint pv-block">{c.note}</span>}
              </li>
            );
          })}
        </ul>
  );
}

function Scores({ v }) {
  return (
    <>
      {v.probe && <p className="pv-text">{v.probe}</p>}
      {v.pairs.length > 0 && <ProbeResults pairs={v.pairs} />}
      {v.score && <p className="pv-text">{v.score}</p>}
      {/* the parts of the score, quiet, where the keyboard and screen readers still reach them */}
      {v.parts && <p className="hint pv-text">{v.parts}</p>}
      {v.rating && <p className="hint pv-text">{v.rating}</p>}
      {v.observeNote && <p className="hint pv-text">observe only - nothing was rejected</p>}
      {v.violations.length > 0 && <>
        <p className="pv-sub">Violations</p><p className="hint pv-text">{v.violationsLead}</p>
        <ul className="pv-list" aria-label="Violations by kind">{v.violations.map((x, i) => <li key={i}><Id>{String(x.count)}</Id> <span>{x.label}</span></li>)}</ul>
      </>}
    </>
  );
}

export function Evidence({ v, folded }) {
  return (
    <section className="pv-evidence">
      {!folded && <h4 className="pv-sub">Evidence</h4>}
      <Criteria rows={v.criteria} />
      <Scores v={v} />
    </section>
  );
}

function NeedsReview({ rows }) {
  if (!rows.length) return null;
  return (
    <section className="pv-attention" aria-label="Criteria to review">
      <Criteria rows={rows.slice(0, 5)} />
      {rows.length > 5 && <details>
        <summary>Show {rows.length - 5} more</summary>
        <Criteria rows={rows.slice(5)} />
      </details>}
    </section>
  );
}

export function DeliveryReview({ v, children }) {
  if (!v) return children;
  const clear = v.criteria.filter(c => !c.loud && ['demonstrated', 'attested'].includes(c.state));
  const other = v.criteria.filter(c => c.loud || !['demonstrated', 'attested'].includes(c.state));
  const reviewed = clear.filter(c => c.state === 'attested').length;
  const count = v.violations.reduce((n, x) => n + x.count, 0);
  const summary = [
    clear.length > reviewed && (clear.length - reviewed) + ' shown by checks',
    reviewed && reviewed + ' confirmed by review',
    other.length && other.length + ' to review',
    count && countOf(count, 'violation') + (v.observe ? ' accepted' : ' repaired'),
  ].filter(Boolean);
  return (
    <section className="pv-evidence">
      {summary.length > 0 && <p className="pv-verification">{summary.join(' · ')}</p>}
      <NeedsReview rows={other} />
      {children}
      <details className="pv-review-evidence">
        <summary><strong>Evidence</strong><small>Checks and model activity</small></summary>
        <Criteria rows={clear} />
        <Scores v={v} />
      </details>
    </section>
  );
}
