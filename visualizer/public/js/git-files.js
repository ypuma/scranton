const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const escapeControls = value => String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
  ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

// Preserve the literal path for Git. Quote significant whitespace, slashes
// and controls on screen, so two different names remain distinguishable.
export function gitPath(path) {
  const quoted = JSON.stringify(path);
  const shown = escapeControls(quoted);
  return path.trim() === path && quoted === '"' + path + '"' && shown === quoted ? path : shown;
}

export const gitText = value => escapeControls(String(value ?? '').replaceAll('\r\n', '\n'));
export const filePage = 50;

export function gitGroups(files, filter, visible) {
  const group = () => ({ count: 0, matched: 0, rows: [] });
  const result = { staged: group(), unstaged: group(), conflicts: group() };
  const query = filter.trim().normalize().toLowerCase();
  function add(name, file) {
    const section = result[name];
    section.count++;
    if (query && !file.path.normalize().toLowerCase().includes(query)) return;
    if (++section.matched > (visible[name] ?? filePage)) return;
    section.rows.push(file);
  }
  for (const file of files) {
    if (file.conflicted || conflicts.has(file.index + file.worktree)) {
      add('conflicts', file);
      continue;
    }
    if (![' ', '?'].includes(file.index)) add('staged', file);
    if (file.worktree !== ' ') add('unstaged', file);
  }
  return result;
}
