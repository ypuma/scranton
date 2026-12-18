import { budgetFigures } from '/js/usage-chart.js';

const exact = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format;
const pair = (count, limit) => limit == null ? exact(count) : exact(count) + ' of ' + exact(limit);
const calls = n => exact(n) + (n === 1 ? ' call' : ' calls');

export function BudgetSummary({ usage, compact = false }) {
  const b = budgetFigures(usage);
  if (!b) return null;
  return (
    <section className="budget-summary" aria-label="Run budget" data-compact={compact || undefined}>
      <header>
        <strong>Token budget</strong>
        <b>{pair(b.charged, b.maxTokens)}</b>
      </header>
      {b.maxTokens > 0 && (
        <svg className="budget-meter" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">
          <rect width="100" height="1" opacity=".14" />
          <rect width={b.usedWidth} height="1" />
          <rect x={b.usedWidth} width={b.reservedWidth} height="1" opacity=".45" />
        </svg>
      )}
      <dl>
        {b.remaining != null && <><dt>{b.over ? 'Over budget' : 'Remaining'}</dt><dd>{exact(b.over || b.remaining)}</dd></>}
        <dt>{b.pending ? 'Calls incl. reserved' : 'Calls'}</dt><dd>{pair(b.calls, b.maxCalls)}</dd>
        {!compact && <><dt>Settled tokens</dt><dd>{exact(b.settled)}</dd></>}
        {b.pending > 0 && <><dt>Reserved · {calls(b.pending)}</dt><dd>{exact(b.reserved)}</dd></>}
        {!compact && b.average != null && <><dt>Avg. per call</dt><dd>{exact(b.average)}</dd></>}
        {!compact && b.cached > 0 && <><dt>Cached input</dt><dd>{exact(b.cached)}</dd></>}
      </dl>
      {!compact && <p>Uncached input and output count toward the budget.{b.pending > 0 && ' Reservations hold space for calls whose result is still unknown.'}</p>}
      {b.estimated > 0 && <p>{calls(b.estimated)} {b.estimated === 1 ? 'uses' : 'use'} estimated token counts.</p>}
    </section>
  );
}
