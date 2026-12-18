// The engine records where a credential already occurs, never the literal.
// A marker cannot provide preview text or direct reads outside that artifact.
// Keep recovered values local to this projection, even across project changes.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { sameFileIdentity } from './context/file-identity.js';
import { maskValues } from './diagnostic-secrets.js';
import { pipelineView, publicRecord } from './pipeline-records.js';

const changed = () => Object.assign(Error('Pipeline filtering record changed. Reload the current review.'), { status: 409 });

function marker(file, budget) {
  const name = file + '.masks';
  const info = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1n || info.size > 65536n) throw changed();
  const length = Number(info.size);
  if (budget) {
    if (budget.bytes < length) { budget.exhausted = true; throw changed(); }
    budget.bytes -= length;
  }
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const data = Buffer.alloc(length);
    if (!sameFileIdentity(info, fs.fstatSync(fd, { bigint: true })) ||
        fs.readSync(fd, data, 0, length, 0) !== length ||
        !sameFileIdentity(info, fs.lstatSync(name, { bigint: true }))) throw changed();
    const parsed = JSON.parse(data.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw changed();
    return parsed;
  } finally { fs.closeSync(fd); }
}

export function savedMasks(file, bytes, budget) {
  try {
    const record = marker(file, budget);
    if (record === null) return new Set();
    if (!Array.isArray(record.ranges) || record.ranges.length > 1024 ||
        record.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw changed();
    const literals = new Set(), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let total = 0;
    for (const [at, size] of record.ranges) {
      if (!Number.isSafeInteger(at) || !Number.isSafeInteger(size) || at < 0 || size <= 0 ||
          at + size > bytes.length || (total += size) > 1024 * 1024) throw changed();
      const part = decoder.decode(bytes.subarray(at, at + size));
      const value = file.endsWith('.json') ? JSON.parse('"' + part + '"') : part;
      if (typeof value !== 'string' || !value) throw changed();
      literals.add(value);
    }
    return literals;
  } catch { throw changed(); }
}

export function savedProjection(file, bytes, value, budget) {
  const literals = savedMasks(file, bytes, budget);
  if (!literals.size) return value;
  const shape = file.endsWith('plan.json') ? pipelineView.plan : pipelineView.review;
  return publicRecord(value, text => maskValues(text, literals, '[REDACTED]'), literals, shape);
}
