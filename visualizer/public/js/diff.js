// A single unified-diff model for Details and the file inspector. Never write back the display text.
const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const META_RE = /^(index |old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/;

// -> [{ kind, text }]; kind: file | meta | hunk | add | del | ctx | note. Hunk headers say how many lines follow,
// so a removed line "--- x" inside a hunk is a removal, not a file header.
export function classifyDiff(text) {
  const lines = (typeof text === 'string' ? text : '').replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const out = [];
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('+')) { newLeft -= 1; out.push({ kind: 'add', text: line }); continue; }
      if (line.startsWith('-')) { oldLeft -= 1; out.push({ kind: 'del', text: line }); continue; }
      if (line.startsWith(' ') || line === '') { oldLeft -= 1; newLeft -= 1; out.push({ kind: 'ctx', text: line }); continue; }
      if (line.startsWith('\\')) { out.push({ kind: 'note', text: line }); continue; }
      oldLeft = 0;
      newLeft = 0;
    }
    const h = HUNK_RE.exec(line);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      newLeft = h[2] === undefined ? 1 : Number(h[2]);
      out.push({ kind: 'hunk', text: line });
    } else if (line.startsWith('diff --git ')) out.push({ kind: 'file', text: line });
    else if (line.startsWith('--- ') || line.startsWith('+++ ') || META_RE.test(line)) out.push({ kind: 'meta', text: line });
    else if (line.startsWith('\\')) out.push({ kind: 'note', text: line });
    else out.push({ kind: 'ctx', text: line });
  }
  return out;
}

// With quotePath, Git quotes the *bytes* of UTF-8 paths, including octal escapes.
function unquote(path) {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const decoder = new TextDecoder();
  const escapes = { t: '\t', n: '\n', r: '\r', f: '\f', b: '\b', v: '\v', a: '\x07', '"': '"', '\\': '\\' };
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abfnrtv"\\]/g, raw => raw.length === 2 ? escapes[raw[1]]
    : decoder.decode(Uint8Array.from(raw.match(/[0-7]{3}/g), octal => Number.parseInt(octal, 8))));
}

function diffPath(line) {
  const pair = line.slice('diff --git '.length);
  // A file name can itself contain " b/". Unchanged names have two identical halves.
  const half = (pair.length - 1) / 2;
  if (Number.isInteger(half) && pair.slice(half, half + 3) === ' b/' && pair.slice(2, half) === pair.slice(half + 3)) {
    return pair.slice(2, half);
  }
  const match = / (b\/.*|"b\/.*")$/.exec(pair);
  return match ? unquote(match[1]).slice(2) : pair;
}

function groups(lines) {
  const files = [];
  let cur;
  for (const [index, l] of lines.entries()) {
    if (l.kind === 'file') {
      cur = { path: diffPath(l.text), action: 'M', added: 0, removed: 0, start: index, hunks: [], binary: false };
      files.push(cur);
    } else if (!cur) continue;
    else if (l.kind === 'meta') {
      if (l.text.startsWith('new file mode')) cur.action = 'A';
      else if (l.text.startsWith('deleted file mode')) cur.action = 'D';
      else if (l.text.startsWith('Binary files ')) cur.binary = true;
      else if (/^(rename|copy) to /.test(l.text)) {
        cur.action = l.text.startsWith('rename') ? 'R' : 'C';
        cur.path = unquote(l.text.replace(/^(rename|copy) to /, ''));
      }
    } else if (l.kind === 'hunk') cur.hunks.push(index);
    else if (l.kind === 'add') cur.added++;
    else if (l.kind === 'del') cur.removed++;
  }
  return files;
}

const summary = ({ path, action, added, removed }) => ({ path, action, added, removed });
export const diffFiles = lines => groups(lines).map(summary);

export function indexDiff(text) {
  const lines = classifyDiff(text);
  const files = groups(lines);
  const stats = files.map(summary);
  if (lines.length && files[0]?.start !== 0) {
    files.unshift({ path: 'Patch', action: '', added: 0, removed: 0, start: 0, hunks: [], binary: false, unnamed: true });
  }
  // Slice the original text only when copying. Preserve CRLF, missing final
  // newlines and every byte of the file header, even on a very large patch.
  let start = 0, at = 0;
  let added = 0, removed = 0;
  for (const [i, file] of files.entries()) {
    file.end = files[i + 1]?.start ?? lines.length;
    file.from = start;
    for (; at < file.end; at++) {
      const next = text.indexOf('\n', start);
      start = next < 0 ? text.length : next + 1;
    }
    file.to = start;
    added += file.added;
    removed += file.removed;
  }
  return { text, count: lines.length, lines, files, stats, added, removed };
}

// Reuse the same parse on a poll that changes a status but not the patch.
const cache = new WeakMap();
export function diffOf(artifact) {
  if (!artifact?.content) return null;
  let model = cache.get(artifact);
  if (!model || model.text !== artifact.content) {
    model = indexDiff(artifact.content);
    cache.set(artifact, model);
  }
  return model;
}

export function previewLines(index, file, offset, count) {
  const start = file.start + offset, end = Math.min(file.end, start + count);
  const anchor = file.hunks.findLast(line => line <= start);
  let before, after;
  const result = [];
  for (let i = anchor ?? start; i < end; i++) {
    const { kind, text } = index.lines[i];
    if (kind === 'hunk') {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
      [before, after] = [Number(match[1]), Number(match[2])];
    }
    const a = before !== undefined && (kind === 'del' || kind === 'ctx') ? before++ : null;
    const b = after !== undefined && (kind === 'add' || kind === 'ctx') ? after++ : null;
    if (i >= start) result.push({ kind, text, before: a, after: b });
  }
  return result;
}

const ACTION = { A: 'added', R: 'renamed', C: 'copied', M: 'modified', D: 'deleted', create: 'added', modify: 'modified', delete: 'deleted', added: 'added', modified: 'modified', deleted: 'deleted' };
export const actionLabel = (a) => ACTION[a] ?? (a || 'changed');
