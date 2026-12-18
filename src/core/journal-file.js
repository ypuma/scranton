import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { parseJsonLine } from './jsonl.js';
import { withFsRetry } from './util.js';

// Reads can legitimately return a short prefix. Finish each buffer before
// scanning it or retaining a slice of a long line.
function fill(fd, buffer, offset, length, position) {
  for (let done = 0; done < length;) {
    const n = fs.readSync(fd, buffer, offset + done, length - done, position + done);
    if (!n) throw stale();
    done += n;
  }
}

// Consume complete LF-terminated records up to the captured file size. Return
// a byte offset. Never decode a split character or discard a long usage row.
export function scanTeamLines(fd, size, offset, visit) {
  let position = offset, parts = [];
  while (position < size) {
    const n = Math.min(65536, size - position);
    const chunk = Buffer.allocUnsafe(n);
    fill(fd, chunk, 0, n, position);
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end < 0) break;
      let line;
      if (parts.length) {
        parts.push(chunk.subarray(start, end));
        line = Buffer.concat(parts).toString('utf8');
        parts = [];
      } else line = chunk.toString('utf8', start, end);
      const event = parseJsonLine(line);
      start = end + 1;
      offset = position + start;
      if (event && !Array.isArray(event) && visit(event) === false) return offset;
    }
    if (start < n) parts.push(chunk.subarray(start, n));
    position += n;
  }
  return offset;
}

const stale = () => Object.assign(Error('Team journal changed during read'), { code: 'ESTALE' });
const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
function version(st) {
  if (!st.isFile()) throw Error('Invalid Team journal path');
  const identity = st.dev + '/' + st.ino;
  return { size: Number(st.size), identity, stamp: [identity, st.size, st.ctimeNs, st.mtimeNs].join('/') };
}

// The recorder appends under one run lease. Recheck both ends of a previously
// scanned prefix in case the same inode was truncated and then grew again.
function anchor(fd, size) {
  const bytes = Buffer.allocUnsafe(Math.min(size, 256));
  if (size <= 256) fill(fd, bytes, 0, size, 0);
  else {
    fill(fd, bytes, 0, 128, 0);
    fill(fd, bytes, 128, 128, size - 128);
  }
  return bytes;
}

// A row can span many warm-up slices. Once we have scanned a large prefix
// without its terminator, look for LF in just the new bytes before decoding
// the whole row. Never pin a partial tool output between polls.
function hasTerminator(fd, start, end) {
  const block = Buffer.allocUnsafe(Math.min(65536, end - start));
  while (start < end) {
    const n = fs.readSync(fd, block, 0, Math.min(block.length, end - start), start);
    if (!n) throw stale();
    if (block.subarray(0, n).includes(10)) return true;
    start += n;
  }
  return false;
}

function refresh(file, runId, previous, create, maxBytes, slice) {
  const current = version(fs.lstatSync(file, { bigint: true }));
  if (current.size > maxBytes) throw Error('History exceeds read limit');
  if (previous?.file.stamp === current.stamp && previous.scanned === current.size) return previous;
  const fd = fs.openSync(file, flags);
  try {
    const actual = version(fs.fstatSync(fd, { bigint: true }));
    if (actual.size > maxBytes) throw Error('History exceeds read limit');
    const old = previous?.file;
    const growing = old && actual.identity === old.identity && actual.size > old.size &&
      anchor(fd, old.size).equals(previous.anchor);
    const entry = growing || old?.stamp === actual.stamp ? previous : { offset: 0, scanned: 0, fold: create(runId) };
    const end = Math.min(actual.size, entry.scanned + slice);
    if (entry.scanned - entry.offset < 65536 || hasTerminator(fd, entry.scanned, end))
      entry.offset = scanTeamLines(fd, end, entry.offset, entry.fold.add);
    entry.scanned = end;
    entry.anchor = anchor(fd, actual.size);
    const latest = version(fs.lstatSync(file, { bigint: true }));
    if (actual.stamp !== latest.stamp && (actual.identity !== latest.identity || latest.size <= actual.size)) throw stale();
    entry.file = actual;
    return entry;
  } finally { fs.closeSync(fd); }
}

// Reuse only the accumulators, never open descriptors or raw journal contents.
export function createJournalReader(create, { limit = 1, maxBytes = Infinity } = {}) {
  const entries = new Map();
  function load(file, runId, slice) {
    const key = file + '\0' + runId;
    let previous = entries.get(key);
    entries.delete(key);
    for (let attempt = 0; ; attempt++) {
      try {
        const entry = withFsRetry(() => {
          const prior = previous;
          previous = null; // a failed read may have changed a counter
          return refresh(file, runId, prior, create, maxBytes, slice);
        });
        entries.set(key, entry);
        if (entries.size > limit) entries.delete(entries.keys().next().value);
        return entry;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        if (attempt || error.code !== 'ESTALE') throw error;
      }
    }
  }
  function read(file, runId = '') {
    return load(file, runId, Infinity)?.fold.snapshot() ?? null;
  }
  // HTTP cold starts can yield between slices. A synchronous read catches
  // up to the latest file size and never returns a partially warmed result.
  read.warm = async (file, runId, { slice = 1024 * 1024, cancelled } = {}) => {
    let entry = load(file, runId, slice);
    const target = entry?.file;
    while (entry && entry.file.identity === target.identity && entry.scanned < Math.min(entry.file.size, target.size)) {
      const before = entry.scanned;
      await setImmediate();
      if (cancelled?.()) return null;
      entry = load(file, runId, slice);
      if (entry && entry.scanned <= before) break;
    }
    return read(file, runId);
  };
  return read;
}
