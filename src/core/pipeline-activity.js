import { amount, emptyUsage, foldUsage } from './usage.js';

// Keep cumulative counters and the bounded chart, never the prompts or calls.
// The ledger is in reservation order. Only events have completion timestamps.
export function pipelineMeter() {
  const totals = emptyUsage();
  let priced = true, cached = 0, estimates = 0, reserved = 0, holds = 0, maxCalls, maxTokens;
  function add(row, ts = null) {
    const input = amount(row.input_tokens), output = amount(row.output_tokens);
    if (row.reserved === true) { holds++; reserved += input + output; return; }
    cached += Math.min(input, amount(row.cached_input_tokens));
    if (row.estimated === true) estimates++;
    if (amount(row.max_llm_calls)) maxCalls = row.max_llm_calls;
    if (amount(row.max_total_tokens)) maxTokens = row.max_total_tokens;
    const cost = Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null;
    priced &&= cost !== null;
    const role = typeof row.role === 'string' && row.role && !Object.hasOwn(Object.prototype, row.role) ? row.role : 'unknown';
    foldUsage(totals, role, { input, output, cost }, ts);
    if (!priced) {
      const point = totals.series.at(-1);
      point.cost = null;
      for (const value of Object.values(point.byAgent)) value.cost = null;
    }
  }
  return { add, totals, get details() { return { priced, cached, estimates, reserved, holds, maxCalls, maxTokens }; } };
}

function covers(next, previous) {
  return Object.entries(previous.byAgent).every(([role, row]) => {
    const other = next.byAgent[role];
    return other && other.calls >= row.calls && other.input >= row.input && other.output >= row.output;
  });
}

export function usageSnapshot(status, events, ledger) {
  const a = events.totals, b = ledger.totals;
  // finish() is durable before llm_call. If a run stops in between, account
  // for the settled row without assigning it another call's timestamp.
  const matched = a.calls === b.calls && a.input === b.input && a.output === b.output && covers(b, a);
  const fromLedger = !matched && b.calls >= a.calls;
  const source = fromLedger ? ledger : events;
  const u = structuredClone(source.totals);
  if (fromLedger && a.calls && b.calls > a.calls && covers(b, a)) {
    const last = u.series.at(-1);
    u.series = structuredClone(a.series);
    if (u.series.length >= 120) u.series.splice(1, 1);
    u.series.push(last);
  }
  if (!u.calls || !source.details.priced) {
    u.cost = null;
    for (const row of Object.values(u.byAgent)) row.cost = null;
  }
  const saved = status.usage;
  let { holds, reserved } = ledger.details;
  const snapshotOnly = !u.calls && !holds && amount(saved?.calls) > 0;
  if (snapshotOnly) {
    holds = amount(saved.reserved_calls);
    reserved = amount(saved.reserved_tokens);
    const reservedInput = Math.min(reserved, amount(saved.reserved_input_tokens));
    u.calls = amount(saved.calls - holds);
    u.input = amount(saved.input_tokens - reservedInput);
    u.output = amount(saved.output_tokens - (reserved - reservedInput));
    u.tokens = u.input + u.output;
  }
  const agrees = saved?.calls === u.calls && saved.input_tokens === u.input && saved.output_tokens === u.output;
  if (!holds && agrees && Number.isFinite(saved.estimated_cost) && saved.estimated_cost >= 0) {
    u.cost = saved.estimated_cost;
    u.estimated = true;
  }
  u.startedAt = status.created_at ?? u.startedAt;
  u.cachedInput = matched ? Math.max(events.details.cached, ledger.details.cached) : source.details.cached;
  u.estimatedCalls = matched ? Math.max(events.details.estimates, ledger.details.estimates) : source.details.estimates;
  if (snapshotOnly) {
    u.cachedInput = Math.min(u.input, amount(saved.cached_input_tokens));
    u.estimatedCalls = amount(saved.estimated_calls - holds);
  }
  u.reservedCalls = holds;
  u.reservedTokens = reserved;
  u.budgetTokens = u.tokens - u.cachedInput + reserved;
  u.maxTotalTokens = amount(saved?.max_total_tokens) || events.details.maxTokens || null;
  u.maxCalls = amount(saved?.max_llm_calls) || events.details.maxCalls || null;
  return u;
}

export function pipelineUsage(status, calls, ledger = []) {
  const activity = pipelineMeter(), rows = pipelineMeter();
  for (const row of calls) activity.add(row, row.ts);
  for (const row of ledger) rows.add(row);
  return usageSnapshot(status, activity, rows);
}

export function stepTracker() {
  const done = new Set();
  let scope = null, merged = [];
  function add(event) {
    const d = event.data ?? {};
    // procedure precedes every implementer turn, even with guidance disabled.
    if (event.type === 'procedure' && d.role === 'implementer' && !d.lane) {
      scope = typeof d.scope === 'string' && d.scope.startsWith('step:') ? d.scope : null;
    }
    if (event.type === 'wave_merged') { merged = Array.isArray(d.merged) ? d.merged : []; scope = null; }
    if (event.type === 'replanned') { scope = null; merged = []; }
    if (event.type === 'route' && !d.lane && d.from === 'verify') {
      if (d.to === 'select_step') {
        if (merged.length) for (const id of merged) { if (typeof id === 'string' && id) done.add(id); }
        else if (scope) done.add(scope);
      }
      if (['select_step', 'replan', 'finalize'].includes(d.to)) { merged = []; scope = null; }
    }
  }
  function snapshot(status, plan, report) {
    const ids = new Set(Array.isArray(plan?.steps) ? plan.steps.map(s => s?.id) : []);
    const normalize = id => id.startsWith('step:') && !ids.has(id) ? id.slice(5) : id;
    const exact = Array.isArray(report?.steps);
    const raw = exact ? report.steps.map(s => s?.step_id).filter(id => typeof id === 'string' && id.startsWith('step:')) : [...done];
    const stepsDone = [...new Set(raw.map(normalize).filter(Boolean))];
    return { stepsDone, stepsDoneExact: exact || stepsDone.length === status.progress?.steps_done };
  }
  return { add, snapshot };
}

export function pipelineSteps(status, events, plan, report) {
  const tracker = stepTracker();
  for (const event of events) tracker.add(event);
  return tracker.snapshot(status, plan, report);
}
