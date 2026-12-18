import path from 'node:path';
import { marker } from '../sandbox-native/roots.js';
import { existingEntry } from './path.js';
import { globMatcher } from './glob.js';
import { limitsFor, listOutput } from './truncate.js';

export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const privateNames = new Set(['.git', 'node_modules', marker]);
export const excluded = name => privateNames.has(name.toLowerCase());
export const unsafeName = name => /[\x00-\x1f\x7f-\x9f]/.test(name) || process.platform !== 'win32' && name.includes('\\');

export function finish(result, incomplete, backend) {
  result.details.backend = backend;
  if (incomplete) {
    if (result.content) result.content += '\n\n';
    result.content += '[Search incomplete. ' + incomplete + ']';
    result.isError = result.details.incomplete = result.details.truncated = true;
  }
  return result;
}

// fd order depends on scheduling. Keep the smallest displayable names and
// one extra to prove truncation. Only a potential winner needs a path check.
export function findResults(args, ctx, base) {
  const match = globMatcher(args.pattern, { nocase: args.pattern === args.pattern.toLowerCase() });
  const limit = args.limit ?? 1000;
  const capacity = Math.min(limit, limitsFor(ctx).maxLines) + 1;
  const rows = [];
  function add(name, directory) {
    const label = directory ? name + '/' : name;
    if (rows.length >= capacity && label >= rows.at(-1)) return;
    if (!match(name)) return;
    try {
      const stat = existingEntry(ctx, path.join(base, name));
      if (!(directory ? stat.isDirectory() : stat.isFile())) return;
    } catch { return; }
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (rows[mid] < label) lo = mid + 1;
      else hi = mid;
    }
    if (rows[lo] === label) return;
    rows.splice(lo, 0, label);
    if (rows.length > capacity) rows.pop();
    return true;
  }
  return {
    add,
    get count() { return rows.length; },
    result: (incomplete, backend) => finish(listOutput(rows, ctx, {
      limit, noun: 'results', empty: incomplete ? '' : 'No files found matching pattern',
    }), incomplete, backend),
  };
}

// The native helper reports byte offsets. Both readers pass UTF-16 indices
// here, so a late match remains visible without cutting a surrogate pair.
function preview(text, at, length, left, right) {
  if (text.length <= length && !left && !right) return text;
  let start = Math.max(0, Math.min(text.length - length, (at ?? 0) - Math.floor(length / 3)));
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  let end = start + length;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return (left || start ? '... ' : '') + text.slice(start, end) + (right || end < text.length ? '...' : '') + ' [truncated]';
}

export function grepResults(args, ctx) {
  const { maxLines, grepMaxLineLength: width } = limitsFor(ctx);
  const limit = args.limit ?? 100;
  const context = Math.min(args.context ?? 0, Math.floor((maxLines - 1) / 2));
  const rows = [];
  let count = 0, lastFile, trailingEnd = 0, long = false;
  function emit(file, line, text, at = null, left = false, right = false) {
    const match = at !== null;
    const inWindow = file === lastFile && line <= trailingEnd;
    if (count >= limit && !inWindow) {
      if (match) count++;
      return count === limit;
    }
    const shown = match && count < limit;
    if (match) count++;
    if (shown) { lastFile = file; trailingEnd = line + context; }
    text = text.replace(/\r?\n?$/, '');
    const part = preview(text, at, width, left, right);
    long ||= part !== text;
    rows.push(shown ? file + ':' + line + ': ' + part : file + '-' + line + '- ' + part);
    return rows.length <= maxLines && (count <= limit || line < trailingEnd);
  }
  function result(incomplete, backend) {
    const notices = [];
    if (count > limit) notices.push(limit + ' matches limit reached. Refine the pattern or path');
    if (long) notices.push('Some lines truncated to ' + width + ' chars. Read the indicated lines for more');
    if (context < args.context) notices.push('Context reduced to ' + context + ' lines on each side');
    return finish(listOutput(rows, ctx, {
      limit: Number.MAX_SAFE_INTEGER, noun: 'matches', empty: incomplete ? '' : 'No matches found', notices,
    }), incomplete, backend);
  }
  return {
    emit, result, context, width, get count() { return count; },
    before: () => count < limit,
    after: (file, line) => file === lastFile && line <= trailingEnd,
  };
}
