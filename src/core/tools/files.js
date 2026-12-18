import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFlags, resolveToolPath, sameRevision } from './path.js';
import { conflict, revisionId, snapshot, targetInfo } from './file-revision.js';
import { fileKey, overwriteGuard } from './file-observations.js';
export { fileKey } from './file-observations.js';
export { read } from './read.js';

const queues = new Map();
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const lf = (text) => text.replace(/\r\n?/g, '\n');
const aborted = (ctx) => { if (ctx.signal?.aborted) throw new Error('Operation aborted'); };

async function mutation(file, operation) {
  const key = fileKey(file);
  const task = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
  queues.set(key, task);
  try { return await task; } finally { if (queues.get(key) === task) queues.delete(key); }
}

const flush = fd => new Promise((resolve, reject) => fs.fsync(fd, error => error ? reject(error) : resolve()));
const stagePath = (file, intent) => intent && !intent.shortName
  ? file + '.' + intent.nonce + '.tmp'
  : path.join(path.dirname(file), '.scranton-' + (intent?.nonce ?? randomUUID()) + '.tmp');

async function flushParent(parent) {
  if (process.platform === 'win32') return true;
  try {
    const fd = fs.openSync(parent, readFlags);
    try { await flush(fd); } finally { fs.closeSync(fd); }
    return true;
  } catch { return false; }
}

async function atomic(file, content, ctx, input, original) {
  aborted(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  resolveToolPath(ctx, input, { mutation: true });
  const parent = fs.realpathSync.native(path.dirname(file));
  // Authorize the actual destination, without requiring sibling access for an exact-file grant.
  const destination = resolveToolPath(ctx, path.join(parent, path.basename(file)), { mutation: true });
  const identity = fs.statSync(parent);
  const validateParent = () => {
    resolveToolPath(ctx, input, { mutation: true });
    const real = fs.realpathSync.native(path.dirname(file));
    const stat = fs.statSync(real);
    if (real !== parent || stat.dev !== identity.dev || stat.ino !== identity.ino) throw new Error('Write parent directory changed');
  };
  const temp = stagePath(destination, ctx.mutationIntent);
  let staged;
  const ours = () => sameRevision(staged, fs.lstatSync(temp, { throwIfNoEntry: false }));
  try {
    const mode = original.stat ? original.stat.mode & 0o7777 : undefined;
    const fd = fs.openSync(temp, 'wx', mode ?? 0o666);
    try {
      fs.writeFileSync(fd, content);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      staged = fs.fstatSync(fd);
      await flush(fd);
    } finally {
      try { staged ??= fs.fstatSync(fd); } finally { fs.closeSync(fd); }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        aborted(ctx);
        validateParent();
        if (original.stat) {
          const latest = await snapshot(file, { signal: ctx.signal });
          if (latest.digest !== original.digest || !sameRevision(original.stat, latest.stat)) return null;
        }
        // No yield between the final path and identity checks and rename.
        aborted(ctx);
        validateParent();
        const now = fs.lstatSync(file, { throwIfNoEntry: false });
        if ((original.stat ? !sameRevision(original.stat, now) : now) || !ours()) return null;
        fs.renameSync(temp, destination);
        staged = null;
        return await flushParent(parent) ? {} : { directorySyncFailed: true };
      }
      catch (error) {
        if (attempt >= 12 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        await delay(15, undefined, { signal: ctx.signal });
      }
    }
  } finally {
    // Do not follow a swapped parent during cleanup either.
    if (staged) try { validateParent(); if (ours()) fs.unlinkSync(temp); } catch {}
  }
}

// Name the likely cause so the model's next attempt succeeds instead of repeating the same oldText.
// Matching stays exact: an automatic repair could misread legitimate escapes in code.
function notFoundHint(base, old) {
  if (/\\[nt]/.test(old)) {
    const decoded = old.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    if (decoded !== old && base.includes(decoded)) return ' Your oldText contains literal \\n or \\t escape sequences where the file has real line breaks or tabs; send real newlines and tabs.';
  }
  const first = old.split('\n').map((l) => l.trim()).find(Boolean);
  if (!first) return '';
  const lines = base.split('\n');
  let at = lines.findIndex((l) => l.trim() === first);
  if (at < 0) at = lines.findIndex((l) => l.includes(first));
  if (at < 0) return '';
  const shown = lines[at].length > 160 ? `${lines[at].slice(0, 157)}...` : lines[at];
  const lead = old.split('\n').find((l) => l.trim());
  const whitespace = lines[at].trim() === first && lines[at] !== lead ? ' (only its leading or trailing whitespace differs)' : '';
  return ` Its first line resembles line ${at + 1}${whitespace}: ${JSON.stringify(shown)}; read the file again around there and copy the text exactly.`;
}

function applyEdits(buffer, args) {
  if (!isUtf8(buffer)) throw new Error('Cannot safely edit a non-UTF-8 file. Nothing was changed.');
  if (buffer.includes(0)) throw new Error('Cannot safely edit a binary file. Nothing was changed.');
  const raw = buffer.toString('utf8');
  const bom = raw.startsWith('\ufeff') ? '\ufeff' : '';
  const original = raw.slice(bom.length), base = lf(original);
  const replacements = args.edits.map(({ oldText, newText }, editIndex) => {
    const old = lf(oldText);
    const multiple = args.edits.length > 1;
    const start = base.indexOf(old);
    if (start < 0) throw new Error((multiple ? `Could not find edits[${editIndex}] in ${args.path}. The oldText must match exactly including all whitespace and newlines.` : `Could not find the exact text in ${args.path}. The old text must match exactly including all whitespace and newlines.`) + notFoundHint(base, old));
    let occurrences = 0;
    for (let at = base.indexOf(old); at >= 0; at = base.indexOf(old, at + 1)) occurrences++;
    if (occurrences > 1) throw new Error(multiple ? `Found ${occurrences} occurrences of edits[${editIndex}] in ${args.path}. Each oldText must be unique. Please provide more context to make it unique.` : `Found ${occurrences} occurrences of the text in ${args.path}. The text must be unique. Please provide more context to make it unique.`);
    return { start, end: start + old.length, text: lf(newText), editIndex };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < replacements.length; i++) {
    const prev = replacements[i - 1], curr = replacements[i];
    if (prev.end > curr.start) throw new Error(`edits[${prev.editIndex}] and edits[${curr.editIndex}] overlap in ${args.path}. Merge them into one edit or target disjoint regions.`);
  }
  // Each CRLF removes one character in the normalized view. Scan only to the
  // sorted replacement boundaries instead of retaining a map for every character.
  let extra = 0, crlf = original.indexOf('\r\n'), cursor = 0;
  const position = index => {
    while (crlf !== -1 && crlf < index + extra) {
      extra++;
      crlf = original.indexOf('\r\n', crlf + 2);
    }
    return index + extra;
  };
  const pieces = [bom];
  const fallback = /\r\n|\r|\n/.exec(original)?.[0] ?? '\n';
  for (const item of replacements) {
    const start = position(item.start), end = position(item.end);
    const lineEnd = /\r\n|\r|\n/.exec(original.slice(start))?.[0] ?? fallback;
    pieces.push(original.slice(cursor, start), item.text.replaceAll('\n', lineEnd));
    cursor = end;
  }
  const content = pieces.join('') + original.slice(cursor);
  if (content === raw) throw new Error(args.edits.length > 1 ? `No changes made to ${args.path}. The replacements produced identical content.` : `No changes made to ${args.path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`);
  return content;
}

export async function reviewTarget(name, args, ctx) {
  try {
    const file = resolveToolPath(ctx, args.path, { mutation: true });
    const stat = targetInfo(file);
    if (name === 'edit' && !stat) return { error: 'Could not edit file: ' + args.path + '. Error code: ENOENT.' };
    // Read contents only when the agent could inspect them without asking.
    if (ctx.canRead) {
      const plan = await inspectMutation(name, args, ctx);
      if (plan.error) return plan;
      const { revision, ...reviewPlan } = plan;
      return { reviewed: revision, reviewPlan };
    }
    const guard = name === 'write' && overwriteGuard(ctx, file, args, stat);
    if (guard) return guard;
    return { reviewed: revisionId(stat) };
  } catch (error) { return { error: error.message }; }
}

function nextContent(name, args, current) {
  if (name === 'write') return args.content;
  if (!current) throw new Error(`Could not edit file: ${args.path}. Error code: ENOENT.`);
  return applyEdits(current, args);
}

// Persist identities, never a copy of the user's old file or the generated replacement.
async function inspectMutation(name, args, ctx) {
  let captured = false;
  try {
    aborted(ctx);
    const file = resolveToolPath(ctx, args.path, { mutation: true });
    if (ctx.reviewPlan) {
      // Retain the reviewed digests. A coarse clock can miss a concurrent save.
      if (ctx.reviewPlan.file !== file || revisionId(targetInfo(file)) !== ctx.reviewed) {
        return { error: 'File revision changed during approval.', conflict: true };
      }
      return { ...ctx.reviewPlan, revision: ctx.reviewed };
    }
    const original = await snapshot(file, { content: name === 'edit', signal: ctx.signal, reviewed: ctx.reviewed });
    captured = true;
    const before = original.digest;
    const guard = name === 'write' && overwriteGuard(ctx, file, args, original.stat, before);
    if (guard) return guard;
    const after = hash(nextContent(name, args, original.data));
    return { file, before, after, revision: revisionId(original.stat) };
  } catch (error) {
    if (!captured && ctx.reviewed !== undefined && !ctx.signal?.aborted) {
      return { error: 'File revision changed or could not be verified after approval.', conflict: true };
    }
    return { error: error.message, ...(error.code === 'REVISION_CHANGED' && { conflict: true }) };
  }
}

export async function planMutation(name, args, ctx) {
  const plan = await inspectMutation(name, args, ctx);
  return plan.error ? plan : { ...plan, nonce: randomUUID(), shortName: true };
}

async function removeStaged(file, intent, ctx) {
  const temp = stagePath(file, intent);
  const stat = fs.lstatSync(temp, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isFile() || temp === file) return false;
  const staged = await snapshot(temp, { signal: ctx.signal });
  if (staged.digest !== intent.after) return false;
  resolveToolPath(ctx, file, { mutation: true });
  if (!sameRevision(stat, fs.lstatSync(temp, { throwIfNoEntry: false }))) return false;
  fs.unlinkSync(temp);
  return true;
}

function currentTarget(name, file, intent, signal) {
  // A prepared overwrite needs no old text. When the metadata is stable,
  // reuse its expected hash. Atomic still checks the full bytes before rename.
  if (name === 'write' && intent?.revision && intent.before !== intent.after) {
    const stat = targetInfo(file);
    if (revisionId(stat) === intent.revision) return { stat, digest: intent.before };
  }
  return snapshot(file, { content: name === 'edit', signal });
}

async function change(name, args, ctx) {
  const file = resolveToolPath(ctx, args.path, { mutation: true });
  const result = await mutation(file, async () => {
    aborted(ctx);
    resolveToolPath(ctx, args.path, { mutation: true });
    const intent = ctx.mutationIntent;
    if (intent && (file !== intent.file || !/^[a-f0-9-]{36}$/.test(intent.nonce))) return conflict();
    if (intent && !await removeStaged(file, intent, ctx)) return conflict('Temporary file changed during recovery.');
    const original = await currentTarget(name, file, intent, ctx.signal);
    const before = original.digest;
    let after, saved;
    if (intent && before === intent.after) {
      // The rename committed before the workflow checkpoint.
      after = before;
    } else {
      if (intent && before !== intent.before) return conflict();
      const content = nextContent(name, args, original.data);
      after = hash(content);
      if (intent && after !== intent.after) return conflict();
      saved = await atomic(file, content, ctx, args.path, original);
      if (!saved) return conflict();
    }
    const message = name === 'write' ? 'Successfully wrote to ' + args.path : 'Successfully replaced ' + args.edits.length + ' block(s) in ' + args.path + '.';
    return { content: message, details: { ...saved, files: [{ path: file, before: intent ? intent.before : before, after }] } };
  }).catch(error => {
    if (error.code === 'REVISION_CHANGED') return conflict(error.message);
    throw error;
  });
  if (result.isError) return result;
  if (ctx.coverage && name === 'write' && result.details.files[0].before !== null) {
    const prior = ctx.reads?.get(fileKey(file));
    if (args.replaceUnread && typeof prior !== 'string') result.content += '. Replaced unread content by explicit request.';
  }
  if (result.details.directorySyncFailed) result.content += ' The rename committed but the directory flush was not confirmed.';
  // A notification failure cannot roll back a successful rename.
  try { await ctx.onWrite?.(file); }
  catch {
    result.details.notificationFailed = true;
    result.content += ' The write notification failed. Do not repeat this change.';
  }
  return result;
}

export const write = (args, ctx) => change('write', args, ctx);
export const edit = (args, ctx) => change('edit', args, ctx);
