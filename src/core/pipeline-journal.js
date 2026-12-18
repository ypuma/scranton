import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { pipelineMeter, stepTracker, usageSnapshot } from './pipeline-activity.js';

const MAX_LINE = 1024 * 1024;
const PAGE_BYTES = MAX_LINE * 2;
const PAGE_ROWS = 500;
const STRIDE = 128;
const MAX_RUNS = 12;
const FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

function version(file) {
  return stamp(fs.lstatSync(file, { throwIfNoEntry: false, bigint: true }));
}

function stamp(stat) {
  if (!stat) return { size: 0 };
  if (!stat.isFile()) throw Object.assign(Error('Invalid Pipeline journal path'), { status: 403 });
  const identity = stat.dev + '/' + stat.ino;
  return { size: Number(stat.size), identity, stamp: [identity, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') };
}

// events.jsonl is append-only. Check both ends of the old prefix as a guard
// against truncating and regrowing the same inode between two inspections.
function anchor(file, size) {
  const n = Math.min(128, size);
  const buffer = Buffer.alloc(n * 2);
  if (!n) return buffer;
  const fd = fs.openSync(file, FLAGS);
  try {
    fs.readSync(fd, buffer, 0, n, 0);
    fs.readSync(fd, buffer, n, n, size - n);
    return buffer;
  } finally { fs.closeSync(fd); }
}

function parse(buffer) {
  if (!buffer || !isUtf8(buffer)) return null;
  try {
    const row = JSON.parse(buffer.toString('utf8'));
    if (row && typeof row === 'object' && !Array.isArray(row)) return row;
  } catch {}
  return null;
}

// Byte positions always refer to the file, never decoded string indices.
// Retain at most one bounded record across reads. An incomplete UTF-8 suffix
// is retried at its original offset when the writer finishes the next line.
async function scan(file, { start = 0, end, terminal, dropping = false, handle }, visit) {
  let offset = start, position = start, pieces = [], length = 0;
  if (end <= start) return { offset, dropping };
  function complete() {
    const bytes = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length);
    return visit(parse(bytes), offset, length);
  }
  const options = handle ? { fd: handle, autoClose: false } : { flags: FLAGS };
  for await (const chunk of fs.createReadStream(file, { start, end: end - 1, ...options })) {
    let i = 0;
    while (i < chunk.length) {
      const newline = chunk.indexOf(10, i);
      const boundary = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        length += boundary - i;
        if (length > MAX_LINE) {
          if (visit(null, offset, length) === false) return;
          dropping = true;
          pieces = [];
        } else pieces.push(chunk.subarray(i, boundary));
      }
      if (newline < 0) break;
      if (!dropping && complete() === false) return;
      i = newline + 1;
      offset = position + i;
      pieces = [];
      length = 0;
      dropping = false;
    }
    position += chunk.length;
  }
  if (dropping) return { offset: end, dropping };
  if (length && terminal) {
    complete();
    return { offset: end, provisional: true };
  }
  return { offset };
}

function eventIndex() {
  return { offset: 0, markers: [], count: 0, last: 0, skipped: 0, meter: pipelineMeter(), steps: stepTracker() };
}

function pageStart(markers, after) {
  let lo = 0, hi = markers.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (markers[mid].previous <= after) lo = mid + 1;
    else hi = mid;
  }
  return markers[lo - 1] ?? { previous: 0, offset: 0 };
}

async function events(file, entry, terminal, after) {
  const current = version(file);
  let index = entry.index;
  const page = [];
  let bytes = 2, full = false;
  function collect(row, length) {
    if (row.seq <= after) return;
    if (page.length >= PAGE_ROWS || bytes + length + 1 > PAGE_BYTES) { full = true; return false; }
    page.push(row);
    bytes += length + 1;
  }
  if (!index || current.stamp !== index.file.stamp || terminal !== index.terminal) {
    const old = index?.file;
    const reusable = old && !index.provisional && (old.stamp === current.stamp ||
      old.identity === current.identity && current.size > old.size && anchor(file, old.size).equals(index.anchor));
    if (!reusable) index = eventIndex();
    const previous = index.last;
    const tail = await scan(file, { start: index.offset, end: current.size, terminal, dropping: index.dropping },
      (row, offset, length) => {
        if (!row || !Number.isSafeInteger(row.seq) || row.seq <= index.last) { index.skipped++; return; }
        if (index.count++ % STRIDE === 0) index.markers.push({ previous: index.last, offset });
        index.last = row.seq;
        if (row.type === 'llm_call' && row.data) index.meter.add(row.data, row.ts);
        else index.steps.add(row);
        if (!full && previous <= after) collect(row, length);
      });
    const signature = reusable && old.stamp === current.stamp ? index.anchor : anchor(file, current.size);
    Object.assign(index, tail, { file: current, terminal, anchor: signature, dropping: !!tail.dropping });
    entry.index = index;
  }
  if (!page.length && after < index.last) {
    const marker = pageStart(index.markers, after);
    let seq = marker.previous;
    await scan(file, { start: marker.offset, end: index.offset, terminal }, (row, offset, length) => {
      if (!row || !Number.isSafeInteger(row.seq) || row.seq <= seq) return;
      seq = row.seq;
      return collect(row, length);
    });
  }
  const lastSeq = page.at(-1)?.seq ?? after;
  return { events: page, lastSeq, hasMore: lastSeq < index.last, skippedEvents: index.skipped };
}

// Unlike the event stream, the ledger is atomically replaced on settlement.
// Re-fold it on any version change. No retained raw rows or file-size cutoff.
async function ledger(file, entry) {
  const current = version(file);
  if (entry.ledger && current.stamp === entry.ledger.stamp) return entry.ledger;
  const meter = pipelineMeter();
  let skipped = 0;
  if (!current.size) return entry.ledger = { stamp: current.stamp, meter, skipped };
  // finish() can rename a longer file into place after the path check.
  // Read a complete snapshot of the inode we actually opened.
  const handle = await fs.promises.open(file, FLAGS);
  try {
    const actual = stamp(await handle.stat({ bigint: true }));
    await scan(file, { handle, end: actual.size, terminal: true }, row => {
      if (!row || !Number.isSafeInteger(row.input_tokens) || !Number.isSafeInteger(row.output_tokens) ||
          row.input_tokens < 0 || row.output_tokens < 0) { skipped++; return; }
      meter.add(row);
    });
    return entry.ledger = { stamp: actual.stamp, meter, skipped };
  } finally { await handle.close(); }
}

export function createPipelineJournal() {
  const runs = new Map();
  return function inspect({ eventFile, ledgerFile, status, plan, report, terminal, after }) {
    const entry = runs.get(eventFile) ?? { ready: Promise.resolve() };
    runs.delete(eventFile);
    runs.set(eventFile, entry);
    if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value);
    // Serialize only access to this run's mutable cursor. Concurrent idle
    // polls share the refresh. Different runs never block each other.
    const result = entry.ready.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const page = await events(eventFile, entry, terminal, after);
          const accounting = await ledger(ledgerFile, entry);
          const latest = version(eventFile), observed = entry.index.file;
          // Appends can wait for the next poll. Don't mix a replacement with
          // an index made from the old file descriptor.
          if ((latest.stamp !== observed.stamp && (latest.identity !== observed.identity || latest.size <= observed.size)) ||
              (page.hasMore && !page.events.length)) throw Object.assign(Error('Pipeline journal changed'), { code: 'ESTALE' });
          return { ...page, skippedUsage: accounting.skipped,
            usage: usageSnapshot(status, entry.index.meter, accounting.meter),
            ...entry.index.steps.snapshot(status, plan, report) };
        } catch (error) {
          entry.index = null;
          if (attempt || !['ENOENT', 'ESTALE'].includes(error.code)) throw error;
        }
      }
    });
    entry.ready = result.then(() => {}, () => {});
    return result;
  };
}
