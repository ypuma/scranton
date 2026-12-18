import path from 'node:path';
import { knownSecrets, maskDiagnostic } from './diagnostic-secrets.js';
import { digest as hash } from './dreaming/storage.js';
import { historyBudget, historyRuns, journal, json, validName as id } from './dreaming/history.js';
import { redact, boundedRedact, REFLECTION_SIZE } from './dreaming/reflection.js';

// Short parts keep their full text; what they leave unused goes to longer parts (water-filling).
function share(lengths, budget = REFLECTION_SIZE.runChars, cap = REFLECTION_SIZE.partChars) {
  const out = lengths.map(() => 0);
  let open = lengths.map((n, i) => i).filter((i) => lengths[i] > 0), left = budget;
  while (open.length) {
    const fair = Math.floor(left / open.length);
    const fits = open.filter((i) => Math.min(lengths[i], cap) <= fair);
    if (!fits.length) { for (const i of open) out[i] = Math.min(fair, cap); break; }
    for (const i of fits) { out[i] = Math.min(lengths[i], cap); left -= out[i]; }
    open = open.filter((i) => !fits.includes(i));
  }
  return out;
}
const unavailable = 'Some reflection sources were missing, unsafe, malformed or over limit; they were excluded.';
const fail = () => { throw Error('Unavailable reflection source'); };

export function createDreamingReflectionSources({ dataDir, projectId, env = process.env }) {
  if (!id(projectId)) fail();
  const base = path.resolve(dataDir), scope = `projects/${projectId}`;
  function clean(value, secrets) {
    if (typeof value !== 'string') return '';
    return redact(maskDiagnostic(value, secrets).replace(/[\x00-\x1f]/g, ' ')
      .replace(/\b[A-Za-z]:[\\/][^\s"<>]+|\\\\[^\s"<>]+|(^|[\s"'(=])\/[^\s"<>]+/g, ' [private path]')
      .replace(/https?:\/\/[^\s]+/gi, (url) => { try { const u = new URL(url); return u.username || u.password || u.search || u.hash ? '[private URL]' : url; } catch { return '[private URL]'; } }).trim());
  }
  function collectReflection() {
    const runs = [], limitations = new Set(), budget = historyBudget();
    const excluded = () => limitations.add(unavailable);
    function team(root, archiveId, chatId) {
      const hive = scope + '/chats/' + chatId + '/hive';
      const r = journal(base, root + '/events.jsonl', budget, 'team', archiveId);
      const start = r.rows[0], end = r.rows.at(-1);
      if (start.execution?.simulated || start.demo || start.internal || !['success', 'partial', 'failed', 'aborted'].includes(end.status)) return;
      const parts = [];
      for (const e of r.rows.toReversed()) {
        if (parts.length >= 3) break;
        if (e.type === 'hitl_response' && e.decision === 'feedback') parts.push({ role: 'user', text: e.feedback, at: e.ts });
        if (e.type === 'chat_message' && e.from === 'human' && e.delivery !== 'rejected') parts.push({ role: 'user', text: e.text, at: e.ts });
      }
      parts.push({ role: 'user', text: start.request, at: start.ts });
      const reply = r.rows.findLast((e) => e.type === 'run_reply' && !e.truncated);
      if (reply) parts.push({ role: 'assistant', text: reply.text, at: reply.ts });
      // Gate verdicts are model-written claims (assistant role), not recorded outcomes; the last failure carries the lesson.
      const verdicts = r.rows.filter((e) => e.type === 'cycle_result' && typeof e.reason === 'string' && e.reason.trim() && typeof e.milestoneId === 'string' && Number.isInteger(e.cycle));
      for (const e of [...new Set([verdicts.findLast((v) => v.result === 'failed'), verdicts.at(-1)])].filter(Boolean).sort((x, y) => x.seq - y.seq))
        parts.push({ role: 'assistant', text: `Gate report for ${e.milestoneId} cycle ${e.cycle}: ${e.reason}`, at: e.ts });
      const exits = r.rows.filter((e) => e.type === 'agent_finished' && Number.isInteger(e.exitCode)).slice(-3).map((e) => e.exitCode);
      parts.push({ role: 'outcome', text: `Recorded Team terminal status: ${end.status}.${exits.length ? ` Last agent exit codes: ${exits.join(', ')} (exit codes alone do not prove correctness).` : ''}`, at: end.ts });
      // The canonical archive locator also names the still-live original journal.
      const source = { ...r.source, path: `${hive}/runs/${start.runId}/events.jsonl` };
      runs.push({ key: `team:${start.runId}:${hive}`, at: end.ts, parts, sources: [source] });
    }
    function pipeline(root, runId) {
      const read = (file) => json(base, file, budget);
      const s = read(`${root}/status.json`), m = read(`${root}/run.json`);
      if (s.value.run_id !== runId || m.value.run_id !== runId || m.value.demo || m.value.internal || !['succeeded', 'failed', 'cancelled', 'rejected'].includes(s.value.status)) return;
      const r = journal(base, root + '/events.jsonl', budget, 'pipeline', runId), parts = [];
      if (r.rows.at(-1).data?.status !== s.value.status) fail();
      parts.push({ role: 'user', text: m.value.task, at: m.value.created_at });
      parts.push({ role: 'outcome', text: `Recorded Pipeline terminal status: ${s.value.status}.`, at: s.value.updated_at });
      const sources = [s.source, m.source, r.source];
      try {
        const reply = read(`${root}/delivery/reply.json`);
        parts.push({ role: 'assistant', text: reply.value.text, at: s.value.updated_at, sources: [s.source, m.source, reply.source] });
      } catch (e) { if (e.code !== 'ENOENT') excluded(); }
      for (const c of Array.isArray(s.value.checks) ? s.value.checks.slice(-3) : []) if (['passed', 'failed', 'timed_out', 'error'].includes(c?.status)) parts.push({ role: 'outcome', text: `Recorded check status: ${c.status}.`, at: s.value.updated_at });
      runs.push({ key: `pipeline:${runId}:${root}`, at: s.value.updated_at, parts, sources });
    }
    for (const { engine, root, runId, chatId } of historyRuns(base, projectId, budget, excluded)) {
      try {
        if (engine === 'team') team(root, runId, chatId);
        else pipeline(root, runId);
      } catch { excluded(); }
    }
    const signals = [], secrets = knownSecrets(env);
    const selected = [...new Map(runs.map((r) => [r.key, r])).values()].filter((r) => Number.isFinite(Date.parse(r.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key)).slice(0, 4);
    for (const run of selected) {
      const parts = run.parts.slice(0, 8), cleaned = parts.map((part) => clean(part.text, secrets)), allowance = share(cleaned.map((t) => t.length));
      let remaining = REFLECTION_SIZE.runChars;
      for (const [i, part] of parts.entries()) {
        const text = boundedRedact(cleaned[i], Math.min(allowance[i], remaining));
        if (!text || !Number.isFinite(Date.parse(part.at))) continue;
        remaining -= text.length;
        const sources = part.sources ?? run.sources;
        signals.push({ runId: hash(`${scope}:${run.key}`), id: hash(`${run.key}:${i}:${text}:${JSON.stringify(sources)}`).slice(0, 24), role: part.role, text, at: new Date(part.at).toISOString(), sources });
      }
    }
    return { signals, limitations: [...limitations] };
  }
  return { collectReflection };
}

export async function resolveReflectionModel(auth, selection) {
  if (typeof selection !== 'string' || selection.length > 240 || /[\s\x00-\x1f]/.test(selection) || !selection.includes('/')) throw Object.assign(Error('Select an authenticated reflection model'), { status: 400 });
  const slash = selection.indexOf('/'), provider = selection.slice(0, slash), model = selection.slice(slash + 1);
  let catalog, accounts;
  try { catalog = await auth.listModels(); accounts = await auth.listAccounts(); } catch { throw Object.assign(Error('Reflection model catalog unavailable'), { status: 409 }); }
  if (!accounts.some((a) => a.id === provider && a.status === 'signed_in') || !catalog.providers?.some((p) => p.id === provider && p.models?.some((m) => m.id === model))) throw Object.assign(Error('Selected reflection model is not authenticated or available'), { status: 400 });
  return selection;
}
