import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { withFsRetry } from './util.js';
import { readRunLease, matchingStop, withRunLease } from './run-lease.js';

export function validDecision(value, options) {
  return value && options.includes(value.decision) &&
    (value.feedback === undefined || (typeof value.feedback === 'string' && value.feedback.length <= 16000)) &&
    (value.decision !== 'feedback' || Boolean(value.feedback?.trim()));
}

const validStamp = (ts) => typeof ts === 'string' && /^\d{4}-\d\d-\d\dT/.test(ts) && Number.isFinite(Date.parse(ts));

const receiptPath = (hive, runId, seq) => path.join(hive, 'human', 'archive', `response-${runId}-${seq}.json`);

// Check in delivery order. The runner moves the pending file atomically
// before it appends hitl_response. A rejected or lost file can be retried.
export function responseSubmitted(hive, runId, seq) {
  const present = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  return present(path.join(hive, 'human', 'response.json')) || present(receiptPath(hive, runId, seq));
}

export function rejectResponse(hiveDir, log) {
  const file = path.join(hiveDir, 'human', 'response.json');
  if (!fs.existsSync(file)) return;
  const archive = path.join(hiveDir, 'human', 'archive');
  fs.mkdirSync(archive, { recursive: true });
  withFsRetry(() => fs.renameSync(file, path.join(archive, `rejected-${Date.now()}-${randomUUID()}.json`)));
  log('warn', 'Rejected stale, invalid or mismatched human response');
}

export async function waitForResponse(hiveDir, request, { signal, log }) {
  const file = path.join(hiveDir, 'human', 'response.json');
  while (!signal.aborted) {
    try {
      if (fs.existsSync(file)) {
        let value;
        try {
          value = JSON.parse(withFsRetry(() => fs.readFileSync(file, 'utf8')));
        } catch (err) {
          if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code) ||
              (err instanceof SyntaxError && Date.now() - fs.statSync(file).mtimeMs < 1000)) {
            await sleep(250, undefined, { signal });
            continue;
          }
          if (!(err instanceof SyntaxError)) throw err;
        }
        if (value?.v === 1 && value.runId === request.runId && value.requestSeq === request.seq &&
            validStamp(value.ts) && validDecision(value, request.options)) {
          const archive = path.join(hiveDir, 'human', 'archive');
          fs.mkdirSync(archive, { recursive: true });
          withFsRetry(() => fs.renameSync(file, receiptPath(hiveDir, request.runId, request.seq)));
          return value;
        }
        rejectResponse(hiveDir, log);
      }
      await sleep(250, undefined, { signal });
    } catch (err) {
      if (signal.aborted) break;
      throw err;
    }
  }
  return { decision: 'abort', interrupted: true };
}

export function pollStop(hiveDir, runId, abort, log) {
  const file = path.join(hiveDir, 'control', 'stop.json');
  // A transient read at attachment must not silently disable the listener
  // forever. Never adopt a different owner later while polling a stop.
  let owner = readRunLease(hiveDir);
  if (owner?.recoveryRequired) owner = readRunLease(hiveDir);
  if (owner?.recoveryRequired) throw Error('Cannot attach the stop listener without verified ownership');
  return setInterval(() => {
    try {
      if (!fs.existsSync(file)) return;
      const received = withRunLease(hiveDir, current => {
        if (current?.recoveryRequired || current?.token !== owner?.token ||
            current && current.runId !== runId) return;
        let value;
        try { value = JSON.parse(withFsRetry(() => fs.readFileSync(file, 'utf8'))); }
        catch (err) {
          if (err.code === 'ENOENT') return;
          if (!(err instanceof SyntaxError)) throw err;
        }
        withFsRetry(() => fs.rmSync(file, { force: true }));
        return value?.v === 1 && validStamp(value.ts) && matchingStop(value, owner ?? { runId });
      });
      if (received) abort('Interrupted by stop request');
      else if (received === false) log('warn', 'Discarded invalid or mismatched stop request');
    } catch (err) {
      log('warn', `Cannot read stop request: ${err.message}`);
    }
  }, 250);
}
