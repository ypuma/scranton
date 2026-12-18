import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { marker } from '../sandbox-native/roots.js';
import { existingEntry, relativePath, resolveToolPath } from './path.js';
import { limitsFor, listOutput } from './truncate.js';
import { compare, findResults, grepResults, unsafeName } from './search-results.js';
import { workerGlob } from './glob.js';
import { externalFind, externalGrep } from './search-external.js';

const within = (base, file) => {
  const relative = relativePath(base, file);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
};

function scopeFor(tool, args, ctx) {
  const target = resolveToolPath(ctx, args.path || '.');
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory()) {
    if (tool !== 'grep' || !stat.isFile()) throw Error(tool + ' expects ' + (tool === 'grep' ? 'a regular file or directory' : 'a directory'));
    return { base: path.dirname(target), cwd: path.dirname(target), file: target, input: './' + path.basename(target), ignore: [] };
  }
  const roots = [ctx.root, ...(ctx.extraRoots ?? []).map(g => g.path)];
  const root = roots.filter(root => within(root, target)).sort((a, b) => b.length - a.length)[0];
  const scope = { base: target, cwd: target, input: '.', ignore: [], parents: [] };
  if (args.glob) scope.glob = {
    negative: args.glob.startsWith('!'),
    pattern: args.glob.replace(/^!/, '').replace(/^(?:\.\/)+/, ''),
  };
  // Never inherit exclusions from outside the chosen root. One ancestor can
  // be passed as the helper cwd. Multiple bases need scoped rule matching.
  for (let dir = target; ; dir = path.dirname(dir)) {
    if (dir !== target) scope.parents.unshift(dir);
    for (const name of ['.gitignore', '.ignore', tool === 'grep' ? '.rgignore' : '.fdignore']) {
      const file = path.join(dir, name);
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isFile() || info.size > 1024 * 1024) { scope.walk = true; continue; }
      if (dir === target) continue;
      if (scope.cwd !== target && scope.cwd !== dir) scope.walk = true;
      scope.cwd = dir;
      scope.input = './' + relativePath(dir, target);
      scope.ignore.push('--ignore-file', './' + name);
    }
    if (!root || path.resolve(root) === dir || !within(root, path.dirname(dir)) || dir === path.dirname(dir)) break;
  }
  return scope;
}

export async function grep(args, ctx) {
  const scope = scopeFor('grep', args, ctx);
  if (!ctx.binaries?.rg || scope.walk) return fallbackSearch('grep', args, ctx, scope);
  return externalGrep(args, ctx, scope, grepResults(args, ctx));
}

export async function find(args, ctx) {
  const scope = scopeFor('find', args, ctx);
  if (!ctx.binaries?.fd || scope.walk || workerGlob(args.pattern)) return fallbackSearch('find', args, ctx, scope);
  return externalFind(args, ctx, scope, findResults(args, ctx, scope.base));
}

export async function ls(args, ctx) {
  const base = resolveToolPath(ctx, args.path || '.');
  const limit = args.limit ?? 500;
  const capacity = Math.min(limit, limitsFor(ctx).maxLines) + 1;
  const entries = await fs.promises.readdir(base, { withFileTypes: true });
  entries.sort((a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase()) || compare(a.name, b.name));
  const lines = [];
  for (const entry of entries) {
    ctx.signal?.throwIfAborted();
    if (entry.name.toLowerCase() === marker || unsafeName(entry.name) || entry.isSymbolicLink()) continue;
    try { existingEntry(ctx, path.join(base, entry.name)); } catch { continue; }
    lines.push(entry.name + (entry.isDirectory() ? '/' : ''));
    if (lines.length === capacity) break;
  }
  return listOutput(lines, ctx, { limit, noun: 'entries', empty: '(empty directory)' });
}

function fallbackSearch(tool, args, ctx, scope) {
  const timeout = limitsFor(ctx).grepTimeoutMs;
  return new Promise((resolve, reject) => {
    ctx.signal?.throwIfAborted();
    const { root, limits, extraRoots, protectedRoots, home } = ctx;
    const worker = new Worker(new URL('./search-worker.js', import.meta.url), {
      workerData: { tool, args, scope, ctx: { root, limits, extraRoots, protectedRoots, home } },
    });
    let settled = false, partial;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', abort);
      worker.terminate().then(() => error ? reject(error) : resolve(result), reject);
    };
    const abort = () => finish(Error('Operation aborted'));
    const timer = setTimeout(() => {
      const reason = 'Native ' + tool + ' timed out after ' + timeout + ' ms. Narrow the path or simplify the pattern.';
      if (!partial) return finish(Error(reason));
      partial.content += '\n\n[Search incomplete. ' + reason + ']';
      partial.isError = partial.details.truncated = partial.details.incomplete = true;
      finish(null, partial);
    }, timeout);
    worker.on('message', message => {
      if (message.partial) partial = message.partial;
      else finish(message.error ? Error(message.error) : null, message.result);
    });
    worker.once('error', error => finish(error));
    worker.once('exit', code => finish(Error('Native ' + tool + ' worker exited with code ' + code)));
    ctx.signal?.addEventListener('abort', abort, { once: true });
    if (ctx.signal?.aborted) abort();
  });
}
