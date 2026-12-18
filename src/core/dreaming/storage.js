import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readRegular } from './artifacts.js';
import { createOwnership } from './ownership.js';

export const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const HASH = /^[a-f0-9]{64}$/;
export const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const validId = (id) => typeof id === 'string' && ID.test(id) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id);
export const MAX_BYTES = 524288;

// Check every ancestor, including ancestors of dataDir; realpath alone would accept links inside the root.
export function checkPath(target, missing = true) {
  const absolute = path.resolve(target), root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (missing && error.code === 'ENOENT') return; fail(409, 'Dreaming path unavailable'); }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && current !== absolute)) fail(409, 'Unsafe dreaming path');
    const real = fs.realpathSync.native(current);
    const key = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
    if (key(real) !== key(current)) fail(409, 'Unsafe dreaming path');
  }
}

export function createStorage(dataDir, projectId, current = () => {}) {
  if (typeof dataDir !== 'string' || !dataDir || !validId(projectId)) fail(400, 'Invalid dreaming scope');
  const root = path.resolve(dataDir), project = path.join(root, 'projects', projectId);
  const directory = path.join(project, 'dreaming');
  let warning = false;
  const warn = () => { warning = true; };
  const report = (view) => {
    if (!warning) return view;
    warning = false;
    return { ...view, cleanupWarning: 'Saved. Some local files could not be refreshed. Check the project’s storage before continuing.' };
  };
  checkPath(directory);
  function readBytes(target, max = MAX_BYTES, links = 1, stable = false) {
    checkPath(target, false);
    const bytes = readRegular(target, max, { links, stable });
    checkPath(target, false);
    return bytes;
  }
  function read(name = 'state.json') {
    const file = path.join(directory, name);
    checkPath(file);
    try { fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readBytes(file))); }
    catch (error) { if (error.status) throw error; fail(409, 'Invalid dreaming state'); }
  }
  function verify(source, cache) {
    if (!source || typeof source.path !== 'string' || source.path.length > 240 || !HASH.test(source.sha256)) return false;
    const parts = source.path.split('/');
    if (parts.length < 6 || parts[0] !== 'projects' || parts[1] !== projectId || parts[2] !== 'chats' || !validId(parts[3]) || parts.some((p) => !p || p === '.' || p === '..' || /[\\:\x00-\x1f\x7f]/.test(p) || /[. ]$/.test(p))) return false;
    try {
      if (!cache?.has(source.path)) {
        let target = path.join(root, ...parts);
        const team = parts.length === 8 && parts[4] === 'hive' && parts[5] === 'runs' && /^[A-Za-z0-9_-]{1,128}$/.test(parts[6]) && parts[7] === 'events.jsonl';
        if (team) {
          checkPath(target);
          // Only an absent canonical archive permits the matching live journal.
          try { fs.lstatSync(target); }
          catch (error) {
            if (error.code !== 'ENOENT') throw error;
            target = path.join(root, ...parts.slice(0, 5), 'events.jsonl');
          }
        }
        const bytes = readBytes(target, 16777216, 1, true);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (team) {
          if (!text.endsWith('\n')) return false;
          const rows = text.trimEnd().split('\n', 10001).map((line) => JSON.parse(line));
          if (!rows.length || rows.length > 10000 || rows.some((e, i) => e?.v !== 1 || e.runId !== parts[6] || e.seq !== i + 1) || rows[0].type !== 'run_started' || rows.at(-1).type !== 'run_finished') return false;
        }
        const actual = digest(bytes);
        cache?.set(source.path, actual);
        return actual === source.sha256;
      }
      return cache.get(source.path) === source.sha256;
    } catch { return false; }
  }
  function validateTarget(name) {
    const target = path.join(directory, name);
    checkPath(target);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) fail(409, 'Invalid dreaming artifact');
    return target;
  }
  function atomic(name, text) {
    if (Buffer.byteLength(text) > MAX_BYTES) fail(409, 'Dreaming state limit exceeded');
    const target = validateTarget(name), temporary = path.join(directory, `.${randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      validateTarget(name); fs.renameSync(temporary, target);
    } finally { if (fd !== undefined) fs.closeSync(fd); if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  function remove(name) {
    const target = path.join(directory, name);
    checkPath(target);
    if (!fs.existsSync(target)) return;
    readBytes(target);
    fs.unlinkSync(target);
  }
  const ownership = createOwnership({ root, projectId, directory, checkPath, readBytes, atomic, current, warn });
  return { read, remove, verify, verification: () => { const cache = new Map(); return (source) => verify(source, cache); },
    atomic, validateTarget, warn, report, ...ownership };
}
