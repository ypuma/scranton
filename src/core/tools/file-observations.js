// A digest string is a complete observation. Null is confirmed absence.
// Partial observations store line and byte ranges, never a copy of the text.
export const fileKey = file => ['win32', 'darwin'].includes(process.platform) ? file.toLowerCase() : file;
const digestOf = observation => observation?.digest ?? observation;

// Inclusive intervals. Never mutate a previous checkpoint or bridge a gap.
function combine(spans, first, last) {
  const merged = [];
  for (const [a, b] of [...spans, [first, last]].sort((x, y) => x[0] - y[0])) {
    const tail = merged.at(-1);
    if (tail && a <= tail[1] + 1) tail[1] = Math.max(b, tail[1]);
    else merged.push([a, b]);
  }
  // Keep the first interval so following the suggested cursor always advances.
  if (merged.length > 64) {
    const smallest = merged.slice(1).reduce((a, b) => a[1] - a[0] <= b[1] - b[0] ? a : b);
    merged.splice(merged.indexOf(smallest), 1);
  }
  return merged;
}
const covers = (spans, n) => spans.some(([a, b]) => a <= n && n <= b);

export function includePage(previous, { digest, total, start, count, fragment, oversized }) {
  if (digest === null || previous === digest || !total || (start === 1 && count === total)) return digest;
  const prior = previous?.digest === digest && previous.total === total ? previous : null;
  let pages = prior?.pages ?? [], fragments = prior?.fragments ?? [];
  if ((fragment || oversized) && !covers(pages, start)) {
    const old = fragments.find((f) => f.line === start);
    fragments = fragments.filter((f) => f.line !== start);
    let spans = old?.spans ?? [];
    if (fragment) {
      const { from, count: length, bytes } = fragment;
      spans = combine(old?.bytes === bytes ? spans : [], from, from + length - 1);
      if (spans[0][0] === 0 && spans[0][1] === bytes - 1) count = 1;
    }
    if (!count) fragments = [{ line: start, bytes: fragment?.bytes ?? old?.bytes ?? null, spans }, ...fragments];
  }
  if (count) {
    pages = combine(pages, start, start + count - 1);
    if (pages[0]?.[0] === 1 && pages[0][1] === total) return digest;
    fragments = fragments.filter((f) => !covers(pages, f.line));
  }
  // Bound partial-line state separately from whole lines. Keep recent lines.
  let room = 64;
  fragments = fragments.filter((f) => (room -= Math.max(1, f.spans.length)) >= 0);
  return { digest, total, pages, ...(fragments.length && { fragments }) };
}

export function overwriteGuard({ reads, coverage, latest }, file, args, stat, before) {
  const key = fileKey(file);
  const prior = reads?.get(key);
  if (prior !== undefined && before !== undefined && digestOf(prior) !== before) {
    return { error: 'File changed since the previous read or edit.', conflict: true };
  }
  if (args.replaceUnread === true || prior === null || typeof prior === 'string') return;
  if (prior === undefined && (!coverage || !stat?.size)) return;
  // The queued pages already executed. Offer the next useful action without
  // treating their contents as something the model saw when it wrote this call.
  const current = latest?.get(key) ?? prior;
  if (typeof current === 'string') {
    return { error: 'A read in the same response is available next turn. Nothing was replaced. Review the result above before proposing a new write.' };
  }
  const first = current?.pages?.[0];
  const next = first?.[0] === 1 ? first[1] + 1 : 1;
  const partial = current?.fragments?.find((f) => f.line === next);
  const firstRange = partial?.spans[0];
  const byte = firstRange?.[0] === 0 ? firstRange[1] + 1 : 0;
  const cursor = 'offset=' + next + (partial ? ', byteOffset=' + byte : '');
  const reason = current?.forgotten ? 'File text is no longer in context.' : 'The file has unread content.';
  return { error: reason + ' Nothing was replaced. Read with ' + cursor +
    ', use an exact edit, or set replaceUnread=true only to intentionally discard unread content.' };
}

const unseen = value => value === null ? null : { digest: digestOf(value), total: null, pages: [], forgotten: true };

// Drop line coverage while keeping conflict protection. A replacement
// with exact tool results can then restore just the pages it contains.
export function forgetFileText(history) {
  if (history) for (const [file, value] of history) history.set(file, unseen(value));
}

export function restoreFileText(history, record, version) {
  if (record.forgetFileText) forgetFileText(history);
  // Earlier workflows hashed entire files even for partial reads.
  const add = ([key, value]) => history.set(key, version === 2 ? value : unseen(value));
  if (record.fileReads) for (const pair of record.fileReads) add(pair);
  if (record.observation) add(record.observation);
}

function changed(map, key, file, edit, coverage) {
  const prior = map.get(key);
  // A unique edit can legitimately preserve someone else's unseen save.
  if (edit && prior !== undefined && digestOf(prior) !== file.before) return;
  const partial = edit && coverage && typeof prior !== 'string';
  const after = partial ? { digest: file.after, total: null, pages: [] } : file.after;
  map.set(key, after);
  return [key, after];
}

export function fileObservations(input) {
  const coverage = input.fileReviewVersion === 2;
  const tracked = (coverage || input.fileReviewVersion === 1) && Array.isArray(input.allow) && input.allow.includes('write');
  const history = tracked ? new Map(input.fileReads) : null;

  // Never carry earlier page ranges along with one retained exchange.
  let visible, withoutTail;
  function batch() {
    visible = coverage && history && input.compactionPolicyVersion === 1 ? new Map() : null;
    // All calls in an assistant response were proposed before any of these
    // results were visible. A new read cannot clear an earlier stale guard.
    const reads = coverage && history ? new Map(history) : history;
    function observe(tool, result) {
      if (!history) return;
      const seen = result.details?.observed;
      if (tool === 'read' && seen) {
        const key = fileKey(seen.path);
        const value = coverage ? includePage(history.get(key), seen) : seen.digest;
        if (visible) visible.set(key, includePage(visible.get(key), seen));
        if (withoutTail?.has(key)) withoutTail.set(key, includePage(withoutTail.get(key), seen));
        if (coverage && (!reads.has(key) || (reads.get(key)?.pending && seen.digest === null))) {
          const blank = seen.digest === null || (seen.total === 0 && !seen.bom);
          reads.set(key, blank ? seen.digest : { digest: seen.digest, pending: true });
        }
        history.set(key, value);
        return [key, value];
      }
      const file = result.details?.files?.[0];
      if (!file || result.isError) return;
      const key = fileKey(file.path);
      visible?.delete(key);
      if (coverage) changed(reads, key, file, tool === 'edit', true);
      const recorded = changed(history, key, file, tool === 'edit', coverage);
      if (recorded && withoutTail?.has(key)) changed(withoutTail, key, file, tool === 'edit', true);
      return recorded;
    }
    return { reads, observe, coverage, latest: history };
  }
  function compact(mode) {
    if (!coverage || !history) return;
    // Track the alternative coverage only for the affected keys. Later
    // reads of other files must survive if we remove the optional exchange.
    if (mode === 'retire') {
      const pairs = [...(withoutTail ?? [])];
      for (const [key, value] of pairs) history.set(key, value);
      withoutTail = null;
      return pairs;
    }
    forgetFileText(history);
    const retained = mode === 'retain' && visible ? [...visible] : [];
    withoutTail = retained.length ? new Map(retained.map(([key]) => [key, history.get(key)])) : null;
    for (const [key, value] of retained) history.set(key, value);
    visible = null;
    return retained;
  }
  return { batch, compact };
}
