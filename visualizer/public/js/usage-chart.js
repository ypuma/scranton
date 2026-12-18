// Cost and usage of a run (.enma/live-activity-contract.md section 2): the figures, and one diagram of the
// cumulative cost or tokens over time, stacked by agent. chartModel is the geometry (no DOM, so Node can test it);
// the islands draw it (visualizer/src/shared/usage-chart.jsx).
import { formatTokens, formatCost } from './format.js';

export const METRICS = ['cost', 'tokens'];
// more agents than tones: the smallest share one band
export const BANDS_MAX = 5;
export const TABLE_ROWS_MAX = 12;
const PAD = { l: 46, r: 10, t: 8, b: 20 };
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400];

const round = (v) => Math.round(v * 10) / 10;

// The smallest 1-2-5 step that covers max in at most `ticks` steps.
export function niceStep(max, ticks = 3) {
  if (!(max > 0)) return 1;
  const raw = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw * (1 - 1e-9));
}

// Elapsed time as a tick or a readout says it: 45s, 2m, 1m 30s, 1h 5m.
export function shortTime(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

const formatOf = (metric) => (metric === 'cost' ? formatCost : (v) => formatTokens(v));

// usage: the usage of a run view (activity-model.js). end: where the time axis ends (now, for a run that is going).
// -> { empty: true, metric } | { metric, width, height, yTicks, xTicks, bands, total, points, summary, rows }
// A cumulative value holds until the next call, so every line is a step.
export function chartModel(usage, { metric = 'cost', width = 320, height = 150, end = null } = {}) {
  const pick = (v) => (metric === 'cost' ? v?.cost : v?.tokens);
  const pts = (usage?.series ?? []).filter((p) => typeof pick(p) === 'number');
  if (!pts.length) return { empty: true, metric };
  const fmt = formatOf(metric);
  const t0 = Math.min(usage.startedAt ?? pts[0].at, pts[0].at);
  const t1 = Math.max(end ?? 0, pts.at(-1).at, t0 + 1000);
  const last = pts.at(-1);

  const final = (id) => pick(last.by?.[id]) ?? 0;
  const ids = usage.agents.map((a) => a.id).filter((id) => final(id) > 0);
  const name = (id) => usage.agents.find((a) => a.id === id)?.name ?? id;
  let groups = ids.map((id) => ({ id, name: name(id), of: [id] }));
  if (groups.length > BANDS_MAX) {
    const keep = new Set([...ids].sort((a, b) => final(b) - final(a)).slice(0, BANDS_MAX - 1));
    groups = [...groups.filter((g) => keep.has(g.id)), { id: 'other', name: 'Other', of: ids.filter((id) => !keep.has(id)) }];
  }
  const part = (p, g) => g.of.reduce((n, id) => n + (pick(p.by?.[id]) ?? 0), 0);

  const top = Math.max(...pts.map(pick));
  const step = niceStep(top);
  const yMax = Math.max(step, Math.ceil(top / step - 1e-9) * step);
  const w = width - PAD.l - PAD.r;
  const h = height - PAD.t - PAD.b;
  const x = (t) => round(PAD.l + ((t - t0) / (t1 - t0)) * w);
  const y = (v) => round(PAD.t + (1 - v / yMax) * h);
  const xEnd = x(t1);

  // the corners of a step line through the points, left to right
  const corners = (value) => {
    const out = [[x(t0), y(0)]];
    let prev = 0;
    for (const p of pts) {
      const v = value(p);
      out.push([x(p.at), y(prev)], [x(p.at), y(v)]);
      prev = v;
    }
    out.push([xEnd, y(prev)]);
    return out;
  };
  const path = (list) => list.map(([px, py], i) => `${i ? 'L' : 'M'}${px} ${py}`).join('');

  const bands = groups.map((g, i) => {
    const below = (p) => groups.slice(0, i).reduce((n, b) => n + part(p, b), 0);
    return {
      id: g.id, name: g.name, tone: i, value: part(last, g), label: fmt(part(last, g)),
      d: `${path(corners((p) => below(p) + part(p, g)))}${path(corners(below).reverse()).replace(/^M/, 'L')}Z`,
    };
  });

  const yTicks = [];
  for (let v = 0; v <= yMax + step / 2; v += step) yTicks.push({ y: y(v), label: fmt(v) });
  const span = (t1 - t0) / 1000;
  const tStep = TIME_STEPS.find((s) => span / s <= 4) ?? TIME_STEPS.at(-1);
  const xTicks = [];
  for (let s = 0; s <= span + 1e-9; s += tStep) xTicks.push({ x: x(t0 + s * 1000), label: shortTime(s * 1000) });

  const points = pts.map((p) => ({
    x: x(p.at), y: y(pick(p)), elapsed: p.at - t0, total: pick(p),
    text: [shortTime(p.at - t0), `${fmt(pick(p))} total`, ...groups.filter((g) => part(p, g) > 0).map((g) => `${g.name} ${fmt(part(p, g))}`)].join(' · '),
  }));
  // the table a reader gets instead of the picture: at most TABLE_ROWS_MAX points, the newest always among them
  const every = Math.ceil(pts.length / TABLE_ROWS_MAX);
  const rows = pts.map((p, i) => ({ p, i })).filter(({ i }) => i === pts.length - 1 || i % every === 0)
    .map(({ p }) => ({ time: shortTime(p.at - t0), total: fmt(pick(p)), parts: groups.map((g) => fmt(part(p, g))) }));
  return {
    metric, width, height, plot: { left: PAD.l, right: width - PAD.r, top: PAD.t, bottom: height - PAD.b },
    yTicks, xTicks, bands, points, rows, columns: groups.map((g) => g.name),
    total: { d: path(corners(pick)), value: pick(last), label: fmt(pick(last)) },
    latest: `${fmt(pick(last))} after ${shortTime(last.at - t0)}`,
    summary: `Cumulative ${metric} over ${shortTime(t1 - t0)}: ${fmt(pick(last))}${bands.length ? ` (${bands.map((b) => `${b.name} ${b.label}`).join(', ')})` : ''}`,
  };
}

// The run's and the chat's figures as text. -> { cost, tokens, sub, estimated, chat }
export function usageFigures(usage) {
  const r = usage?.run ?? { cost: 0, tokens: 0, input: 0, output: 0, calls: 0, estimated: false };
  const money = (v, est) => (v === null || v === undefined ? 'not reported' : `${est ? '~' : ''}${formatCost(v)}`);
  const c = usage?.chat && usage.chat.of > 1 ? usage.chat : null;
  return {
    cost: usage?.simulated ? 'Demo' : money(r.cost, r.estimated), tokens: `${formatTokens(r.tokens)} tokens`, estimated: r.estimated && r.cost !== null,
    sub: `in ${formatTokens(r.input)} · out ${formatTokens(r.output)} · ${r.calls} model call${r.calls === 1 ? '' : 's'}`,
    chat: c ? {
      cost: money(c.cost, c.estimated), tokens: `${formatTokens(c.tokens)} tokens`,
      sub: c.runs < c.of ? `${c.runs} of ${c.of} runs report it` : `${c.of} runs`,
    } : null,
  };
}

// The engine admits calls against uncached input + output + holds. Cost
// estimates and the raw token chart measure different quantities.
export function budgetFigures(usage) {
  const b = usage?.budget;
  if (!b) return null;
  const settled = Math.max(0, b.charged - b.reserved);
  const calls = usage.run.calls + b.pending;
  const width = n => b.maxTokens > 0 ? Math.min(100, 100 * n / b.maxTokens) : 0;
  return { ...b, settled, calls,
    average: usage.run.calls ? Math.round(settled / usage.run.calls) : null,
    remaining: b.maxTokens == null ? null : Math.max(0, b.maxTokens - b.charged),
    over: b.maxTokens == null ? 0 : Math.max(0, b.charged - b.maxTokens),
    freeCalls: b.maxCalls == null ? null : Math.max(0, b.maxCalls - calls),
    usedWidth: width(settled), reservedWidth: Math.max(0, width(b.charged) - width(settled)),
  };
}
