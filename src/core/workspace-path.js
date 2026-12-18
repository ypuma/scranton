import fs from 'node:fs';
import path from 'node:path';

export const inside = (root, file) => { const rel = path.relative(root, file); return rel === '' || !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); };

// Classify a recorded location for display and retention. Never use a
// filename to authorize a write. Undo verifies the exact path with the registry.
export function sampleLocation(workspace, runId) {
  if (typeof workspace !== 'string' || path.basename(workspace) !== 'demo-' + runId) return false;
  const parts = workspace.split(path.sep);
  return parts.at(-5) === 'projects' && parts.at(-3) === 'chats';
}

export function safePath(root, relative = '', { platform = process.platform, fs: hostFs = fs, path: hostPath = path } = {}) {
  const fs = hostFs, path = hostPath;
  const parts = relative ? relative.split('/') : [];
  if (parts.some((p) => !p || p === '.' || p === '..' || /[\\:\x00]/.test(p) || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error(`Unsafe path: ${relative}`);
  const full = path.resolve(root, ...parts);
  if (!inside(root, full)) throw new Error(`Path escapes workspace: ${relative}`);
  let current = path.parse(root).root;
  for (const component of path.relative(current, full).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let st;
    // POSIX reports ENOTDIR below a regular file; nothing beneath it exists yet.
    try { st = fs.lstatSync(current); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue; throw err; }
    if (platform === 'darwin' && (current === '/var' || current === '/tmp') && st.isSymbolicLink()) {
      const target = `/private${current}`;
      if (path.resolve(path.dirname(current), fs.readlinkSync(current)) !== target || fs.realpathSync.native(current) !== target) throw new Error(`Link/reparse path rejected: ${current}`);
      // Check the canonical ancestors too; only the OS alias itself is exempt.
      current = safePath(target, '', { platform, fs, path });
      continue;
    }
    if (st.isSymbolicLink() || fs.realpathSync.native(current).toLowerCase() !== path.resolve(current).toLowerCase()) throw new Error(`Link/reparse path rejected: ${current}`);
  }
  return full;
}
