import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { tryFileGate } from './sqlite-gate.js';
import { writeFileAtomicSync, withFsRetry } from './util.js';

export const RUN_STALE_MS = 30000;

const leaseFile = (hiveDir) => path.join(hiveDir, 'control', 'owner.json');

export function readRunLease(hiveDir) {
  try {
    const file = leaseFile(hiveDir);
    // Missing ownership is the hot path for idle chats. Other failures
    // must keep the slot reserved, including unreadable or linked records.
    const stat = withFsRetry(() => fs.lstatSync(file, { throwIfNoEntry: false }));
    if (!stat) return null;
    if (!stat.isFile()) throw Error('Invalid ownership record');
    const lease = JSON.parse(withFsRetry(() => fs.readFileSync(file, 'utf8')));
    if (!lease || lease.v !== 1 || typeof lease.runId !== 'string' || !lease.runId || typeof lease.token !== 'string' || !lease.token) throw Error('Invalid ownership record');
    return lease;
  }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    return { recoveryRequired: true, error: 'Run ownership cannot be verified' };
  }
}

function gate(hive, name, create = true) {
  const control = path.join(hive, 'control');
  if (create) fs.mkdirSync(control, { recursive: true });
  const dir = fs.realpathSync.native(control);
  return tryFileGate(path.join(dir, name + '.sqlite'), () => {
    if (!fs.lstatSync(control).isDirectory() || fs.realpathSync.native(control) !== dir) throw Error('Run ownership location changed');
  }, { create });
}

// Publication, stop and retirement are short operations. A separate lock
// spans the work itself. The OS keeps that one even while a Mac is asleep.
function ownershipChange(hive, change) {
  const release = withFsRetry(() => {
    const unlock = gate(hive, '.ownership');
    if (!unlock) throw Object.assign(Error('Run ownership is changing'), { code: 'EBUSY' });
    return unlock;
  });
  try { return change(); }
  finally { release(); }
}

function running(hive) {
  if (!fs.lstatSync(path.join(hive, 'control', '.running.sqlite'), { throwIfNoEntry: false })) return false;
  const release = gate(hive, '.running', false);
  if (!release) return true;
  release();
  return false;
}

// The callback is synchronous. Never hold the gate during network or child work.
export function withRunLease(hive, change) {
  return ownershipChange(hive, () => change(readRunLease(hive)));
}

function createRecord(file, raw) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, raw); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    withFsRetry(() => fs.rmSync(file, { force: true }));
    throw error;
  }
}

function writeHeartbeat(hive, lease, extra) {
  const beat = { v: 1, runId: lease.runId, instance: lease.instance, pid: process.pid, at: new Date().toISOString(), ...extra };
  writeFileAtomicSync(path.join(hive, 'control', 'heartbeat.json'), JSON.stringify(beat) + '\n');
}

export function acquireRunLease(hiveDir, info, { heartbeat = false } = {}) {
  const file = leaseFile(hiveDir);
  const lease = { v: 1, ...info, host: os.hostname(), token: randomUUID(), instance: randomUUID() };
  const raw = JSON.stringify(lease);
  return ownershipChange(hiveDir, () => {
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || running(hiveDir)) throw Object.assign(Error('Run ownership already exists'), { code: 'EEXIST' });
    const staging = file + '.' + lease.instance + '.tmp';
    createRecord(staging, raw);
    try {
      // A supervising process can die before starting its timer. Seed
      // its matching heartbeat first so recovery can always identify it.
      if (heartbeat) writeHeartbeat(hiveDir, lease);
      // link publishes all bytes at once and cannot overwrite a legacy writer.
      try { fs.linkSync(staging, file); }
      catch (error) {
        if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
        createRecord(file, raw);
      }
    } finally {
      try { withFsRetry(() => fs.rmSync(staging, { force: true })); }
      catch { /* A committed owner must still get its token. */ }
    }
    return lease;
  });
}

// The public instance ID is independent of the private lease token. A
// repeated run ID (for example after resuming) is a new human decision.
export function ownerRevision(lease, state) {
  if (!lease?.runId) return null;
  return createHash('sha256').update(JSON.stringify([
    lease.runId, lease.mode, lease.startedAt, lease.host, lease.instance, state,
  ])).digest('hex');
}

export function readRunHeartbeat(hiveDir, lease) {
  try {
    const beat = JSON.parse(withFsRetry(() => fs.readFileSync(path.join(hiveDir, 'control', 'heartbeat.json'), 'utf8')));
    if (lease && (beat?.v !== 1 || !lease.runId || beat.runId !== lease.runId ||
        beat.instance && beat.instance !== lease.instance)) return null;
    return beat;
  } catch { return null; }
}

export function runOwnerStatus(hiveDir, lease = readRunLease(hiveDir), beat = readRunHeartbeat(hiveDir, lease)) {
  if (!lease?.runId || beat?.cleanup === 'unresolved') return 'unknown';
  const state = processStatus(beat);
  if (state === 'alive') return state;
  // A stale or missing heartbeat cannot displace a suspended worker. A
  // broken lock file cannot prove death either. Recovery checks it again.
  try { return running(hiveDir) ? 'alive' : state; }
  catch { return 'unknown'; }
}

function processStatus(beat) {
  if (!Number.isSafeInteger(beat?.pid) || beat.pid <= 0) return 'unknown';
  try { process.kill(beat.pid, 0); }
  catch (err) { if (err.code === 'ESRCH') return 'gone'; if (err.code !== 'EPERM') return 'unknown'; }
  const age = Date.now() - Date.parse(beat.at);
  return age >= 0 && age <= RUN_STALE_MS ? 'alive' : 'unknown';
}

export const localRun = lease => lease?.host === undefined || lease.host === os.hostname();

export function cliRecoveryStatus(hiveDir, lease = readRunLease(hiveDir)) {
  const beat = readRunHeartbeat(hiveDir, lease), owner = runOwnerStatus(hiveDir, lease, beat);
  const age = beat?.runId === lease?.runId ? Date.now() - Date.parse(beat?.at) : NaN;
  return { owner, host: lease?.host ?? null, seconds: Number.isFinite(age) ? Math.max(0, Math.floor(age / 1000)) : null,
    automatic: owner === 'gone' && localRun(lease) && age > RUN_STALE_MS };
}

export function startRunHeartbeat(hiveDir, token) {
  const verify = lease => {
    if (!token || lease?.token !== token) throw Error('Run ownership cannot be verified');
    return lease;
  };
  const unlock = withRunLease(hiveDir, current => {
    const lease = verify(current);
    const release = gate(hiveDir, '.running');
    if (!release) throw Object.assign(Error('This chat is already running'), { status: 409 });
    try { writeHeartbeat(hiveDir, lease); return release; }
    catch (error) { release(); throw error; }
  });
  const write = extra => writeHeartbeat(hiveDir, verify(readRunLease(hiveDir)), extra);
  const timer = setInterval(() => { try { write(); } catch { /* No heartbeat without a verified owner. */ } }, 5000);
  timer.unref();
  let stopped = false;
  return reason => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { if (reason) unresolvedCleanup(hiveDir, token, reason); }
    finally { unlock(); }
  };
}

export function unresolvedCleanup(hiveDir, token, reason) {
  function mark() {
    withRunLease(hiveDir, current => {
      if (current?.recoveryRequired) throw Error('Run ownership cannot be verified');
      if (!token || current?.token !== token) return;
      writeHeartbeat(hiveDir, current, { cleanup: 'unresolved', reason });
    });
  }
  try { mark(); return; }
  catch { /* Retry a transient read or write failure once. */ }
  try { mark(); }
  catch (cause) {
    // A stale clean beat would authorize automatic recovery after exit.
    // With no heartbeat the operator must explicitly verify cleanup.
    try {
      withRunLease(hiveDir, current => {
        if (token && current?.token === token) withFsRetry(() => fs.rmSync(path.join(hiveDir, 'control', 'heartbeat.json'), { force: true }));
      });
    } catch { /* Report the storage failure below. */ }
    throw Error('Could not save the cleanup warning. Verify cleanup before releasing this chat.', { cause });
  }
}

export function stopForLease(hiveDir, check) {
  return withRunLease(hiveDir, lease => {
    if (check(lease) === false) return;
    const stop = { v: 1, runId: lease.runId, instance: lease.instance, ts: new Date().toISOString() };
    writeFileAtomicSync(path.join(hiveDir, 'control', 'stop.json'), JSON.stringify(stop) + '\n');
  });
}

export function matchingStop(stop, lease) {
  if (!lease?.runId || stop?.runId !== lease.runId) return false;
  if (stop.instance) return stop.instance === lease.instance;
  return !(Date.parse(stop.ts) < Date.parse(lease.startedAt));
}

export function clearStopForLease(hiveDir, token) {
  const request = path.join(hiveDir, 'control', 'stop.json');
  if (fs.existsSync(request)) withRunLease(hiveDir, lease => {
    if (lease?.token === token) clearStop(request, lease);
  });
}

function clearStop(request, lease) {
  if (fs.lstatSync(request, { throwIfNoEntry: false })?.isFile() &&
      matchingStop(JSON.parse(withFsRetry(() => fs.readFileSync(request, 'utf8'))), lease)) {
    withFsRetry(() => fs.unlinkSync(request));
  }
}

export function releaseRunLease(hiveDir, token, beforeRelease) {
  if (!beforeRelease && !fs.existsSync(leaseFile(hiveDir))) {
    // ENOENT is harmless. An unreadable owner is still a reservation.
    if (!readRunLease(hiveDir)) return;
  }
  withRunLease(hiveDir, lease => {
    if (lease?.recoveryRequired) throw Error('Run ownership cannot be verified');
    if (!lease || lease.token !== token) {
      if (beforeRelease) throw Object.assign(Error('Run ownership changed during recovery'), { status: 409 });
      return;
    }
    if (beforeRelease && running(hiveDir)) throw Object.assign(Error('The run is still running. Request a stop instead.'), { status: 409 });
    beforeRelease?.(lease);
    try { clearStop(path.join(hiveDir, 'control', 'stop.json'), lease); }
    catch { /* A future instance ignores an unmatched request. */ }
    withFsRetry(() => fs.rmSync(leaseFile(hiveDir)));
    try {
      if (!fs.existsSync(leaseFile(hiveDir))) withFsRetry(() => fs.rmSync(path.join(hiveDir, 'control', 'heartbeat.json'), { force: true }));
    } catch { /* A leftover heartbeat belongs to the old instance only. */ }
  });
}

function startupMessage(env, type, send = process.send?.bind(process)) {
  if (env.SCRANTON_PARENT_GUARD !== '1' || !env.SCRANTON_RUN_LEASE || !send) return Promise.resolve();
  return new Promise((resolve, reject) => {
    try { send({ type, token: env.SCRANTON_RUN_LEASE }, (err) => err ? reject(err) : resolve()); }
    catch (err) { reject(err); }
  });
}

export function registerParentStartup({ env = process.env, send = process.send?.bind(process) } = {}) {
  let begun = false;
  return {
    async begin() {
      begun = true;
      await startupMessage(env, 'scranton-startup-begun', send);
    },
    async refuse() {
      if (!begun) await startupMessage(env, 'scranton-startup-refused', send);
    }
  };
}

/** CLI calls release only after the orchestrator has stopped every owned child. */
export function guardParent({ hiveDir, abort, stdin = process.stdin, env = process.env }) {
  if (env.SCRANTON_PARENT_GUARD !== '1') return () => {};
  if (!env.SCRANTON_RUN_LEASE || readRunLease(hiveDir)?.token !== env.SCRANTON_RUN_LEASE) {
    throw new Error('Run ownership cannot be verified');
  }
  startupMessage(env, 'scranton-guard-registered').catch(() => ended());
  let disconnected = false;
  const ended = () => {
    if (!disconnected) { disconnected = true; abort('App server disconnected'); }
  };
  let lastHeartbeat = Date.now();
  const heartbeat = () => { lastHeartbeat = Date.now(); };
  let lastCheck = lastHeartbeat;
  const timer = setInterval(() => {
    const now = Date.now();
    // A stalled child cannot service buffered pipe data; only count responsive watchdog time.
    if (now - lastCheck > 1500) lastHeartbeat += now - lastCheck;
    lastCheck = now;
    if (now - lastHeartbeat > 5000) ended();
  }, 500);
  timer.unref();
  stdin.on('data', heartbeat);
  stdin.once('end', ended);
  stdin.once('error', ended);
  stdin.once('close', ended);
  stdin.resume();
  if (stdin.readableEnded || stdin.destroyed) ended();
  return ({ clean = false } = {}) => {
    clearInterval(timer);
    stdin.off('data', heartbeat);
    stdin.off('end', ended);
    stdin.off('error', ended);
    stdin.off('close', ended);
    stdin.pause();
    if (clean) releaseRunLease(hiveDir, env.SCRANTON_RUN_LEASE);
  };
}
