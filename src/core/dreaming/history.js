import fs from 'node:fs';
import path from 'node:path';
import { readRegular } from './artifacts.js';
import { digest, fail } from './storage.js';

const MAX_ENTRIES = 10000;
const MAX_EVENTS = 10000;
export const validName = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
export const historyBudget = () => ({ bytes: 16 * 1024 * 1024 });
const invalid = () => fail(409, 'Dreaming history is unavailable or unsafe');

// Every relative component comes from a fixed locator or a validated name.
// Check intermediate links too, even if they lead back under the data root.
function safe(base, rel) {
  let target = base;
  for (const part of ['', ...rel.split('/')]) {
    if (part) {
      if (!/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..') invalid();
      target = path.join(target, part);
    }
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) invalid();
  }
  const real = fs.realpathSync.native(target);
  if (process.platform === 'win32' ? real.toLowerCase() !== target.toLowerCase() : real !== target) invalid();
  return target;
}

export function entries(base, rel, inventory) {
  try {
    const dir = fs.opendirSync(safe(base, rel)), names = [];
    try {
      let row;
      while ((row = dir.readSync())) {
        if (names.length >= MAX_ENTRIES || (inventory && --inventory.left < 0)) invalid();
        names.push(row.name);
      }
    } finally { dir.closeSync(); }
    return names.filter(validName).sort();
  } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

function read(base, rel, budget, limit) {
  const bytes = readRegular(safe(base, rel), limit, { budget, stable: true });
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return { text, source: { path: rel, sha256: digest(bytes) } };
}

export function json(base, rel, budget) {
  const { text, source } = read(base, rel, budget, 256 * 1024), value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return { value, source };
}

export function journal(base, rel, budget, engine, expectedId) {
  const { text, source } = read(base, rel, budget, 2 * 1024 * 1024);
  if (!text.endsWith('\n')) invalid();
  const lines = text.trimEnd().split('\n', MAX_EVENTS + 1);
  if (lines.length > MAX_EVENTS) invalid();
  const rows = lines.map((line) => JSON.parse(line));
  // Establish identity and read events from the same bounded descriptor.
  const runId = expectedId ?? rows[0]?.runId;
  if (!validName(runId) || rows[0]?.type !== 'run_started' || rows.at(-1)?.type !== 'run_finished' ||
      rows.some((e, i) => e?.seq !== i + 1 || (engine === 'team' ? e.v !== 1 || e.runId !== runId : e.schema === 0 || e.run_id !== runId))) invalid();
  return { rows, source };
}

// Only evidence selection can skip a broken chat. Idle checks use their own
// complete inventory and must defer on any unreadable state.
export function historyRuns(base, projectId, budget, exclude) {
  const scope = 'projects/' + projectId + '/chats', candidates = [], inventory = { left: MAX_ENTRIES };
  function names(rel, counter) {
    try { return entries(base, rel, counter); }
    catch { exclude('unavailable inventory'); return []; }
  }
  function candidate(chatId, engine, root, runId) {
    try {
      const file = root + (engine === 'team' ? '/events.jsonl' : '/status.json');
      const stat = fs.lstatSync(safe(base, file));
      if (!stat.isFile() || stat.nlink !== 1) invalid();
      candidates.push({ chatId, engine, root, runId, mtime: stat.mtimeMs });
    } catch (e) {
      if (runId !== null || e.code !== 'ENOENT') exclude('unavailable history');
    }
  }
  for (const chatId of names(scope)) {
    const root = scope + '/' + chatId;
    try {
      const meta = json(base, root + '/chat.json', budget).value;
      if (meta.id !== chatId || meta.projectId !== projectId || meta.demo || meta.internal) invalid();
      if (meta.mixed || meta.engine !== 'pipeline') {
        const hive = root + '/hive';
        if (typeof meta.hiveDir !== 'string' || path.resolve(meta.hiveDir) !== path.join(base, hive)) exclude('external Team history');
        else {
          candidate(chatId, 'team', hive, null);
          for (const id of names(hive + '/runs', inventory)) candidate(chatId, 'team', hive + '/runs/' + id, id);
        }
      }
      if (meta.mixed || meta.engine === 'pipeline') {
        const runs = root + '/pipeline/runs';
        for (const id of names(runs, inventory)) candidate(chatId, 'pipeline', runs + '/' + id, id);
      }
    } catch { exclude('unavailable chat'); }
  }
  // mtime only allocates the I/O budget. Terminal timestamps rank the results.
  return candidates.sort((a, b) => b.mtime - a.mtime || a.root.localeCompare(b.root));
}
