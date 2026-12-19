import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withContextWriter } from './writer.js';
import { validateId } from '../projects.js';
import { canonicalDirectory, checkScopedPath } from './paths.js';
import { DEFAULT_BUDGET, LIMITS } from './limits.js';
import { tokens } from './tokens.js';
import { sameFileIdentity } from './file-identity.js';

const fail = (message) => { throw Object.assign(Error(message), { status: 400 }); };
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const closed = (value, keys) => object(value) && Reflect.ownKeys(value).every((key) => keys.includes(key));
const rule = (value) => closed(value, ['mode', 'value']) && Object.keys(value).length === 2 && Number.isInteger(value.value) &&
  (value.mode === 'percent' ? value.value >= LIMITS.percentMin && value.value <= LIMITS.percentMax : value.mode === 'tokens' && value.value >= LIMITS.tokensMin && value.value <= LIMITS.tokensMax);
const modelKey = (key) => key.isWellFormed() && key.length >= 1 && key.length <= 513 && !/[\s\x00-\x1f\x7f-\x9f]/u.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const models = (value, patch = false) => object(value) && Reflect.ownKeys(value).every((key) => typeof key === 'string' && modelKey(key) && (patch && value[key] === null || rule(value[key]))) && (patch || Object.keys(value).length <= LIMITS.overrides);
const defaults = () => ({ crossChat: true, budget: { ...DEFAULT_BUDGET }, models: {} });
export const notesRevision = (text) => createHash('sha256').update(text).digest('hex');
const conflict = () => { throw Object.assign(Error('Project context changed. Review the saved version.'), { status: 409 }); };
const validPatch = (v, expected = false) => closed(v, ['crossChat', 'budget', 'models']) && Object.keys(v).length &&
  (!Object.hasOwn(v, 'crossChat') || typeof v.crossChat === 'boolean') &&
  (!Object.hasOwn(v, 'budget') || (!expected && v.budget === null) || rule(v.budget)) &&
  (!Object.hasOwn(v, 'models') || models(v.models, true));

function checkExpected(patch, expected, saved) {
  if (expected === undefined) return;
  if (!validPatch(expected, true) ||
    Object.keys(patch).some((key) => !Object.hasOwn(expected, key)) ||
    Object.keys(patch.models ?? {}).some((id) => !Object.hasOwn(expected.models, id))) fail('Invalid context settings expectation');
  const same = (a, b) => a?.mode === b?.mode && a?.value === b?.value;
  if (Object.hasOwn(expected, 'crossChat') && expected.crossChat !== saved.crossChat) conflict();
  if (expected.budget && !same(expected.budget, saved.budget)) conflict();
  for (const [id, entry] of Object.entries(expected.models ?? {})) {
    if (!same(entry, Object.hasOwn(saved.models, id) ? saved.models[id] : null)) conflict();
  }
}

export function normalizeNotes(value) {
  if (typeof value !== 'string') fail('Expected notes text');
  const text = value.toWellFormed().replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (text.length > LIMITS.notes || Buffer.byteLength(text) > LIMITS.notesBytes) fail('Context notes limit exceeded');
  return text.trim() ? text : '';
}
const RETRY = Symbol('concurrent replacement');
export function createContextStore(dataDir, projectId, chatId, { retryReplacement = false } = {}) {
  validateId(projectId); if (chatId !== undefined) validateId(chatId);
  let root, rootError;
  try { root = canonicalDirectory(path.resolve(dataDir)); }
  catch (error) { rootError = Object.assign(Error(`Cannot resolve context data directory (${error.code ?? 'unknown error'})`), { status: 409 }); }
  const checkPath = (target, missing) => { if (rootError) throw rootError; return checkScopedPath(root, target, missing); };
  const project = root ? path.join(root, 'projects', projectId) : '', directory = root ? path.join(project, ...(chatId === undefined ? [] : ['chats', chatId]), 'context') : '';
  let failures = rootError ? 1 : 0;
  const invalid = () => { failures++; return null; };
  function read(name, max, raw = false) {
    if (rootError) return invalid();
    for (let attempt = 0; attempt < (retryReplacement ? 3 : 1); attempt++) {
      const result = snapshot(name, max, raw, attempt > 0);
      if (result !== RETRY) return result;
    }
    return invalid();
  }
  // Reject the whole snapshot on a race. A live consumer may start over
  // from the root, with the same checks and no bytes from the failed read.
  function snapshot(name, max, raw, retrying) {
    const file = path.join(directory, name); let fd;
    try {
      // Only a missing entry on the initial walk means no saved preference.
      if (!checkPath(file)) return retrying ? RETRY : null;
      const before = fs.lstatSync(file, { bigint: true });
      if (!before.isFile() || before.size > max) return invalid();
      // A lookup can resolve an inode just as a rename unlinks it.
      // Discard it before open. Never follow an extra hard link.
      if (before.nlink === 0n) return RETRY;
      if (before.nlink !== 1n) return invalid();
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!sameFileIdentity(stat, before)) return RETRY;
      if (stat.size > max) return invalid();
      const bytes = Buffer.alloc(max + 1); let size = 0, n;
      while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null))) size += n;
      if (size > max) return invalid();
      checkPath(file, false);
      const after = fs.lstatSync(file, { bigint: true }), opened = fs.fstatSync(fd, { bigint: true });
      if (!sameFileIdentity(after, stat) || !sameFileIdentity(opened, stat) || BigInt(size) !== stat.size) return RETRY;
      if (raw) return bytes.subarray(0, size);
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)), updatedAt: stat.mtime.toISOString() };
    } catch (error) {
      return error.code === 'ENOENT' ? RETRY : invalid();
    }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function unreadable(name, max, expected) {
    const problem = () => { throw Object.assign(Error('Unreadable context artifact ' + name + '. Check the project context files before saving.'), { status: 409 }); };
    if (expected !== undefined) problem();
    // An explicit unconditional CLI write can replace malformed data. Keep
    // the original bytes privately, only after a separate bounded safe read.
    const raw = read(name, max, true);
    if (!raw) problem();
    atomic(name + '.' + randomUUID() + '.invalid', raw, max);
  }
  function atomic(name, text, max) {
    if (rootError) throw rootError;
    if (Buffer.byteLength(text) > max) fail('Context storage limit exceeded');
    const target = path.join(directory, name), temporary = path.join(directory, `.${randomUUID()}.tmp`);
    const verify = () => {
      checkPath(target);
      try { const s = fs.lstatSync(target); if (!s.isFile() || s.nlink !== 1) throw Object.assign(Error('Unsafe context artifact'), { status: 409 }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    checkPath(directory); fs.mkdirSync(directory, { recursive: true }); checkPath(directory, false); verify();
    let fd;
    try {
      fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.writeFileSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      verify(); fs.renameSync(temporary, target);
    } finally { if (fd !== undefined) fs.closeSync(fd); if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  const json = (name, max = 1024) => { const r = read(name, max); if (!r) return null; try { return JSON.parse(r.text) ?? invalid(); } catch { return invalid(); } };
  function settings() {
    const s = json('settings.json', LIMITS.settingsBytes);
    if (s === null) return defaults();
    if (closed(s, ['v', 'crossChat']) && s.v === 1 && typeof s.crossChat === 'boolean') return { ...defaults(), crossChat: s.crossChat };
    if (closed(s, ['v', 'crossChat', 'budget', 'models']) && s.v === 2 && typeof s.crossChat === 'boolean' &&
      (!Object.hasOwn(s, 'budget') || rule(s.budget)) && (!Object.hasOwn(s, 'models') || models(s.models))) {
      return { crossChat: s.crossChat, budget: { ...(s.budget ?? DEFAULT_BUDGET) }, models: { ...(s.models ?? {}) } };
    }
    invalid(); return defaults();
  }
  function notes() {
    const r = read('notes.md', LIMITS.notesBytes);
    try { const text = r ? normalizeNotes(r.text) : ''; return { text, chars: text.length, tokens: tokens(text), limit: LIMITS.notes, updatedAt: r?.updatedAt ?? null }; }
    catch { invalid(); return { text: '', chars: 0, tokens: 0, limit: LIMITS.notes, updatedAt: null }; }
  }
  function state() { const s = json('state.json'); return { resetAt: s?.v === 1 && Object.keys(s).length === 2 && typeof s.resetAt === 'string' && Number.isFinite(Date.parse(s.resetAt)) ? new Date(s.resetAt).toISOString() : null }; }
  return { settings, notes, state, get degraded() { return failures > 0; },
    configure(value, expected) {
      if (!validPatch(value)) fail('Invalid context settings patch');
      return withContextWriter(directory, checkPath, () => {
        const before = failures, next = settings();
        checkExpected(value, expected, next);
        if (failures !== before) unreadable('settings.json', LIMITS.settingsBytes, expected);
        if (Object.hasOwn(value, 'crossChat')) next.crossChat = value.crossChat;
        if (Object.hasOwn(value, 'budget')) next.budget = { ...(value.budget ?? DEFAULT_BUDGET) };
        for (const [key, entry] of Object.entries(value.models ?? {})) {
          if (entry === null) delete next.models[key]; else next.models[key] = { ...entry };
        }
        if (Object.keys(next.models).length > LIMITS.overrides) fail('Context model override limit exceeded');
        atomic('settings.json', JSON.stringify({ v: 2, ...next }) + '\n', LIMITS.settingsBytes);
        return next;
      });
    },
    setNotes(value, expected) {
      const text = normalizeNotes(value);
      if (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) fail('Invalid notes revision');
      return withContextWriter(directory, checkPath, () => {
        const before = failures, previous = notes();
        if (failures !== before) unreadable('notes.md', LIMITS.notesBytes, expected);
        if (expected !== undefined && notesRevision(previous.text) !== expected) conflict();
        atomic('notes.md', text, LIMITS.notesBytes);
        return notes();
      });
    },
    setReset(resetAt) {
      if (resetAt !== null && (typeof resetAt !== 'string' || !Number.isFinite(Date.parse(resetAt)))) fail('Invalid context reset date');
      atomic('state.json', JSON.stringify({ v: 1, resetAt }) + '\n', 1024);
    }
  };
}
