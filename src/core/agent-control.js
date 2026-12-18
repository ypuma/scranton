// Read-only checks shared by HTTP and terminal decisions. Durable PENDING
// describes a workflow, not necessarily a running Team process.
import fs from 'node:fs';
import { approveToolCall, approvalKey, approvalReceipt } from './agent/approval.js';
import path from 'node:path';
import { localRun, matchingStop, ownerRevision, readRunHeartbeat, readRunLease, runOwnerStatus } from './run-lease.js';

function stateOf(hive) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(hive, 'state.json'), 'utf8'));
    if (!state?.runId) return { phase: 'unknown' };
    const ended = ['finished', 'aborted', 'failed'].includes(state.status);
    return { runId: state.runId, phase: ended ? 'ended' : 'active' };
  } catch (error) { return { phase: error.code === 'ENOENT' ? 'missing' : 'unknown' }; }
}

export function runState(hive, runId) {
  const state = stateOf(hive);
  return state.runId && state.runId !== runId ? 'other' : state.phase;
}

function gone(hive, lease, beat) {
  return localRun(lease) && runOwnerStatus(hive, lease, beat) === 'gone';
}

export function runInterrupted(hive, runId) {
  const lease = readRunLease(hive);
  return lease?.runId === runId && gone(hive, lease) || ['ended', 'other'].includes(runState(hive, runId));
}

function unavailable() {
  return Object.assign(Error('Run ownership cannot be verified. Retry after checking the run.'), { status: 503 });
}

function accepting(hive, lease) {
  const beat = readRunHeartbeat(hive, lease);
  if (beat?.cleanup === 'unresolved' || gone(hive, lease, beat)) return false;
  try {
    const stop = JSON.parse(fs.readFileSync(path.join(hive, 'control', 'stop.json'), 'utf8'));
    return !matchingStop(stop, lease);
  } catch (error) {
    if (error.code !== 'ENOENT') throw unavailable();
    return true;
  }
}

// One lazy snapshot per listing or decision. Never reuse it across requests.
// Standalone SDK workflows can wait across restarts without a Team lease.
export function approvalReader(hive) {
  let lease, revision, active, state;
  return (runId, detail) => {
    if (lease === undefined) {
      lease = readRunLease(hive);
      revision = ownerRevision(lease);
    }
    if (lease?.recoveryRequired) throw unavailable();
    const same = lease?.runId === runId;
    if (detail.approvalOwner != null && (!same || revision !== detail.approvalOwner)) return false;
    if (same && !(active ??= accepting(hive, lease))) return false;
    state ??= stateOf(hive);
    if (detail.approvalOwner != null && state.phase === 'unknown') throw unavailable();
    return state.phase !== 'ended' || state.runId !== runId;
  };
}

export function approvalExpired(deadline) {
  return deadline != null && !(typeof deadline === 'string' && Date.parse(deadline) > Date.now());
}

function decision(detail, { approved, grant }) {
  if (!approved) return 'deny';
  if (detail.tool !== 'request_access') return 'approve';
  return grant ?? detail.args?.mode;
}

export class ApprovalConflict extends Error {
  constructor(recorded) {
    const action = { approve: 'approved', deny: 'denied', read: 'granted read access', write: 'granted write access' }[recorded];
    super('Another answer already ' + action + '. Your answer did not replace it.');
    this.recorded = recorded;
  }
}

// A deduplicated send can return success to both an approval and a denial.
// Compare the persisted decision, never the caller or any displayed arguments.
export async function submitApproval(client, id, detail, approved, by) {
  await approveToolCall(client, id, detail, approved, by);
  const event = detail.approvalReceiptVersion === 1;
  if (!event && !client.sentMessage) return !client.requiresDeliveryReceipt;
  let stored;
  try {
    stored = event ? await client.getEvent(id, approvalReceipt(detail.step), { timeoutSeconds: 0.25 })
      : client.sentMessage(id, 'tool_approval', approvalKey(id, detail));
  } catch { return false; } // A failed read cannot establish which decision won.
  if (!stored || stored.callId !== detail.callId || typeof stored.approved !== 'boolean') return false;
  const recorded = decision(detail, stored);
  if (!['approve', 'deny', 'read', 'write'].includes(recorded)) return false;
  if (recorded !== decision(detail, { approved, grant: detail.grant })) throw new ApprovalConflict(recorded);
  return true;
}
