import { formatCost, formatTokens } from '/js/format.js';
import { budgetFigures } from '/js/usage-chart.js';
import { UsageChart } from '../shared/usage-chart.jsx';
import { BudgetSummary } from '../shared/budget-summary.jsx';

const exact = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format;
export function usageNote(usage) {
  if (usage.simulated) return 'Simulated usage';
  const { run } = usage;
  const b = budgetFigures(usage);
  const cost = run.cost == null ? '' : (run.estimated ? '~' : '') + formatCost(run.cost);
  const tokens = b?.remaining == null ? formatTokens(run.tokens) + ' tokens' :
    b.over ? exact(b.over) + ' over limit' : exact(b.remaining) + ' tokens left';
  return [tokens, cost].filter(Boolean).join(' · ');
}

export function RunUsage({ id, usage, live }) {
  const { run, chat, series, agents } = usage;
  const total = run.input + run.output;
  return (
    <section id={id} aria-label="Run usage">
      <section className="pv-accounting" aria-label="Model usage">
        <BudgetSummary usage={usage} />
        <section className="pv-counts" aria-label="Settled usage">
          {usage.budget && <header><strong>Model usage</strong><b>{exact(total)} tokens</b></header>}
          {!usage.budget && total > 0 && (
            <svg className="pv-meter" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">
              <rect width="100" height="1" opacity=".3" />
              <rect width={100 * run.input / total} height="1" />
            </svg>
          )}
          <dl className="pv-ledger">
            <dt>Input</dt><dd>{exact(run.input)}</dd>
            <dt>Output</dt><dd>{exact(run.output)}</dd>
            <dt>Model calls</dt><dd>{run.calls}</dd>
            {usage.simulated ? <><dt>Run cost</dt><dd>Simulated</dd></> : run.cost != null && <><dt>{run.estimated ? 'Est. run cost' : 'Run cost'}</dt><dd>{formatCost(run.cost)}</dd></>}
            {chat?.of > 1 && <>
              <dt>Chat · {chat.runs}{chat.runs < chat.of ? ' of ' + chat.of : ''} runs</dt><dd>{formatTokens(chat.tokens)} tokens</dd>
              {chat.cost != null && <><dt>{chat.estimated ? 'Est. chat cost' : 'Chat cost'}</dt><dd>{formatCost(chat.cost)}</dd></>}
            </>}
          </dl>
          {!usage.simulated && run.cost == null && <p className="hint">Cost unavailable</p>}
        </section>
      </section>
      {(series.length > 0 || agents.length > 0) && <UsageChart usage={usage} live={live} table height={148} id={id} compact />}
    </section>
  );
}
