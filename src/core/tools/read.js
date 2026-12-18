import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readFlags, resolveToolPath, sameRevision } from './path.js';
import { limitsFor, readHead, formatSize } from './truncate.js';
import { queryFor, scanRange } from './read-range.js';

const continuation = (byte) => (byte & 0xc0) === 0x80;

function validateText(bytes, offset) {
  if (isUtf8(bytes)) return;
  let line = offset, at = 0;
  while (at < bytes.length) {
    const next = bytes.indexOf(10, at);
    if (next < 0 || !isUtf8(bytes.subarray(at, next))) break;
    at = next + 1;
    line++;
  }
  const hint = line === offset ? '' : ' Read the preceding lines with offset=' + offset + ', limit=' + (line - offset) + '.';
  throw new Error('Line ' + line + ' contains invalid UTF-8 text.' + hint);
}

function lineSegment({ prefix, totalBytes, finalNewline }, { offset, skip, byteOffset, maxBytes }) {
  if (byteOffset >= totalBytes) throw new Error('Line ' + offset + ' has ' + totalBytes + ' bytes. Choose a byteOffset inside the line.');
  let from = byteOffset - skip;
  while (from && continuation(prefix[from])) from--;
  const start = skip + from;
  let to = Math.min(from + maxBytes, totalBytes - skip);
  while (to > from && continuation(prefix[to])) to--;
  if (to === from) throw new Error('The next UTF-8 character does not fit. Increase the byte limit.');
  const bytes = prefix.subarray(from, to);
  validateText(bytes, offset);
  const partial = start !== 0 || bytes.length < totalBytes;
  return { content: bytes.toString(), truncated: partial, totalLines: 1, totalBytes, outputLines: partial ? 0 : 1,
    outputBytes: bytes.length, lastLinePartial: partial, maxLines: 1, maxBytes, byteOffset: start,
    ...(finalNewline !== undefined && start + bytes.length === totalBytes && { finalNewline }) };
}

async function scan(file, revision, query, limits, ctx) {
  const digest = ctx.reads && createHash('sha256');
  const handle = await fs.promises.open(file, readFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('The read tool expects a regular file');
    if (!sameRevision(revision, stat)) throw new Error('File changed during read. Read it again.');
    const range = !digest && ctx.readIndex
      ? await ctx.readIndex(file, handle, stat, query, ctx.signal)
      : await scanRange(file, handle, stat.size, query, digest, ctx.signal);
    ctx.signal?.throwIfAborted();
    if (!sameRevision(stat, fs.lstatSync(file, { throwIfNoEntry: false }))) throw new Error('File changed during read. Read it again.');
    const { prefix, total, bomBytes, totalBytes, selected } = range;
    const truncation = query.part ? lineSegment(range, query) : readHead(prefix, totalBytes, selected, limits);
    if (!query.part) validateText(prefix.subarray(0, truncation.outputBytes), query.offset);
    const observed = digest && { path: file, digest: digest.digest('hex'), total, start: query.offset,
      count: truncation.outputLines, ...(bomBytes && { bom: true }) };
    if (observed && truncation.truncated && !truncation.outputLines) {
      if (query.part) observed.fragment = { from: truncation.byteOffset, count: truncation.outputBytes, bytes: totalBytes };
      else observed.oversized = true;
    }
    range.remember?.();
    return { truncation, total, observed };
  } finally { await handle.close(); }
}

function notice(offset, total, page) {
  if (page.byteOffset !== undefined) {
    const next = page.byteOffset + page.outputBytes;
    const follow = next < page.totalBytes ? ' Use offset=' + offset + ', byteOffset=' + next + ' to continue.'
      : offset < total ? ' Use offset=' + (offset + 1) + ' for the next line.'
        : page.finalNewline ? ' Final newline present.' : ' No final newline.';
    return '[Line ' + offset + ', bytes ' + page.byteOffset + '–' + (next - 1) + ' of ' + page.totalBytes + ' (zero-based).' + follow + ']';
  }
  const end = offset - 1 + page.outputLines;
  if (page.truncated && !page.outputLines) return '[Line ' + offset + ' exceeds ' + formatSize(page.maxBytes) + ' limit. Use offset=' + offset + ', byteOffset=0 to read it in parts.]';
  if (end >= total) return page.truncated ? '[End of file. Final newline present.]' : '';
  const more = ' Use offset=' + (end + 1) + ' to continue.]';
  if (!page.truncated) return '[' + (total - end) + ' more lines in file.' + more;
  const bound = page.totalBytes > page.maxBytes ? ' (' + formatSize(page.maxBytes) + ' limit)' : '';
  return '[Showing lines ' + offset + '-' + end + ' of ' + total + bound + '.' + more;
}

export async function read(args, ctx) {
  const file = resolveToolPath(ctx, args.path);
  const revision = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!revision) {
    // Only confirmed absence counts. Never treat a denied or unstable read as an empty file.
    return { isError: true, content: 'File not found (ENOENT): ' + args.path,
      details: ctx.reads ? { observed: { path: file, digest: null } } : {} };
  }
  const limits = limitsFor(ctx, true), query = queryFor(args, limits.maxBytes);
  const { truncation, total, observed } = await scan(file, revision, query, limits, ctx);
  const suffix = notice(query.offset, total, truncation);
  const content = truncation.content + (suffix ? (truncation.outputLines || truncation.content ? '\n\n' : '') + suffix : '');
  const lines = query.part ? 1 : truncation.outputLines;
  const truncated = truncation.truncated || query.offset - 1 + lines < total;
  return { content, details: { ...(observed && { observed }), truncation, truncated } };
}
