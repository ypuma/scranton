import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { terminal as completed, workflowPrefixes, guardedStep, retryOptions, offsetValue, timeoutMS, redact, errorData, revive, removeStepMarker, removeWorkflowMarkers, markerSweep, retentionOptions } from './shared.js';

let activeRuntime;
const status = row => row ? {
  workflowId: row.workflowID, name: row.workflowName, status: row.status,
  executorId: row.executorId, appVersion: row.applicationVersion,
} : null;
const safe = async fn => {
  try { return await fn(); }
  catch (error) { throw Object.assign(new Error(redact(error?.message || error)), { name: error?.name || 'Error' }); }
};
// A client without a notification channel must see "ready" while a short
// receive is still waiting. Zero-time probes keep their single lookup.
function waitOptions(options, maxMs) {
  const ms = timeoutMS(options);
  return ms === 0 ? options : { pollingIntervalMs: Math.min(maxMs, Math.max(25, Math.ceil(ms / 8))), ...options };
}

function logger(config) {
  return Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [level, message => {
    config.logger?.[level]?.(redact(message));
  }]));
}

async function launchDBOS(DBOS, config) {
  const requireSDK = createRequire(import.meta.resolve('@dbos-inc/dbos-sdk'));
  const { Client } = requireSDK('pg');
  const target = new URL(config.systemDatabaseUrl);
  const admin = new URL(target);
  admin.pathname = '/postgres';
  const timeout = Number.parseInt(target.searchParams.get('connect_timeout'), 10);
  const connectionTimeoutMillis = timeout ? timeout * 1000 : 10000;
  let database = target.pathname.slice(1);
  try { database = decodeURI(database); } catch {}
  for (const connectionString of [admin.href, target.href]) {
    const client = new Client({ connectionString, connectionTimeoutMillis });
    let connectionError;
    client.on('error', error => { connectionError = error; });
    try {
      // Like SDK database provisioning, connection failures must not prevent launch.
      try { await client.connect(); } catch { continue; }
      const deadline = Date.now() + 120000;
      // Poll so waiting sessions do not pin snapshots needed by CREATE INDEX CONCURRENTLY.
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Timed out waiting for DBOS launch lock');
        let result;
        try {
          result = await client.query({
            text: 'SELECT pg_try_advisory_lock(1396920910, hashtext($1)) AS acquired',
            values: [database], query_timeout: remaining,
          });
        } catch (error) {
          if (error.code === '42501') break;
          throw error;
        }
        if (connectionError) throw connectionError;
        if (result.rows[0].acquired) {
          await DBOS.launch();
          if (connectionError) throw connectionError;
          return;
        }
        await delay(Math.max(0, Math.min(deadline - Date.now(), 100 + Math.floor(Math.random() * 150))));
      }
    } finally {
      // Closing the dedicated session releases the lock even after failed launch.
      await client.end().catch(() => {});
    }
  }
  await DBOS.launch();
}

// A newly started SDK handle already knows when its local body has finished.
// Use that as a wake-up only. The stored result remains authoritative. Keep
// checking once a second for an external cancellation of a blocked body.
async function waitForCommit(dbos, invocation) {
  const controller = new AbortController();
  const watchdog = async () => {
    for (;;) {
      await delay(1000, undefined, { signal: controller.signal });
      const [row] = await dbos.listWorkflows({ workflowIDs: [invocation.workflowID], loadInput: false, loadOutput: false });
      if (!row || completed(row.status)) return;
    }
  };
  try { await Promise.race([invocation.getResult().catch(() => {}), watchdog()]); }
  finally { controller.abort(); }
}

export class DBOSClientAdapter {
  // The SDK exposes delivery but no read side for idempotent sends.
  requiresDeliveryReceipt = true;
  constructor(target, config) { this.target = target; this.config = config; }
  async launch() {}
  shutdown() {
    this.closed = true;
    return this.closing ??= safe(() => this.target.destroy());
  }
  retrieveWorkflow(workflowId, invocation) {
    const handle = this.target.retrieveWorkflow(workflowId);
    return {
      workflowId,
      getResult: () => safe(async () => {
        try {
          if (invocation) await waitForCommit(this.target, invocation);
          return await handle.getResult();
        } finally {
          invocation = undefined;
          const sweep = markerSweep(this.config.markerDir);
          if (sweep && completed((await handle.getStatus())?.status)) sweep(workflowId);
        }
      }),
      getStatus: () => safe(async () => {
        const row = await handle.getStatus();
        if (completed(row?.status)) removeWorkflowMarkers(this.config.markerDir, workflowId);
        return status(row);
      }),
    };
  }
  send(...args) { return safe(() => this.target.send(...args)); }
  getEvent(id, key, options) {
    const settings = waitOptions(options, 250);
    return safe(() => this.target.getEvent(id, key, settings));
  }
  cancelWorkflow(id) { return safe(() => this.target.cancelWorkflow(id)); }
  async listWorkflows({ appVersion, executorId, status: filter, workflowId, prefixes } = {}) {
    const ranges = workflowPrefixes(prefixes);
    return safe(async () => {
      const rows = await this.target.listWorkflows({
        loadInput: false, loadOutput: false, applicationVersion: appVersion, executorId, status: filter,
        applicationName: this.config.name || 'scranton',
        ...(workflowId !== undefined && { workflowIDs: [workflowId] }),
        // This SDK applies LIKE and appends its own trailing wildcard.
        ...(ranges && { workflow_id_prefix: ranges.map(p => p.replace(/[\\_%]/g, '\\$&')) }),
      });
      return rows.filter(row => (!ranges || ranges.some(p => row.workflowID.startsWith(p))) &&
        (workflowId === undefined || row.workflowID === workflowId)).map(status);
    });
  }
  async prune(options) {
    const { cutoff, keepLastWorkflows } = retentionOptions(options);
    return safe(async () => {
      const rows = (await this.target.listWorkflows({ loadInput: false, loadOutput: false, applicationName: this.config.name || 'scranton' }))
        .filter(row => completed(row.status))
        .sort((a, b) => (b.completedAt ?? b.updatedAt ?? b.createdAt) - (a.completedAt ?? a.updatedAt ?? a.createdAt) || b.workflowID.localeCompare(a.workflowID));
      let deletedWorkflows = 0;
      for (const row of rows.slice(keepLastWorkflows)) {
        if ((row.completedAt ?? row.updatedAt ?? row.createdAt) > cutoff) continue;
        const current = await this.target.retrieveWorkflow(row.workflowID).getStatus();
        if (!current || current.status !== row.status) continue;
        await this.target.deleteWorkflow(row.workflowID, false);
        removeWorkflowMarkers(this.config.markerDir, row.workflowID);
        deletedWorkflows++;
      }
      return { deletedWorkflows };
    });
  }
  async seekStream(id, key, fromOffset) {
    // All reads use public, zero-wait SDK operations. The DBOS offset
    // column is a signed integer, even if an HTTP cursor spans many runs.
    const limit = Math.min(offsetValue({ fromOffset }), 0x7fffffff);
    if (!limit) return 0;
    const { Error: errors } = await import('@dbos-inc/dbos-sdk');
    const present = async offset => {
      try { await this.target.readStreamOffset(id, key, offset, { timeoutSeconds: 0 }); return true; }
      catch (error) {
        if (errors.isStreamTimeoutError(error)) return false;
        throw new Error(redact(error?.message || error));
      }
    };
    if (await present(limit - 1)) return limit;
    // The stream ends before the cursor. Find its first missing value.
    let low = 0, high = limit - 1;
    while (low < high) {
      const probe = low + Math.floor((high - low) / 2);
      if (await present(probe)) low = probe + 1;
      else high = probe;
    }
    return low;
  }
  async *readStream(id, key, options) {
    let offset = offsetValue(options);
    const onIdle = options?.onIdle;
    let drain = false;
    for (;;) {
      try {
        const settings = { offset, ...(onIdle && { timeoutSeconds: drain ? 0 : 0.25 }) };
        for await (const value of this.target.readStream(id, key, settings)) yield { offset: offset++, value };
        return;
      } catch (error) {
        if (!onIdle || !(await import('@dbos-inc/dbos-sdk')).Error.isStreamTimeoutError(error)) {
          throw new Error(redact(error?.message || error));
        }
        if (drain) return;
        drain = !await onIdle();
      }
    }
  }
}

export async function createDBOS(config, clientOnly) {
  const { DBOS, DBOSClient } = await import('@dbos-inc/dbos-sdk');
  if (clientOnly) return new DBOSClientAdapter(await safe(() => DBOSClient.create({
    systemDatabaseUrl: config.systemDatabaseUrl,
    applicationName: config.name || 'scranton', logger: logger(config),
  })), config);
  if (activeRuntime) throw new Error('Only one DBOS runtime is supported per process; use a client for readers');
  await safe(() => DBOS.setConfig({
    name: config.name || 'scranton', systemDatabaseUrl: config.systemDatabaseUrl,
    executorID: config.executorId || 'local', applicationVersion: config.appVersion ?? '',
    logger: logger(config),
  }));
  const runtime = new DBOSClientAdapter(DBOS, config);
  activeRuntime = runtime;
  const workflows = new Map(), guards = new Map(), parked = new Map(), active = new Set();
  let launched = false;
  runtime.registerRecoveryGuard = (name, accepts) => {
    if (launched || !workflows.has(name) || guards.has(name) || typeof accepts !== 'function') throw new Error(`Cannot register recovery guard: ${name}`);
    guards.set(name, accepts);
  };
  // The SDK re-enqueues pending rows at launch. Never run a durable operation
  // until the executor has a compatible binding. Waiting here consumes no step.
  runtime.resumeWorkflow = (name, workflowId) => safe(async () => {
    if (!launched) throw new Error('Runtime is not launched');
    const row = await DBOS.retrieveWorkflow(workflowId).getStatus();
    if (!row || row.workflowName !== name || !workflows.has(name)) throw new Error(`Unknown workflow: ${workflowId}`);
    if (!['PENDING', 'ENQUEUED'].includes(row.status)) return true;
    if (row.executorId !== config.executorId || row.applicationVersion !== config.appVersion) throw new Error('Pending workflow belongs to a different executor or application version');
    if (active.has(workflowId)) return true;
    const guard = guards.get(name);
    if (guard && (!Array.isArray(row.input) || guard(workflowId, ...row.input) !== true)) return false;
    parked.get(workflowId)?.(true);
    return true;
  });
  const cancel = runtime.cancelWorkflow.bind(runtime);
  runtime.cancelWorkflow = async id => {
    await cancel(id);
    parked.get(id)?.(false);
  };
  runtime.registerWorkflow = (name, fn) => {
    if (launched || workflows.has(name)) throw new Error(`Cannot register workflow: ${name}`);
    workflows.set(name, DBOS.registerWorkflow(async (...args) => {
      const context = {
        workflowId: DBOS.workflowID,
        runStep: async (body, options = {}) => {
          const name = options.name || body.name;
          if (!name) throw new Error('Step name is required');
          const retries = retryOptions(options.retries);
          const reservation = options.atMostOnce ? DBOS.reserveStep() : null;
          const markerPosition = reservation?.stepID;
          const run = reservation ? (fn, settings) => reservation.run(fn, settings) : (fn, settings) => DBOS.runStep(fn, settings);
          const workflowId = DBOS.workflowID;
          const result = await run(async () => {
            if (!options.atMostOnce) return body(DBOS.stepStatus?.currentAttempt ?? 1);
            // Return guarded errors as data so checkpoint failures never discard their markers.
            try { return { scrantonGuardedOutcome: true, value: await guardedStep(config.markerDir, workflowId, markerPosition, name, () => body(1)) }; }
            catch (error) { return { scrantonGuardedOutcome: true, error: errorData(error) }; }
          }, {
            name, retriesAllowed: !options.atMostOnce && retries.maxAttempts > 1,
            ...retries,
          });
          if (options.atMostOnce && markerPosition !== undefined) removeStepMarker(config.markerDir, workflowId, markerPosition);
          if (options.atMostOnce && result?.scrantonGuardedOutcome === true) {
            if (result.error) throw revive(result.error);
            return result.value;
          }
          return result;
        },
        now: () => DBOS.now(),
        randomUUID: () => DBOS.randomUUID(),
        // The SDK's sleep checks cancellation only when the timer expires.
        // A timed receive persists its deadline and observes cancellation
        // while it waits. A message on this private topic cannot end it early.
        sleepUntil: async deadline => {
          if (!Number.isSafeInteger(deadline)) throw new Error('Invalid wake time');
          for (;;) {
            const remaining = deadline - await DBOS.now();
            if (remaining <= 0) return;
            await DBOS.recv('scranton.internal.deadline', { timeoutSeconds: remaining / 1000, pollingIntervalMs: 500 });
          }
        },
        sleep: seconds => {
          if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Invalid sleep seconds');
          return DBOS.sleepSeconds(seconds);
        },
        setEvent: (key, value) => DBOS.setEvent(key, value),
        recv: (topic, options) => DBOS.recv(topic, waitOptions(options, 1000)),
        writeStream: (key, value) => DBOS.writeStream(key, value),
        closeStream: key => DBOS.closeStream(key),
      };
      const id = context.workflowId;
      const guard = guards.get(name);
      if (guard && guard(id, ...args) !== true) {
        const ready = await new Promise(resolve => parked.set(id, resolve));
        parked.delete(id);
        if (!ready) return;
      }
      active.add(id);
      try { return await fn(context, ...args); }
      finally { active.delete(id); }
    }, { name }));
  };
  runtime.launch = async () => {
    try {
      await safe(() => launchDBOS(DBOS, config)); launched = true;
      const sweep = markerSweep(config.markerDir);
      if (sweep) for (const row of await runtime.listWorkflows()) {
        if (completed(row.status)) sweep(row.workflowId);
      }
    }
    catch (error) { await runtime.shutdown(); throw error; }
  };
  runtime.startWorkflow = async (name, { workflowId } = {}, ...args) => safe(async () => {
    if (!launched) throw new Error('Runtime is not launched');
    if (!workflows.has(name)) throw new Error(`Unregistered workflow: ${name}`);
    const handle = await DBOS.startWorkflow(workflows.get(name), { workflowID: workflowId })(...args);
    return runtime.retrieveWorkflow(handle.workflowID, handle);
  });
  runtime.shutdown = async () => {
    try { await safe(() => DBOS.shutdown({ deregister: true, workflowCompletionTimeoutMS: 1000 })); }
    finally { parked.clear(); active.clear(); activeRuntime = undefined; launched = false; }
  };
  return runtime;
}
