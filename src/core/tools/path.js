import fs from 'node:fs';
import path from 'node:path';
import { marker } from '../sandbox-native/roots.js';
import { insideStateRoot, protectedPath } from '../access.js';

const fold = (s) => ['win32', 'darwin'].includes(process.platform) ? s.toLowerCase() : s;
const inside = (root, file) => { const rel = path.relative(fold(root), fold(file)); return !rel || rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };

function authorizedPath(root, input = '.', { mutation = false, extraRoots, protectedRoots, home } = {}) {
  const ctx = typeof root === 'object' && root !== null ? root : { extraRoots, protectedRoots, home };
  root = ctx.root ?? root;
  if (ctx.extraRoots?.length && ctx.home && typeof input === 'string' && /^~(?:[\\/]|$)/.test(input)) input = ctx.home + input.slice(1);
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Tool root must be an absolute directory');
  if (typeof input !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(input) || /^~/.test(input) || /^[\\/]{2}/.test(input) || process.platform === 'win32' && /^[a-z]:[^\\/]/i.test(input)) throw new Error(`Unsafe path: ${JSON.stringify(input)}`);
  const normalized = input.replaceAll('\\', '/');
  if (process.platform !== 'win32' && /^[a-z]:\//i.test(normalized)) throw new Error(`Path escapes tool root: ${input}`);
  const parts = normalized.replace(/^[a-z]:\//i, '').split('/').filter(Boolean);
  if (process.platform === 'win32' && parts.some((part) => part !== '.' && part !== '..' && (/[. ]$/.test(part) || part.includes(':') || /^(?:con|conin\$|conout\$|clock\$|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part)))) throw new Error(`Unsafe path component: ${input}`);
  if (mutation && parts.some((part) => part.toLowerCase() === '.git')) throw new Error('Writing paths containing .git is not allowed');
  if (mutation && parts.some(part => part.toLowerCase() === marker)) throw new Error('The sandbox ownership marker is reserved.');
  const base = path.resolve(root);
  const full = path.resolve(base, normalized);
  if (!inside(base, full)) {
    if (mutation && insideStateRoot(full, ctx.protectedRoots)) throw Error('Writing Scranton state is not allowed');
    const category = protectedPath(full, ctx.protectedRoots);
    if (!ctx.extraRoots?.some(grant => inside(grant.path, full) && (!mutation || grant.mode === 'write') && (!category || grant.protected === category))) throw new Error(`Path escapes tool root: ${input}`);
  }
  return full;
}

export function resolveToolPath(root, input, options) {
  return checkedPath(authorizedPath(root, input, options));
}

// Directory search visits many existing entries. An exact native realpath
// already resolves every component. Keep the full walk for missing paths,
// aliases, Windows reparse points and all mutations.
export function existingEntry(ctx, input) {
  const full = authorizedPath(ctx, input);
  const stat = fs.lstatSync(full);
  if (process.platform === 'win32' || stat.isSymbolicLink() || fs.realpathSync.native(full) !== full) checkedPath(full);
  return stat;
}

function checkedPath(full) {
  // Reject reparse points, including ancestors of root. Only the two OS aliases are exempt.
  let current = path.parse(full).root;
  for (const part of path.relative(current, full).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (process.platform === 'darwin' && ['/var', '/tmp'].includes(current) && stat.isSymbolicLink()) {
      const target = `/private${current}`;
      if (path.resolve(path.dirname(current), fs.readlinkSync(current)) !== target || fs.realpathSync.native(current) !== target) throw new Error(`Link/reparse path rejected: ${current}`);
      resolveToolPath(target);
      current = target;
      continue;
    }
    if (stat.isSymbolicLink() || fold(fs.realpathSync.native(current)) !== fold(path.resolve(current))) throw new Error(`Link/reparse path rejected: ${current}`);
  }
  return full;
}

export const relativePath = (base, full) => path.relative(base, full).split(path.sep).join('/');

// Compare the opened revision with the path we intend to use. Access time
// can change on read, so it is intentionally excluded.
export const sameRevision = (before, after) => !!before && !!after && after.isFile()
  && after.dev === before.dev && after.ino === before.ino && after.mode === before.mode
  && after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;

export const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
