import fs from 'node:fs';
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFlags, sameRevision } from './path.js';

const chunkSize = 1024 * 1024;
const changed = message => Object.assign(Error(message), { code: 'REVISION_CHANGED' });
export const conflict = (message = 'File changed since the tool request was prepared.') => ({
  isError: true, content: message + ' Inspect the current contents. Do not automatically repeat this change.',
  details: { conflict: true },
});

// Approval checkpoints can record a revision without reading any file data.
export function targetInfo(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('The target must be a regular file');
  return stat;
}
export function revisionId(stat) {
  if (!stat) return null;
  const { dev, ino, mode, size, mtimeMs, ctimeMs } = stat;
  return createHash('sha256').update(JSON.stringify([dev, ino, mode, size, mtimeMs, ctimeMs])).digest('hex');
}

// Read one checked revision. Overwrites and final comparisons retain only
// the digest. Edits also keep the bytes needed for exact replacements.
export async function snapshot(file, { content = false, signal, reviewed } = {}) {
  const stat = targetInfo(file);
  if (reviewed !== undefined && reviewed !== revisionId(stat)) throw changed('File revision changed during approval.');
  if (!stat) return { stat, digest: null };
  if (content && stat.size > constants.MAX_STRING_LENGTH) throw Error('This file is too large for a text edit. Nothing was changed.');
  const stale = () => changed('File changed while being read.');
  let handle;
  try {
    handle = await fs.promises.open(file, readFlags);
    if (!sameRevision(stat, await handle.stat())) throw stale();
    const hash = createHash('sha256');
    const data = Buffer.allocUnsafe(content ? stat.size : Math.min(stat.size, chunkSize));
    let offset = 0;
    while (offset < stat.size) {
      signal?.throwIfAborted();
      const start = content ? offset : 0;
      const { bytesRead } = await handle.read(data, start, Math.min(chunkSize, stat.size - offset), offset);
      if (!bytesRead) throw stale();
      hash.update(data.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (!sameRevision(stat, await handle.stat()) || !sameRevision(stat, fs.lstatSync(file, { throwIfNoEntry: false }))) throw stale();
    return { stat, digest: hash.digest('hex'), ...(content && { data }) };
  } catch (error) {
    if (['ELOOP', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw stale();
    throw error;
  } finally { await handle?.close(); }
}
