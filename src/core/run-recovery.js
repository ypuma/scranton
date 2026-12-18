import fs from 'node:fs';
import { DEFAULT_MAX_FAILED_CYCLES, DEFAULT_MAX_STALLED_CYCLES, DEFAULT_MILESTONE_TOKEN_BUDGET } from './config.js';
import path from 'node:path';
import { readRunLease, readRunHeartbeat, runOwnerStatus, releaseRunLease, cliRecoveryStatus, localRun, ownerRevision, matchingStop } from './run-lease.js';
import { EventRecorder } from './events.js';
import { cleanupRunContainers } from './sandbox.js';
import { rejectResponse } from './file-control.js';
import { tryPidGate } from './pid-gate.js';
import { withFsRetry } from './util.js';

const recovering = new Map();
const conflict = (message) => Object.assign(Error(message), { status: 409 });

export function orphanSnapshot(hive, recoveryError = null) {
  const lease = readRunLease(hive);
  if (!lease) return null;
  const beat = readRunHeartbeat(hive, lease);
  const local = localRun(lease);
  if (!local) recoveryError = 'This run belongs to another host. Confirm that work has stopped there before releasing it.';
  let stopRequestedAt = null;
  try {
    const stop = JSON.parse(fs.readFileSync(path.join(hive, 'control', 'stop.json'), 'utf8'));
    if (matchingStop(stop, lease) && typeof stop.ts === 'string') stopRequestedAt = stop.ts;
  } catch { /* no readable matching request */ }
  const owner = local ? runOwnerStatus(hive, lease, beat) : 'unknown';
  return {
    runId: lease.runId ?? null, startedAt: lease.startedAt ?? null, owner, revision: ownerRevision(lease, owner),
    ...(typeof lease.host === 'string' && { host: lease.host.slice(0, 255) }),
    ...(['undo', 'pipeline'].includes(lease.mode) && { mode: lease.mode }),
    heartbeatAt: typeof beat?.at === 'string' ? beat.at : null, stopRequestedAt,
    recoveryError: beat?.cleanup === 'unresolved' ? `Cleanup of this run could not be verified: ${beat.reason}` : recoveryError,
  };
}

export function recoverOrphan(hive, runId, summary, dockerDependencies, { automatic = false, local = false, revision } = {}) {
  hive = path.resolve(hive);
  if (recovering.has(hive)) return Promise.reject(conflict('Recovery is already in progress. Try again in a moment.'));
  const task = recover(hive, runId, summary, dockerDependencies, automatic, local, revision);
  recovering.set(hive, task);
  return task.finally(() => recovering.delete(hive));
}

async function recover(hive, runId, summary, dockerDependencies, automatic, local, revision) {
  const lease = readRunLease(hive);
  if (!lease?.token || lease.runId !== runId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId)) throw conflict('No matching orphan exists');
  const owner = runOwnerStatus(hive, lease);
  if (revision !== undefined && ownerRevision(lease, localRun(lease) ? owner : 'unknown') !== revision)
    throw Object.assign(Error('Run ownership changed. Check again before releasing the chat.'), { status: 412 });
  if (owner === 'alive') throw conflict('The run is still running. Request a stop instead.');
  if (automatic && owner !== 'gone') throw conflict('Automatic recovery requires a gone owner');
  if (automatic && !localRun(lease)) throw conflict('Automatic recovery requires a local owner');
  if (automatic && local && !cliRecoveryStatus(hive, lease).automatic) throw conflict('Automatic CLI recovery requires a stale heartbeat from this host or a legacy lease');
  function verifyOwner(current = readRunLease(hive)) {
    const status = runOwnerStatus(hive, current);
    if (current?.token !== lease.token || current.runId !== runId || current.mode !== lease.mode ||
        current.host !== lease.host || current.instance !== lease.instance || status === 'alive' ||
        revision !== undefined && ownerRevision(current, localRun(current) ? status : 'unknown') !== revision ||
        automatic && (status !== 'gone' || !localRun(current) || local && !cliRecoveryStatus(hive, current).automatic)) {
      throw conflict('Run ownership changed during recovery');
    }
  }
  const release = tryPidGate(path.join(fs.realpathSync.native(hive), 'control'), 'recovery');
  if (!release) throw conflict('Recovery is already in progress. Try again in a moment.');
  try {
    verifyOwner();
    if (lease.mode === 'undo' || lease.mode === 'pipeline') {
      releaseRunLease(hive, lease.token, verifyOwner);
      return [];
    }
    const recorder = new EventRecorder({ hiveDir: hive, runId }).resume();
    const state = recorder.state;
    const docker = state.execution?.sandbox?.mode === 'docker' || Object.values(state.instances ?? {}).some((i) => i.sandbox === 'docker');
    const workspaces = Object.values(state.instances ?? {}).filter((i) => i.sandbox === 'docker').map((i) => i.worktree).filter((p) => typeof p === 'string');
    const warnings = [];
    if (docker) {
      try { warnings.push(...await cleanupRunContainers(runId, workspaces, dockerDependencies)); }
      catch (err) { warnings.push(err.message); }
    }
    if (automatic && warnings.length) throw Object.assign(Error(warnings.join('\n')), { retryableCleanup: true });
    releaseRunLease(hive, lease.token, current => {
      verifyOwner(current);
      rejectResponse(hive, () => {});
      if (!recorder.seq) recorder.emit('run_started', {
        request: lease.request ?? '', workspace: lease.workspace ?? null, maxFailedCycles: DEFAULT_MAX_FAILED_CYCLES,
        maxStalledCycles: DEFAULT_MAX_STALLED_CYCLES, milestoneTokenBudget: DEFAULT_MILESTONE_TOKEN_BUDGET, roles: [],
        ...(lease.mode === 'demo' && { execution: { simulated: true } }),
      });
      if (!['finished', 'aborted', 'failed'].includes(recorder.state.status)) {
        const outcome = [summary, ...warnings].join('\n');
        if (state.execution?.conversation === true && !state.reply) {
          for (const role of state.roles ?? []) recorder.emit('agent_status', { agent: role.id, status: 'idle', activity: 'Idle' });
          const text = `Run finished with status "aborted": ${outcome}\nRequest: ${state.request ?? ''}`;
          recorder.emit('run_reply', { from: 'system', kind: 'summary', text: text.slice(0, 16000), ...(text.length > 16000 ? { truncated: true } : {}) });
        }
        recorder.emit('run_finished', { status: 'aborted', summary: outcome });
      }
      recorder.persist();
      withFsRetry(() => fs.rmSync(path.join(hive, 'control', 'stop.json'), { force: true }));
      withFsRetry(() => fs.rmSync(path.join(hive, 'human', 'request.json'), { force: true }));
    });
    return warnings;
  } finally { release(); }
}
