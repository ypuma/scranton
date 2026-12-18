// Cost and usage of a run as the islands draw it, from public/js/usage-chart.js's chartModel and usageFigures: the
// run's and the chat's figures, Cost | Tokens, one diagram of the cumulative value stacked by agent (read with the
// pointer or the arrow keys), and the same as a table. table: list every agent with its calls, tokens, cost and
// share; without it a legend names the bands. The diagram is no live region; only a point read with the keys is said.
import { useEffect, useMemo, useRef, useState } from 'react';
import { chartModel, usageFigures, METRICS } from '/js/usage-chart.js';
import { formatTokens, formatCost } from '/js/format.js';

function Fig({ label, f, estimated, hidden }) {
  if (hidden) return null;
  return (
    <div className="usage-fig">
      <dt>{label}</dt>
      <dd>
        <span className="usage-value mono">{f.cost}</span>{' '}
        {estimated && <span className="usage-est" title="Priced from a table of model prices, not billed figures">estimated</span>}{' '}
        <span className="usage-tokens mono">{f.tokens}</span><span className="usage-sub">{f.sub}</span>
      </dd>
    </div>
  );
}

const Swatch = ({ tone }) => <span className="chart-swatch" data-tone={tone === null || tone === undefined ? undefined : String(tone)} aria-hidden="true" />;

// usage: the usage of a run view (activity-model.js); live: the run is going (the time axis runs to now)
export function UsageChart({ usage, live = false, now = null, table = false, height = 150, id = 'usage', compact = false }) {
  const [chosen, setChosen] = useState(null);
  const [at, setAt] = useState(null);
  const [spoken, setSpoken] = useState('');
  const [width, setWidth] = useState(320);
  const box = useRef(null);
  const diagram = !compact || (usage?.run?.calls >= 2 && usage.series.length >= 2);
  useEffect(() => {
    const el = box.current;
    if (!el || !globalThis.ResizeObserver) return undefined;
    const ro = new ResizeObserver(() => {
      const w = Math.round(el.clientWidth);
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [diagram]);
  const metric = chosen ?? (usage?.costSeries || !usage?.series?.length ? 'cost' : 'tokens');
  // a run that is going extends the time axis to now, a few seconds at a time
  const end = live ? Math.ceil((now ?? Date.now()) / 5000) * 5000 : null;
  const model = useMemo(() => chartModel(usage, { metric, width, height, end }), [usage, metric, width, height, end]);
  const point = model.empty || at === null || at >= model.points.length ? null : model.points[at];
  const f = usageFigures(usage);
  const agents = usage?.agents ?? [];
  const tone = (aid) => (model.empty ? null : model.bands.find((b) => b.id === aid)?.tone ?? model.bands.find((b) => b.id === 'other')?.tone ?? null);
  const move = (next, speak) => {
    setAt(next);
    if (speak) setSpoken(next === null || model.empty ? '' : model.points[next].text);
  };
  const keys = (ev) => {
    if (model.empty) return;
    const n = model.points.length - 1;
    const from = at ?? n;
    const to = { ArrowLeft: Math.max(0, from - 1), ArrowRight: Math.min(n, from + 1), Home: 0, End: n }[ev.key];
    if (to === undefined) {
      if (ev.key === 'Escape' && at !== null) move(null, true);
      return;
    }
    ev.preventDefault();
    move(to, true);
  };
  const pointer = (ev) => {
    if (model.empty) return;
    const r = ev.currentTarget.querySelector('svg')?.getBoundingClientRect();
    const px = ((ev.clientX - (r?.left ?? 0)) / (r?.width || width)) * width;
    // the value under the pointer is that of the last call before it
    let i = model.points.findLastIndex((p) => p.x <= px);
    if (i < 0) i = 0;
    if (i !== at) move(i, false);
  };
  return (
    <div className="usage">
      {usage?.simulated && <p className="usage-note">Demo figures are simulated and excluded from chat totals.</p>}
      {!compact && <dl className="usage-figs">
        <Fig label="This run" f={f} estimated={f.estimated} />
        <Fig label="This chat" f={f.chat ?? f} estimated={Boolean(usage?.chat?.estimated) && usage?.chat?.cost !== null} hidden={!f.chat} />
      </dl>}
      {diagram && <>
        <div className="segmented usage-metric" role="group" aria-label="The diagram shows">
          {METRICS.filter(m => !compact || m !== 'cost' || usage.costSeries).map((m) => (
            <button key={m} type="button" className="seg" data-metric={m} aria-pressed={m === metric} onClick={() => { setChosen(m); setAt(null); }}>{m === 'cost' ? 'Cost' : 'Tokens'}</button>
          ))}
        </div>
        <div ref={box} className="chart" tabIndex={0} role="group" aria-describedby={`${id}-readout`} data-empty={String(Boolean(model.empty))}
          aria-label={model.empty ? `Usage diagram, ${metric}: nothing to show yet` : `${model.summary}. Arrow keys read the points.`}
          onKeyDown={keys} onPointerMove={pointer} onPointerLeave={() => move(null, false)} onBlur={() => move(null, false)}>
          <svg className="chart-svg" aria-hidden="true" focusable="false" viewBox={`0 0 ${width} ${height}`} height={height}>
            {!model.empty && (
              <>
                <g className="chart-grid">
                  {model.yTicks.map((t) => (
                    <g key={`y${t.y}`}><line x1={model.plot.left} x2={model.plot.right} y1={t.y} y2={t.y} /><text x={model.plot.left - 6} y={t.y + 3} textAnchor="end">{t.label}</text></g>
                  ))}
                  {model.xTicks.map((t, i) => (
                    <text key={`x${t.x}`} x={t.x} y={height - 6} textAnchor={i === 0 ? 'start' : t.x > model.plot.right - 16 ? 'end' : 'middle'}>{t.label}</text>
                  ))}
                </g>
                {model.bands.map((b) => <path key={b.id} className="chart-band" data-tone={b.tone} data-band={b.id} d={b.d} />)}
                <path className="chart-total" d={model.total.d} />
                {point && (
                  <g className="chart-cursor"><line x1={point.x} x2={point.x} y1={model.plot.top} y2={model.plot.bottom} /><circle cx={point.x} cy={point.y} r={3} /></g>
                )}
              </>
            )}
          </svg>
          {model.empty && (
            <p className="chart-empty">
              {!usage?.series?.length ? 'No usage yet. The diagram starts with the first model call.'
                : metric === 'cost' ? 'This run reports no cost per call. Tokens can be shown instead.' : 'No tokens reported yet.'}
            </p>
          )}
        </div>
        <p className="chart-readout mono" id={`${id}-readout`} aria-live="off">{model.empty ? '' : point ? point.text : `Latest: ${model.latest}`}</p>
        <p className="sr-only" role="status" aria-live="polite">{spoken}</p>
      </>}
      {table && agents.length > 0 && (
        <table className="usage-table">
          <caption className="sr-only">Usage by agent</caption>
          <thead><tr>{['Agent', 'Calls', 'Tokens', 'Cost', usage?.shareMetric === 'tokens' ? 'Token share' : 'Cost share'].map((t) => <th key={t} scope="col">{t}</th>)}</tr></thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                {/* the column says the name short */}
                <th scope="row" title={a.full && a.full !== a.name ? a.full : undefined}><Swatch tone={tone(a.id)} />{a.name}</th>
                <td className="mono" data-caption="Calls">{String(a.calls)}</td><td className="mono" data-caption="Tokens">{formatTokens(a.tokens)}</td>
                <td className="mono" data-caption="Cost">{a.cost === null ? '-' : formatCost(a.cost)}</td><td className="mono" data-caption="Share">{`${Math.round(a.share * 100)}%`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!table && !model.empty && model.bands.length > 0 && (
        <ul className="chart-legend">
          {model.bands.map((b) => <li key={b.id}><Swatch tone={b.tone} /><span className="chart-name">{b.name}</span><span className="mono">{b.label}</span></li>)}
        </ul>
      )}
      {diagram && !model.empty && (
        <details className="chart-data">
          <summary>Diagram as a table</summary>
          <table className="usage-table chart-points">
            <caption className="sr-only">{`Cumulative ${model.metric} by agent`}</caption>
            <thead><tr>{['Elapsed', 'Total', ...model.columns].map((t) => <th key={t} scope="col">{t}</th>)}</tr></thead>
            <tbody>
              {model.rows.map((r) => (
                <tr key={r.time}><th className="mono" scope="row">{r.time}</th>{[r.total, ...r.parts].map((t, i) => <td key={`${r.time}-${i}`} className="mono">{t}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
