import { sameRevision } from './path.js';
import { blockSize, fill, headerSize, rangeFor, scanRange } from './read-range.js';

async function indexedRange(file, handle, entry, query, signal) {
  const { counts, stat: { size }, total } = entry;
  const header = await fill(handle, Buffer.allocUnsafe(8192), 0, 8192, signal);
  const bomBytes = headerSize(file, header);
  if (bomBytes !== entry.bomBytes) return null;
  let pos, block;
  // Find the first block with at least n newlines, then locate the exact LF.
  async function newline(n) {
    if (n > counts.at(-1)) return null;
    let low = 0, high = counts.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (counts[mid] < n) low = mid + 1;
      else high = mid;
    }
    const start = low * blockSize;
    if (start !== pos) {
      pos = start;
      const length = Math.min(blockSize, size - start);
      block = await fill(handle, Buffer.allocUnsafe(length), start, length, signal);
    }
    const data = block.toString('latin1');
    let at = -1;
    for (let count = low ? counts[low - 1] : 0; count < n; count++) {
      at = data.indexOf('\n', at + 1);
      if (at < 0) return undefined;
    }
    return pos + at;
  }
  const previous = query.offset === 1 ? bomBytes - 1 : await newline(query.offset - 1);
  const end = await newline(query.lastLine);
  if (previous === undefined || end === undefined) return null;
  const range = rangeFor(query, previous === null ? null : previous + 1, end, size, total);
  const length = Math.max(0, Math.min(query.take, range.totalBytes - query.skip));
  const from = range.start + query.skip;
  const prefix = block && from >= pos && from + length <= pos + block.length
    ? block.subarray(from - pos, from + length)
    : await fill(handle, Buffer.allocUnsafe(length), from, length, signal);
  return { ...range, prefix, total, bomBytes };
}

// One non-writing workflow owns this index. Retain counts, never file contents,
// handles or access grants. Only stable revisions on POSIX hosts are eligible.
export function createReadIndex({ now = Date.now, maxFiles = 8, maxBytes = 256 * 1024 } = {}) {
  const entries = new Map();
  let bytes = 0;
  function forget(file) {
    const old = entries.get(file);
    if (old) bytes -= old.counts.byteLength;
    entries.delete(file);
  }
  function remember(file, entry) {
    forget(file);
    entries.set(file, entry);
    bytes += entry.counts.byteLength;
    while (entries.size > maxFiles || bytes > maxBytes) forget(entries.keys().next().value);
  }
  return async (file, handle, stat, query, signal) => {
    const old = entries.get(file);
    const blocks = Math.ceil(stat.size / blockSize);
    const stable = ['darwin', 'linux'].includes(process.platform) && stat.ino && stat.ctimeMs > 0
      && now() - Math.max(stat.ctimeMs, stat.mtimeMs) >= 2000;
    // Even an all-LF file must fit a counter. The default budget caps files at 1 GiB.
    if (!stable || maxFiles < 1 || stat.size <= 256 * 1024 || stat.size > 0xffffffff ||
        blocks * Uint32Array.BYTES_PER_ELEMENT > maxBytes) {
      if (old) forget(file);
      return scanRange(file, handle, stat.size, query, null, signal);
    }
    if (old && sameRevision(old.stat, stat)) {
      const hit = await indexedRange(file, handle, old, query, signal);
      if (hit) return { ...hit, remember: () => remember(file, old) };
    }
    if (old) forget(file);
    const counts = new Uint32Array(blocks);
    const range = await scanRange(file, handle, stat.size, query, null, signal, counts);
    const entry = { stat, counts, total: range.total, bomBytes: range.bomBytes };
    return { ...range, remember: () => remember(file, entry) };
  };
}
