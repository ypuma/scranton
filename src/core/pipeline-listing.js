import fs from 'node:fs';
import path from 'node:path';
import { sameFileIdentity } from './context/file-identity.js';
import { validateId } from './registry-paths.js';
import { metadata, readPipelineRecord, readPipelineSnapshot, forbidden, unreadable } from './pipeline-metadata.js';

export const terminal = new Set(['succeeded', 'failed', 'rejected', 'cancelled']);
const known = new Set(['running', 'awaiting_approval', 'suspended', ...terminal]);

const signature = stat => [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('/');

function readStatus(dir, id, cache, removal) {
  const file = path.join(dir, 'status.json');
  // During a synchronous registry commit the canonical runs parent and
  // this run directory have just been checked in the same turn.
  let stat = metadata(file, false, removal?.locked, Boolean(removal));
  if (!stat) return null;
  const seen = removal?.files.get(file);
  if (seen && seen.stat.mode === stat.mode && sameFileIdentity(seen.stat, stat)) return seen.run;
  const prior = cache?.previous.get(file);
  if (prior && prior.signature === signature(stat)) {
    cache.retain(file, prior);
    return prior.run;
  }
  let checked;
  try { checked = readPipelineSnapshot(file, stat); }
  catch (error) { if (error.status === 403) throw error; throw unreadable(id); }
  if (!checked) return null;
  const { row } = checked;
  stat = checked.stat;
  // The enumerated directory is authoritative, including for removal.
  // Never construct a path from an embedded ID in a status payload.
  if (!known.has(row.status)) throw unreadable(id);
  // A single deletion can see the same terminal status twice. New files
  // and files within a coarse timestamp tick always get a fresh read.
  if (removal && !removal.locked && stat.ctimeNs < removal.cutoff && terminal.has(row.status)) {
    removal.files.set(file, { stat, run: { run_id: id, status: row.status } });
  }
  if (cache && terminal.has(row.status)) {
    const run = { run_id: id, status: row.status, created_at: row.created_at, updated_at: row.updated_at };
    cache.retain(file, { signature: signature(stat), run });
    return run;
  }
  return { ...row, run_id: id };
}

function failure(requests, id) {
  const file = path.join(requests, id + '.error.json');
  const saved = readPipelineSnapshot(file);
  if (!saved) return null;
  const launch = readPipelineRecord(path.join(requests, id + '.json.launch.json'));
  const time = launch?.createdAt || saved.stat.mtime.toISOString();
  return { run_id: id, status: 'failed', phase: 'done', task: launch?.task ?? '', created_at: time, updated_at: time };
}

// The engine publishes run.json only after binding the first input in
// checkpoints.sqlite. Reserve this slot until the engine can inspect it.
// A listing must never expose an unfiltered task from private run metadata.
export function startupRow(dir, id) {
  const saved = metadata(path.join(dir, 'run.json'), false);
  if (!saved || !metadata(path.join(dir, 'config.json'), false) ||
      !metadata(path.join(dir, 'checkpoints.sqlite'), false)) return null;
  const time = saved.mtime.toISOString();
  return { run_id: id, status: 'running', phase: 'prepare', task: '', created_at: time, updated_at: time };
}

export function ownerStamp(dir) {
  // Opening the checkpoint database can change its own timestamps.
  return ['status.json', 'config.json', 'run.json'].map(name => {
    const stat = metadata(path.join(dir, name), false);
    return stat ? [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('/') : '';
  }).join(':');
}

function pipelineDirectory(data, chat) {
  return path.join(data, 'projects', validateId(chat.projectId), 'chats', validateId(chat.id), 'pipeline');
}

export function completeRow(dataDir, chat, row) {
  if (!/^[a-z0-9]{8,32}$/.test(row.run_id)) throw forbidden();
  const base = pipelineDirectory(fs.realpathSync.native(dataDir), chat);
  const current = readPipelineRecord(path.join(base, 'runs', row.run_id, 'status.json'));
  return current?.status === row.status ? { ...current, run_id: row.run_id } : row;
}

// Only a run without a published status or bound input can be a launch failure.
export function *pipelineRows(dataDir, chat, cache, removal) {
  if (!removal?.realData && !fs.existsSync(dataDir)) return;
  const base = pipelineDirectory(removal?.realData ?? fs.realpathSync.native(dataDir), chat);
  if (!metadata(base, true)) return;
  const runs = path.join(base, 'runs'), requests = path.join(base, 'requests');
  const ids = new Set(), errors = new Set();
  if (metadata(runs, true, removal?.locked)) for (const id of fs.readdirSync(runs)) if (/^[a-z0-9]{8,32}$/.test(id)) ids.add(id);
  if (metadata(requests, true, removal?.locked)) for (const file of fs.readdirSync(requests)) if (/^[a-z0-9]{8,32}\.error\.json$/.test(file)) {
    const id = file.split('.')[0];
    ids.add(id);
    errors.add(id);
  }
  for (const id of ids) {
    const dir = path.join(runs, id);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw forbidden();
    const status = stat && (readStatus(dir, id, cache, removal) || startupRow(dir, id));
    yield status || (errors.has(id) ? failure(requests, id) : null);
  }
}

export function pipelinePending(dataDir, chat, briefs) {
  for (const run of pipelineRows(dataDir, chat, briefs)) if (run && !terminal.has(run.status)) return true;
  return false;
}

const byCreation = (a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''));
export const orderRuns = rows => rows.sort(byCreation);

// Admission needs a fresh read of every status, including malformed records
// after a possible conflict. Preserve list order without retaining the archive.
export function activePipeline(dataDir, chat) {
  let active;
  for (const row of pipelineRows(dataDir, chat)) {
    if (!row || terminal.has(row.status)) continue;
    if (!active || byCreation(row, active) < 0) active = row;
  }
  return active;
}
