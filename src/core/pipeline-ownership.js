import fs from 'node:fs';
import path from 'node:path';
import { acquireRunLease, localRun, readRunLease, releaseRunLease, runOwnerStatus, startRunHeartbeat } from './run-lease.js';
import { commitRegistry } from './registry-lock.js';
import { recoverOrphan } from './run-recovery.js';
import { activePipeline, startupRow, terminal } from './pipeline-listing.js';

const conflict = message => Object.assign(Error(message), { status: 409 });

function take(hive, runId) {
  let lease;
  try { lease = acquireRunLease(hive, { mode: 'pipeline', runId, startedAt: new Date().toISOString() }, { heartbeat: true }); }
  catch (error) {
    if (error.code === 'EEXIST') throw conflict('Chat is running or requires recovery');
    throw error;
  }
  try {
    const stop = startRunHeartbeat(hive, lease.token);
    return () => {
      stop();
      // A late transient read failure must not silently strand a chat.
      try { releaseRunLease(hive, lease.token); }
      catch { releaseRunLease(hive, lease.token); }
    };
  } catch (error) { releaseRunLease(hive, lease.token); throw error; }
}

function mark(file) {
  try { fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = fs.lstatSync(file);
    if (!saved.isFile() || saved.nlink !== 1) throw conflict('Invalid cancellation request');
  }
}

// The registry serializes admission and signal handoff. Python retains exclusive
// control of the checkpoint, status and cleanup under its own per-run lock.
export function pipelineOwnership({ registry, dataDir, children, checkCapacity, safe, read, write, closing }) {
  const locked = (fn, stopping = false) => commitRegistry(() => registry ? registry.locked(fn) : fn(), stopping ? undefined : closing);
  const statusOf = run => read(safe(run, 'status.json', false)) ?? startupRow(run, path.basename(run));
  const marker = run => safe(run, 'cancel.requested', false);
  const errorFile = run => safe(run, 'cancel.error.json', false);
  const pending = run => fs.existsSync(marker(run)) && !fs.existsSync(errorFile(run));
  function savedChat(chat) {
    const saved = registry.getChat(chat.projectId, chat.id);
    if (saved.hiveDir !== chat.hiveDir) throw conflict('Chat location changed');
    return saved;
  }
  function live(chat, run, lease) {
    if (!registry) return children.has(run);
    if (lease === undefined) lease = readRunLease(chat.hiveDir);
    return lease?.mode === 'pipeline' && lease.runId === path.basename(run) && localRun(lease) &&
      (children.has(run) || runOwnerStatus(chat.hiveDir, lease) === 'alive');
  }
  function reserve(chat, run, check) {
    return locked(() => {
      if (check && fs.existsSync(marker(run))) throw conflict('Cancellation requested. Retry cancellation to finish this run.');
      if (!registry) return check?.(statusOf(run));
      const runId = path.basename(run);
      const active = activePipeline(dataDir, savedChat(chat));
      if (check ? active?.run_id !== runId : active) throw conflict('Chat has a non-terminal Pipeline run or the run has finished');
      // Model checks can yield long enough for a different decision to land.
      check?.(active);
      if (readRunLease(chat.hiveDir)) throw conflict('Chat is running or requires recovery');
      checkCapacity();
      return take(chat.hiveDir, runId);
    });
  }
  function cancel(chat, run, explicit) {
    if (registry) {
      const current = readRunLease(chat.hiveDir);
      if (current?.mode === 'pipeline' && current.runId === path.basename(run) && localRun(current) &&
          runOwnerStatus(chat.hiveDir, current) === 'gone') {
        return recoverOrphan(chat.hiveDir, current.runId, 'Interrupted Pipeline owner', undefined, { automatic: true })
          .then(() => signal(chat, run, explicit));
      }
    }
    return signal(chat, run, explicit);
  }

  function signal(chat, run, explicit) {
    return locked(() => {
      if (registry) savedChat(chat);
      const status = statusOf(run);
      if (!status) throw conflict('No published Pipeline run to cancel');
      if (terminal.has(status.status)) {
        if (explicit && status.status !== 'cancelled') throw conflict('Pipeline run cannot perform this action');
        return;
      }
      if (!explicit && !pending(run)) return;
      const lease = registry && readRunLease(chat.hiveDir);
      const running = live(chat, run, lease);
      if (lease && !running) throw conflict('Chat is running or requires recovery');
      if (explicit) {
        mark(marker(run));
        fs.rmSync(errorFile(run), { force: true });
      }
      if (!running) return registry ? take(chat.hiveDir, path.basename(run)) : () => {};
    });
  }

  async function finish(run, release, detach, completeCancel, requested = false) {
    // A request either precedes this last check, or sees the released chat
    // and takes its own lease. Never wait for Python inside the registry lock.
    let released = false;
    function retire() {
      release?.();
      released = true;
      detach();
    }
    try {
      if (!requested) {
        requested = await locked(() => {
          if (!closing() && fs.existsSync(run) && pending(run)) {
            const status = statusOf(run);
            if (status && !terminal.has(status.status)) return true;
          }
          retire();
          return false;
        }, true);
      }
      if (!requested) return;
      const failure = await completeCancel(run);
      await locked(() => {
        // Publish the failure and give up ownership together. A user retry
        // cannot clear the error while this attempt is still in flight.
        if (failure) write(errorFile(run), failure);
        retire();
      }, true);
    } finally { if (!released) retire(); }
  }
  return { reserve, live, cancel, finish, pending };
}
