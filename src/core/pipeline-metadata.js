import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { sameFileIdentity } from './context/file-identity.js';
import { withFsRetry } from './util.js';

export const forbidden = () => Object.assign(Error('Forbidden Pipeline path'), { status: 403 });
export const unreadable = id => Object.assign(Error('Unreadable Pipeline metadata' + (id ? ' for run ' + id : '')), { status: 409 });

export function metadata(file, directory, parentChecked = false, bigint = false) {
  const options = { bigint, throwIfNoEntry: false };
  for (let attempt = 0; attempt < 3; attempt++) {
    const stat = fs.lstatSync(file, options);
    if (!stat) return null;
    // On macOS an atomic replacement can detach the old inode during lstat.
    if (!directory && stat.isFile() && stat.nlink === (bigint ? 0n : 0)) continue;
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== (bigint ? 1n : 1)) throw forbidden();
    // Rendering can yield between runs. Recheck ancestors at each lookup.
    if (!parentChecked && fs.realpathSync.native(file) !== file) throw forbidden();
    return stat;
  }
  throw unreadable();
}

const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function matches(a, b) {
  if (typeof a.ino === 'bigint') return sameFileIdentity(a, b);
  return a.isFile() && b.isFile() && a.nlink === 1 && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// A fresh lookup can race a publication. Keep the validated revision
// together with its bytes, including when a caller retains a short summary.
function readRevision(file, stat, encoding) {
  const fd = fs.openSync(file, flags);
  try {
    const options = { bigint: typeof stat.ino === 'bigint' };
    if (!matches(stat, fs.fstatSync(fd, options))) return null;
    const bytes = fs.readFileSync(fd, encoding);
    return matches(stat, fs.fstatSync(fd, options)) ? bytes : null;
  } finally { fs.closeSync(fd); }
}

function parseRecord(bytes) {
  const data = JSON.parse(bytes);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unreadable();
  return data;
}

export function readPipelineSnapshot(file, stat = metadata(file, false), fixed = false) {
  // Do not wait synchronously for a busy writer. Retry a changed
  // revision a bounded number of times, then report a conflict.
  for (let attempt = 1; stat; attempt++) {
    try {
      const bytes = withFsRetry(() => readRevision(file, stat, 'utf8'));
      if (bytes !== null) return { stat, row: parseRecord(bytes) };
    } catch (error) { if (error.code === 'ENOENT') return null; throw unreadable(); }
    if (fixed || attempt === 8) throw unreadable();
    stat = metadata(file, false, false, typeof stat.ino === 'bigint');
  }
  return null;
}

// A caller with a checked ownership record must never follow a replacement.
export function readPipelineRecord(file, stat) {
  return readPipelineSnapshot(file, stat, stat !== undefined)?.row ?? null;
}

// Equal-length writes can share a timestamp. Bind removal to the same bytes
// that supplied the decision, without keeping task text in the plan.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function readRemovalRecord(file, observe, maxBytes) {
  const before = metadata(file, false, false, true);
  if (!before) {
    observe?.(file, { before: undefined });
    return null;
  }
  if (maxBytes && before.size > maxBytes) throw unreadable();
  // A replacement invalidates the plan, even if a listing could retry it.
  try {
    const bytes = withFsRetry(() => readRevision(file, before));
    if (!bytes) throw unreadable();
    const row = parseRecord(bytes);
    observe?.(file, { before, digest: digest(bytes) });
    return row;
  } catch { throw unreadable(); }
}

export function sameRemovalRecord(file, stat, expected) {
  try {
    const bytes = withFsRetry(() => readRevision(file, stat));
    return bytes !== null && digest(bytes) === expected;
  } catch { return false; }
}
