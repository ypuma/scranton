import { createHash } from 'node:crypto';

// --porcelain=v2 -z --branch --no-renames supplies the index object IDs,
// modes and branch in the same read as the file list. No working tree writes.
export const STATUS_LIMIT = 16 * 1024 * 1024;
const invalid = () => Object.assign(Error('Incomplete or unexpected Git status. Refresh the repository.'), { status: 409 });

function branchLabel({ head, oid, upstream, ab }) {
  if (head === '(detached)') return 'HEAD (no branch)';
  let label = oid === '(initial)' ? 'No commits yet on ' + head : head;
  if (upstream) {
    label += '...' + upstream;
    if (!ab) return label + ' [gone]';
    const counts = /^\+(\d+) -(\d+)$/.exec(ab);
    if (!counts) throw invalid();
    const parts = [];
    if (Number(counts[1])) parts.push('ahead ' + counts[1]);
    if (Number(counts[2])) parts.push('behind ' + counts[2]);
    if (parts.length) label += ' [' + parts.join(', ') + ']';
  }
  return label;
}

// Split a fixed number of fields. Everything after the last separator is
// the literal path, including any leading spaces, tabs or newlines.
function fields(line, count) {
  const values = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    const end = line.indexOf(' ', at);
    if (end <= at) throw invalid();
    values.push(line.slice(at, end));
    at = end + 1;
  }
  if (at >= line.length) throw invalid();
  values.push(line.slice(at));
  return values;
}

export function parseGitStatus(text, { includeFiles = true, mergeParents = [] } = {}) {
  const branch = Object.create(null), files = [], entries = [];
  let conflicts = 0, at = 0;
  while (at < text.length) {
    const end = text.indexOf('\0', at);
    if (end <= at) throw invalid();
    const line = text.slice(at, end);
    at = end + 1;
    if (line.startsWith('# ')) {
      const match = /^# branch\.(oid|head|upstream|ab) (.+)$/s.exec(line);
      if (match) branch[match[1]] = match[2];
      continue;
    }
    if (line.startsWith('? ') && line.length > 2) {
      if (includeFiles) files.push({ index: '?', worktree: '?', path: line.slice(2), ...(line.endsWith('/') ? { directory: true } : {}) });
      continue;
    }
    const unmerged = line.startsWith('u ');
    if (!unmerged && !line.startsWith('1 ')) throw invalid();
    const row = fields(line, unmerged ? 10 : 8);
    const xy = row[1].replaceAll('.', ' '), path = row.at(-1);
    if (xy.length !== 2) throw invalid();
    const index = xy[0], worktree = xy[1];
    // Exclude the working copy's mode, dirt and untracked paths so edits
    // outside the staged version never invalidate the review.
    if (unmerged) {
      conflicts++;
      entries.push(JSON.stringify(['u', xy, row[3], row[4], row[5], row[7], row[8], row[9], path]));
    } else if (index !== ' ') {
      entries.push(indexEntry(index, row[3], row[4], row[6], row[7], path));
    }
    if (includeFiles) files.push({ index, worktree, path, ...(unmerged ? { conflicted: true } : {}) });
  }
  if (!branch.head || !branch.oid || !/^(?:\(initial\)|[a-f0-9]{40}|[a-f0-9]{64})$/.test(branch.oid)) throw invalid();
  const head = branch.oid === '(initial)' ? null : branch.oid;
  const snapshot = indexDigest(branch.head, head, mergeParents, entries);
  return { repository: true, branch: branchLabel(branch), head, files, conflicts, snapshot, mergeParents };
}

// Status and staged diff may order paths differently (e.g. diff.orderFile).
// The same staged changes must produce the same review in both commands.
function indexEntry(index, before, after, base, staged, path) {
  return JSON.stringify(['1', index, before, after, base, staged, path]);
}

export function indexDigest(branch, head, mergeParents, entries) {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort()) hash.update(entry);
  return hash.update(JSON.stringify([branch, head, mergeParents])).digest('hex');
}

// --raw --no-abbrev -z. Encode renames as delete + add, like status
// --no-renames. A copy leaves its source unchanged.
export function parseRawIndex(raw) {
  const entries = new Map();
  let at = 0, conflicts = 0;
  const next = () => {
    const end = raw.indexOf('\0', at);
    if (end <= at) throw invalid();
    const part = raw.slice(at, end);
    at = end + 1;
    return part;
  };
  const put = (path, code, before, after, base, staged) => {
    if (entries.has(path)) throw invalid();
    entries.set(path, indexEntry(code, before, after, base, staged, path));
  };
  while (at < raw.length) {
    const header = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([ADMTU]|[RC]\d{1,3})$/.exec(next());
    if (!header || header[3].length !== header[4].length) throw invalid();
    const [, before, after, base, staged, status] = header;
    const code = status[0], path = next();
    if (code === 'U') conflicts++;
    if (code === 'R' || code === 'C') {
      const blank = '0'.repeat(base.length);
      if (code === 'R') put(path, 'D', before, '000000', base, blank);
      put(next(), 'A', '000000', after, blank, staged);
    } else put(path, code, before, after, base, staged);
  }
  return { entries, conflicts };
}
