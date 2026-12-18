// The agent team as a conversation: Contract v1 events (docs/EVENTS.md, conversation mode included) and the run list
// of a chat -> the engine-neutral entries of the Chat view (chat-entries.js). Pure: no DOM, no fetch.
import { automaticDecision, displayName, roleTitle, roleOf, theName, gateLabel, writtenFile, countWritten, WRITTEN_LIMIT, orchestrationLine, planLine } from './state.js';
import { formatTokens, formatCost, formatDuration } from './format.js';
import { DECISION_LABEL } from './control.js';
import { CHAT_MAX } from './chat.js';
import { cleanText, cleanLine, REPLY_KINDS, REQUEST_TEXT_MAX } from './chat-entries.js';
import { projectChanges } from './project-changes.js';
import { toolHistory, resultLabel, resultTone, tracked } from './tool-results.js';
import { parsePlanText } from './plan.js';

// What the adapter reads. A page that buffers a live stream keeps these and drops the rest (agent_status is half
// of a run's events and says nothing here).
export const CHAT_EVENT_TYPES = new Set([
  'run_started', 'plan_ready', 'instance_started', 'agent_message', 'agent_tool', 'agent_finished', 'hive_write',
  'milestone_started', 'milestone_finished', 'cycle_result', 'gate_result', 'chat_message', 'chat_delivery',
  'hitl_request', 'hitl_response', 'run_reply', 'run_finished',
]);

export const teamChatEvent = e => CHAT_EVENT_TYPES.has(e.type) || (e.type === 'agent_status' && Boolean(e.toolResult));

const YOU = Object.freeze({ id: 'human', name: 'You', title: '' });
const SYSTEM = Object.freeze({ id: 'system', name: 'Scranton', title: '' });
const OUTCOME = { success: 'Success', partial: 'Partial', failed: 'Failed', aborted: 'Aborted' };
const MILESTONE_TONE = { passed: 'ok', skipped: 'warn', blocked: 'warn' };
const GATE_TONE = { passed: 'ok', failed: 'fail' };
const HIVE_KIND = { task: 'task', handoff: 'handoff', bug_report: 'bug report', feedback: 'feedback' };

const ts = (e) => (typeof e.ts === 'string' ? e.ts : '');
const where = (milestoneId, cycle) => [cleanLine(milestoneId, 40), Number.isInteger(cycle) ? `cycle ${cycle}` : ''].filter(Boolean).join(' · ');

// Names and titles come from the reducer state of the run on screen, else from the roles the run itself listed.
function namesFor(runId, events, state) {
  if (state?.runId === runId) return state;
  const started = events.find((e) => e.type === 'run_started');
  return { roles: Array.isArray(started?.roles) ? started.roles : [], instances: {} };
}

// inText: the name as a sentence says it ("the Planner")
function sender(id, names) {
  if (id === 'human') return YOU;
  if (id === 'system' || typeof id !== 'string' || !id) return SYSTEM;
  const role = roleOf(id, names) ?? id;
  return { id: cleanLine(role, 64), name: cleanLine(displayName(role, names), 60), title: cleanLine(roleTitle(role, names), 60), inText: cleanLine(theName(role, names), 64) };
}

// "to the Developer (m2)", and how the delivery stands unless it simply arrived
function route(to, delivery, reason, names, stale = false) {
  const state = delivery === 'rejected' ? `rejected${reason ? `: ${cleanLine(reason, 120)}` : ''}`
    : delivery === 'unknown' ? 'delivery unknown'
      : delivery === 'queued' ? (stale ? 'queued, not picked up yet' : 'queued') : '';
  return [`to ${cleanLine(typeof to === 'string' && to ? theName(to, names) : '', 80) || '?'}`, state].filter(Boolean).join(' · ');
}
const routeTone = (delivery) => (delivery === 'rejected' ? 'fail' : delivery === 'unknown' ? 'warn' : null);
// delivered and rejected are final, and a late queued echo does not undo an unknown outcome (as the reducer)
const keeps = (was, next) => was === 'delivered' || was === 'rejected' || (was === 'unknown' && next === 'queued');

// Use the final snapshot when available. Older journals know only the agents' writes.
function outcome(status, t, files, integrated) {
  const end = Date.parse(t.finishedAt ?? '') - Date.parse(t.startedAt ?? '');
  return [
    t.simulated ? 'Demo' : '', OUTCOME[status] ?? cleanLine(status, 24),
    t.total ? `${t.passed}/${t.total} milestones` : '',
    integrated ? (files || integrated.total ? `${integrated.total} file${integrated.total === 1 ? '' : 's'} integrated` : '')
      : files ? `${t.limited ? 'At least ' : ''}${files} file${files === 1 ? '' : 's'} written` : '',
    !t.simulated && t.turns ? `${formatTokens(t.input + t.output)} tokens` : '',
    !t.simulated && t.turns ? formatCost(t.cost) : '',
    Number.isFinite(end) && end >= 0 ? formatDuration(end) : '',
  ].filter(Boolean).join(' · ');
}

// The engine's own summary without what the page already shows around it: the status (the outcome line under the
// reply) and the request (the message the run starts with).
function plainSummary(raw, request) {
  const text = typeof raw === 'string' ? raw : '';
  const asked = cleanLine(request ?? '', 4000);
  const lines = text.replace(/^Run finished with status "[a-z_]+": */, '').split('\n')
    .filter((l) => !(asked && l.startsWith('Request: ') && cleanLine(l.slice(9), 4000) === asked));
  return lines.join('\n').trim() || text;
}

function message(event, cache) {
  const prior = cache?.get(event);
  if (prior && prior.raw === event.text) return prior;
  const body = cleanText(event.text);
  const next = { raw: event.text, body, plan: parsePlanText(body.text) };
  cache?.set(event, next);
  return next;
}

// One run from its events, in the order they happened.
function detail(runId, events, { state, listed, outbox, messages }) {
  const names = namesFor(runId, events, state);
  const speakers = new Map();
  function who(id) {
    if (!speakers.has(id)) speakers.set(id, sender(id, names));
    return speakers.get(id);
  }
  // a run without agent messages (an older run, a CLI run, a recording) speaks through its mailbox summaries
  const conversation = events.some((e) => e.type === 'agent_message');
  const out = [];
  const lanes = new Map();
  const tools = new Map();
  const over = state?.runId === runId ? state.status === 'exited' || Boolean(state.result) : Boolean(listed?.endedAt);
  const results = toolHistory(events, over);
  const chats = new Map();
  const milestones = new Set();
  // the last message of every instance, and the lines of milestones that were aborted
  const spoken = new Map();
  const aborted = [];
  const counted = state?.runId === runId && Array.isArray(state.written);
  const files = counted ? null : new Set();
  const t = { input: 0, output: 0, cost: 0, turns: 0, passed: 0, total: 0, limited: counted && state.writtenLimited, startedAt: null, finishedAt: null };
  t.simulated = Boolean(listed?.simulated || (state?.runId === runId && state.execution?.simulated));
  let asked = null;
  let reply = null;
  let request = null;

  for (const e of events) {
    switch (e.type) {
      case 'run_started':
        if (request) break;
        t.startedAt = ts(e);
        t.simulated ||= e.execution?.simulated === true;
        request = { id: `req-${runId}`, runId, kind: 'request', ts: ts(e), who: YOU, ...cleanText(e.request, REQUEST_TEXT_MAX) };
        out.push(request);
        break;

      case 'instance_started':
        lanes.set(e.instanceId ?? e.id, e.milestoneId ?? null);
        break;

      case 'plan_ready': {
        const n = Array.isArray(e.milestones) ? e.milestones.length : 0;
        t.total = n;
        out.push({ id: `plan-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e), text: planLine(e), tone: null });
        break;
      }

      case 'agent_message': {
        tools.delete(e.instanceId || e.agent);
        const { body, plan } = message(e, messages);
        // a turn that ends on the words it already said repeats them as its final message: said once, marked final
        const last = spoken.get(e.instanceId || e.agent);
        if (e.final === true && last && !last.final && last.text === body.text && last.context === where(e.milestoneId, e.cycle)) {
          last.final = true;
          break;
        }
        const said = {
          id: `msg-${runId}-${e.seq}`, runId, kind: 'agent', ts: ts(e), who: who(e.agent), context: where(e.milestoneId, e.cycle),
          text: body.text, final: e.final === true, truncated: body.truncated || e.truncated === true,
          // the planner's message is its plan as JSON: the view shows it as a plan
          ...(plan ? { plan } : {}),
        };
        spoken.set(e.instanceId || e.agent, said);
        out.push(said);
        break;
      }

      // the tools an instance uses between two of its messages are one line: how many, and the last one
      case 'agent_tool': {
        const key = e.instanceId || e.agent;
        if (!results.has(e)) break;
        const result = results.get(e);
        if (files && !t.limited) {
          const file = writtenFile(e, result);
          if (file && files.size < WRITTEN_LIMIT) files.add(file);
          else if (file && !files.has(file)) t.limited = true;
        }
        const label = cleanLine(orchestrationLine(e.tool, e.detail) ?? `${e.tool ?? ''} ${e.detail ?? ''}`, 160);
        const call = tracked(e) ? `${label} · ${resultLabel(result)}` : label;
        // A later success must not hide an error, partial output or a check run after an unsuccessful edit.
        const notable = result && (resultTone(result) !== 'good' || result.truncated);
        const open = !notable && tools.get(key);
        if (open) {
          open.count += 1;
          open.entry.ts = ts(e);
          open.entry.text = `${open.count} tools, last: ${call}`;
          break;
        }
        const entry = { id: `tool-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e), who: who(e.agent), context: where(lanes.get(e.instanceId)), text: call, tone: null };
        if (notable) {
          tools.delete(key);
          entry.tone = resultTone(result) === 'bad' ? 'fail' : 'warn';
        } else tools.set(key, { entry, count: 1 });
        out.push(entry);
        break;
      }

      case 'agent_finished':
        tools.delete(e.instanceId || e.agent);
        t.turns += 1;
        t.input += Number(e.usage?.input) || 0;
        t.output += Number(e.usage?.output) || 0;
        t.cost += Number(e.usage?.cost) || 0;
        break;

      case 'hive_write':
        if (conversation || e.from === 'human' || e.kind === 'hitl' || !cleanLine(e.summary)) break;
        out.push({
          id: `note-${runId}-${e.seq}`, runId, kind: 'agent', ts: ts(e), who: who(e.from),
          context: [cleanLine(e.milestoneId, 40), `${HIVE_KIND[e.kind] ?? cleanLine(e.kind, 24)} to ${who(e.to).inText ?? who(e.to).name}`].filter(Boolean).join(' · '),
          ...cleanText(e.summary), final: true,
        });
        break;

      case 'milestone_started':
        milestones.add(e.milestoneId);
        t.total = Math.max(t.total, Number.isInteger(e.total) ? e.total : 0, milestones.size);
        out.push({ id: `ms-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e), text: cleanLine(`${e.milestoneId} started: ${e.title ?? ''}`, 200), tone: null });
        break;

      case 'milestone_finished':
        // a blocked milestone finishes without ever starting
        milestones.add(e.milestoneId);
        t.total = Math.max(t.total, milestones.size);
        if (e.status === 'passed') t.passed += 1;
        out.push({
          id: `ms-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e),
          text: cleanLine(`${e.milestoneId} ${e.status}${e.reason ? `: ${e.reason}` : ''}`, 240), tone: MILESTONE_TONE[e.status] ?? 'fail',
        });
        if (e.status === 'aborted' && !e.reason) aborted.push(out.at(-1));
        break;

      case 'cycle_result':
        out.push({
          id: `cycle-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e),
          text: cleanLine(`${e.milestoneId} cycle ${e.cycle} ${e.result}${e.reason ? `: ${e.reason}` : ''}`, 240), tone: e.result === 'passed' ? 'ok' : 'fail',
        });
        break;

      case 'gate_result':
        out.push({
          id: `gate-${runId}-${e.seq}`, runId, kind: 'activity', ts: ts(e), who: who(e.agent), context: where(e.milestoneId, e.cycle),
          // the run panel's words for the verdict; the keyword goes with it, out of the line
          text: cleanLine(gateLabel(roleOf(e.agent, names) ?? e.agent, e.result), 120), tone: GATE_TONE[e.result] ?? 'warn',
          ...(e.keyword ? { keyword: cleanLine(e.keyword, 40) } : {}),
        });
        break;

      case 'chat_message': {
        const id = typeof e.id === 'string' && e.id ? e.id : `seq-${e.seq}`;
        const known = chats.get(id);
        const delivery = known && keeps(known.delivery, e.delivery) ? known.delivery : e.delivery;
        const reason = delivery === e.delivery ? e.reason : known?.reason;
        const human = e.from === 'human';
        if (human && !known) tools.clear();
        const entry = known?.entry ?? {};
        Object.assign(entry, {
          id: `chat-${runId}-${id}`, runId, kind: human ? 'human' : 'agent', ts: ts(e), who: who(e.from),
          context: route(e.to, delivery, reason, names), ...cleanText(e.text, CHAT_MAX), tone: routeTone(delivery),
          ...(human ? {} : { final: false }),
        });
        if (!known) out.push(entry);
        chats.set(id, { entry, to: e.to, delivery, reason });
        break;
      }

      case 'chat_delivery': {
        const c = chats.get(e.id);
        if (!c || keeps(c.delivery, e.delivery)) break;
        c.delivery = e.delivery;
        c.reason = e.reason;
        c.entry.context = route(c.to, c.delivery, c.reason, names);
        c.entry.tone = routeTone(c.delivery);
        break;
      }

      case 'hitl_request':
        tools.clear();
        if (asked) asked.tone = null;
        asked = { id: `ask-${runId}-${e.seq}`, runId, kind: 'question', ts: ts(e), who: who('michael'), context: where(e.milestoneId), ...cleanText(e.reason), tone: 'warn' };
        out.push(asked);
        break;

      case 'hitl_response': {
        tools.clear();
        if (asked) asked.tone = null;
        asked = null;
        const decision = DECISION_LABEL[e.decision] ?? cleanLine(e.decision, 40);
        if (automaticDecision(e)) {
          out.push({
            id: 'ans-' + runId + '-' + e.seq, runId, kind: 'activity', ts: ts(e), who: SYSTEM, context: where(e.milestoneId),
            text: 'Automatic decision · ' + decision + (e.by === 'unattended' ? ' (no terminal attached)' : ' (run policy)'), tone: 'warn',
          });
          break;
        }
        const chose = 'You chose ' + decision;
        const feedback = cleanText(e.feedback);
        out.push({
          id: `ans-${runId}-${e.seq}`, runId, kind: 'human', ts: ts(e), who: YOU, context: where(e.milestoneId),
          text: feedback.text.trim() ? `${chose}\n\n${feedback.text.trim()}` : chose, truncated: feedback.truncated, tone: null,
        });
        break;
      }

      case 'run_reply': {
        if (reply) break;
        const body = cleanText(e.from === 'system' ? plainSummary(e.text, request?.text) : e.text);
        reply = {
          id: `rep-${runId}`, runId, kind: 'reply', ts: ts(e), who: who(e.from), context: '',
          text: body.text, truncated: body.truncated || e.truncated === true, tone: null,
          replyKind: REPLY_KINDS.includes(e.kind) ? e.kind : 'summary',
        };
        out.push(reply);
        break;
      }

      case 'run_finished':
        t.finishedAt = ts(e);
        // nobody answers a run that is over
        if (asked) asked.tone = null;
        asked = null;
        if (!reply) {
          reply = {
            id: `rep-${runId}`, runId, kind: 'reply', ts: ts(e), who: SYSTEM, context: '',
            ...cleanText(e.summary || `Run ${e.status ?? 'finished'}`), tone: null, replyKind: 'summary',
          };
          out.push(reply);
        }
        reply.tone = e.status === 'success' ? 'ok' : 'fail';
        // the run on screen: the reducer saw all of its events, a page's buffer may have dropped early ones
        reply.context = outcome(e.status, t, counted ? countWritten(state) : files.size, projectChanges(e.integrated));
        // an aborted run names its aborted milestones in its reply: their own lines would say it again
        if (e.status === 'aborted' && aborted.length) {
          const removed = new Set(aborted);
          let keep = 0;
          for (const x of out) if (!removed.has(x)) out[keep++] = x;
          out.length = keep;
          aborted.length = 0;
        }
        break;

      default:
        break;
    }
  }

  // A process can exit before it has a chance to write run_finished.
  if (over && asked) asked.tone = null;
  // events that start after the request (a trimmed buffer): the run list still knows what was asked
  if (!request && listed?.goal) out.unshift({ id: `req-${runId}`, runId, kind: 'request', ts: listed.startedAt ?? '', who: YOU, ...cleanText(listed.goal, REQUEST_TEXT_MAX) });
  // sent from this page, not echoed by the stream yet
  for (const o of outbox) {
    if (o.runId !== runId || chats.has(o.id)) continue;
    out.push({
      id: `chat-${runId}-${o.id}`, runId, kind: 'human', ts: typeof o.ts === 'string' ? o.ts : '', who: YOU,
      context: route(o.to, o.delivery, o.reason, names, o.stale === true), ...cleanText(o.text, CHAT_MAX), tone: routeTone(o.delivery),
    });
  }
  return out;
}

// One run of the run list as it reads before its events are loaded: what was asked and what came back. from: who
// writes a chat's replies (the Planner; the Assistant in a task chat), as the run list does not say it.
function digest(run, from = 'michael') {
  const out = [{ id: `req-${run.runId}`, runId: run.runId, kind: 'request', ts: run.startedAt ?? '', who: YOU, ...cleanText(run.goal, REQUEST_TEXT_MAX) }];
  const kind = REPLY_KINDS.includes(run.reply?.kind) ? run.reply.kind : 'summary';
  const body = cleanText(run.reply ? run.reply.text : run.summary || (OUTCOME[run.status] ? `Run ${run.status}` : ''));
  if (!body.text.trim()) return out;
  out.push({
    id: `rep-${run.runId}`, runId: run.runId, kind: 'reply', ts: run.endedAt ?? run.startedAt ?? '',
    who: kind === 'summary' ? SYSTEM : sender(from, null), context: [run.simulated && 'Demo', OUTCOME[run.status]].filter(Boolean).join(' · '),
    text: body.text, truncated: body.truncated || run.reply?.truncated === true,
    tone: OUTCOME[run.status] ? (run.status === 'success' ? 'ok' : 'fail') : null, replyKind: kind,
  });
  return out;
}

// The journal may overlap an archived detail load. A (run, seq) identifies one
// event. Tool receipts can be adjacent to their start rather than in seq order.
function distinct(events) {
  const seen = new Set();
  return events.filter(e => {
    if (!Number.isSafeInteger(e.seq)) return true;
    if (seen.has(e.seq)) return false;
    seen.add(e.seq);
    return true;
  });
}

// events: live Contract v1 events or any number of runs.
// archives: thread's earlier runs, one immutable list per run.
// state: the reducer state of the run on screen. runs: the chat's run list (scope.js parseRuns), oldest first.
// outbox: messages this page sent that the stream has not echoed yet.
// replyFrom: who writes the replies of a listed run without events ('pam' in a task chat).
export function teamChatAdapter({ events = [], archives, state = null, runs = [], outbox = [], replyFrom = 'michael' } = {}, cache = null) {
  const byRun = new Map(archives);
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object' || typeof e.type !== 'string' || typeof e.runId !== 'string' || !e.runId) continue;
    const batch = byRun.get(e.runId);
    if (!batch) byRun.set(e.runId, [e]);
    else if (archives?.get(e.runId) === batch) byRun.set(e.runId, [...batch, e]);
    else batch.push(e);
  }
  const listed = new Map((Array.isArray(runs) ? runs : []).filter((r) => r && typeof r.runId === 'string').map((r) => [r.runId, r]));
  const order = [...listed.keys(), ...[...byRun.keys()].filter((id) => !listed.has(id))];
  const pending = Array.isArray(outbox) ? outbox : [];
  return order.flatMap(runId => {
    const record = listed.get(runId) ?? null;
    const batch = byRun.get(runId);
    if (!batch) return digest(record, replyFrom);
    const stable = cache && batch === archives?.get(runId) && runId !== state?.runId && !pending.some(row => row.runId === runId);
    const last = stable && cache.archive.get(batch);
    if (last && last.record === record) return last.entries;
    const entries = detail(runId, distinct(batch), { state, listed: record, outbox: pending, messages: cache?.messages });
    if (stable) cache.archive.set(batch, { record, entries });
    return entries;
  });
}

// A page's immutable event objects live as long as their journal. Keep parsed message
// text with the event. Recompute the active run so late results can regroup tools.
export function createTeamTranscript() {
  const cache = { messages: new WeakMap(), archive: new WeakMap() };
  return input => teamChatAdapter(input, cache);
}
