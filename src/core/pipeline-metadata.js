import fs from 'node:fs';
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
function readRevision(file, stat) {
  const fd = fs.openSync(file, flags);
  try {
    const options = { bigint: typeof stat.ino === 'bigint' };
    if (!matches(stat, fs.fstatSync(fd, options))) return null;
    const bytes = fs.readFileSync(fd, 'utf8');
    if (!matches(stat, fs.fstatSync(fd, options))) return null;
    const data = JSON.parse(bytes);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw unreadable();
    return data;
  } finally { fs.closeSync(fd); }
}

export function readPipelineSnapshot(file, stat = metadata(file, false), fixed = false) {
  // Do not wait synchronously for a busy writer. Retry a changed
  // revision a bounded number of times, then report a conflict.
  for (let attempt = 1; stat; attempt++) {
    let row;
    try { row = withFsRetry(() => readRevision(file, stat)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw unreadable(); }
    if (row) return { stat, row };
    if (fixed || attempt === 8) throw unreadable();
    stat = metadata(file, false, false, typeof stat.ino === 'bigint');
  }
  return null;
}

// A caller with a checked ownership record must never follow a replacement.
export function readPipelineRecord(file, stat) {
  return readPipelineSnapshot(file, stat, stat !== undefined)?.row ?? null;
}
