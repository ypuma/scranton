import { amount } from './usage.js';
import { createJournalReader } from './journal-file.js';

export const emptyUsage = () => ({ used: 0, missing: 0 });
const tokens = (usage) => amount(usage?.input) + amount(usage?.output);

export function usageCounter() {
  const total = emptyUsage(), active = new Map();
  const attempt = { calls: 0, outsideWrites: 0 };
  return {
    add(event) {
      if (event.type === 'run_started') {
        attempt.startedAt = event.ts;
        attempt.isolation = event.execution?.isolation;
      }
      if (event.type === 'outside_write') attempt.outsideWrites++;
      if (event.type === 'run_finished') {
        attempt.status = event.status;
        attempt.summary = String(event.summary ?? '').slice(0, 600);
        attempt.endedAt = event.ts;
      }
      const id = event.instanceId ?? event.agent;
      if (event.type === 'instance_started') active.set(id, { used: 0, missing: 0 });
      if (event.type === 'agent_usage' || event.type === 'agent_usage_missing') {
        attempt.calls++;
        const usage = active.get(id) ?? { used: 0, missing: 0 };
        total.used += tokens(event.usage);
        usage.used += tokens(event.usage);
        if (event.type === 'agent_usage_missing') { total.missing++; usage.missing++; }
        active.set(id, usage);
      }
      if (event.type === 'agent_finished') {
        const recorded = active.get(id) ?? emptyUsage();
        const used = tokens(event.usage);
        total.used += Math.max(0, used - recorded.used);
        if (!recorded.missing && !used && !recorded.used) total.missing++;
        active.delete(id);
      }
    },
    value: () => ({ ...total, missing: total.missing + active.size }),
    summary: () => ({ ...attempt, tokens: total.used, missing: total.missing + active.size })
  };
}

// Keep each projection tied to the run that owns the pending question.
function questionsAndUsage(runId) {
  const counter = usageCounter();
  let pending = null, found = false, seq = 0;
  return {
    add(event) {
      if (event.runId !== runId) return;
      if (Number.isSafeInteger(event.seq)) {
        if (event.seq <= seq) return;
        seq = event.seq;
      }
      found = true;
      counter.add(event);
      if (event.type === 'hitl_request' && Number.isSafeInteger(event.seq)) {
        pending = { runId, requestSeq: event.seq, milestoneId: event.milestoneId, reason: event.reason, options: event.options };
      }
      if (event.type === 'hitl_response' || event.type === 'run_finished') pending = null;
    },
    snapshot() {
      return found ? { pendingHuman: structuredClone(pending), attempt: counter.summary() } : null;
    },
  };
}

export const createTeamJournal = limit => createJournalReader(questionsAndUsage, { limit });
