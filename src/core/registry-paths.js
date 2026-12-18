import fs from 'node:fs';
import path from 'node:path';

export const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function validateId(id) {
  if (typeof id !== 'string' || !ID.test(id) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)) throw Object.assign(Error('Invalid ID'), { status: 400 });
  return id;
}

export const key = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
export const within = (p, root) => key(p) === key(root) || key(p).startsWith(key(root) + path.sep);
export function canonical(p) {
  if (fs.existsSync(p)) return fs.realpathSync.native(p);
  const parent = path.dirname(p);
  return parent === p ? p : path.join(canonical(parent), path.basename(p));
}

// A registered drive can disappear or be reconnected at a different
// physical location. Protect both the saved and current path.
export function workspacePaths(projects) {
  const paths = new Set();
  for (const { workspace } of projects) {
    paths.add(workspace);
    paths.add(canonical(workspace));
  }
  return [...paths];
}
