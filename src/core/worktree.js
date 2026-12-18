import { projectChanges } from '../../visualizer/public/js/project-changes.js';
import { createOwnedDirectory } from './sandbox-native/index.js';
import { marker as ownershipMarker } from './sandbox-native/roots.js';
import { credential } from './sandbox-native/protected.js';
export { credential };
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { readRunLease } from './run-lease.js';
import { prepareRestorePoint } from './restore-points.js';
import { setImmediate } from 'node:timers/promises';
import { withWorkspaceLock } from './workspace-lock.js';
import { inside, safePath } from './workspace-path.js';

export { safePath, withWorkspaceLock };
const skipped = new Set([ownershipMarker, '.git', 'node_modules', '.scratch', '.pi', '.ssh', '.aws', '.azure', '.config', 'target', 'dist', 'build', 'out', '.next', 'coverage', '.enma', '.npmrc', '.netrc', '.git-credentials']);
export const excludedSnapshotName = (name) => skipped.has(name) || credential(name);
const same = (a, b) => a === b || !a && !b || Boolean(a && b && a.mode === b.mode && a.data.equals(b.data));

function changedPaths(before, after) {
  const paths = [];
  for (const [name, entry] of before) if (!same(entry, after.get(name))) paths.push(name);
  for (const name of after.keys()) if (!before.has(name)) paths.push(name);
  return paths.sort();
}
const id = (value) => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid worktree identifier'); return value; };

function readEntry(root, relative) {
  const file = safePath(root, relative);
  let st;
  try { st = fs.lstatSync(file); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; }
  if (!st.isFile() || st.nlink > 1) throw new Error(`Not an independent regular file: ${relative}`);
  return { data: fs.readFileSync(file), mode: st.mode & 0o111 ? '100755' : '100644', permissions: st.mode & 0o777 };
}

function writeEntry(root, name, entry, createdDirs, previous) {
  const file = safePath(root, name);
  if (!entry) { fs.unlinkSync(file); return; }
  const missing = [];
  for (let dir = path.dirname(file); dir !== root && !fs.existsSync(dir); dir = path.dirname(dir)) missing.unshift(dir);
  for (const dir of missing) { fs.mkdirSync(dir); createdDirs.push(dir); }
  safePath(root, name);
  const temp = path.join(path.dirname(file), `.scranton-${randomUUID()}.tmp`);
  const executable = entry.mode === '100755';
  const preserve = previous?.mode === entry.mode && process.platform !== 'win32';
  const mode = previous ? (previous.permissions & 0o666) | (executable ? 0o111 : 0)
    : entry.permissions ?? (executable ? 0o755 : 0o644);
  try {
    const fd = fs.openSync(temp, 'wx', preserve ? 0o600 : mode);
    try {
      fs.writeFileSync(fd, entry.data);
      // An edit that leaves Git's executable flag alone must preserve the workspace mode.
      if (preserve) fs.fchmodSync(fd, previous.permissions);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

const activeStorage = new Set();
const metadataPath = (storage) => path.join(storage, 'shadow', '.git', 'worktrees', 'w' + '0'.repeat(32));

export function resolveIsolationRoot({ hiveDir, platform = process.platform, env = process.env, homedir = os.homedir(), tmpdir = os.tmpdir() } = {}) {
  if (env.SCRANTON_ISOLATION_ROOT) return env.SCRANTON_ISOLATION_ROOT;
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(homedir, 'AppData', 'Local'), 'Scranton', 'iso');
  const local = path.join(hiveDir, 'isolation');
  if (Buffer.byteLength(metadataPath(path.join(local, '0'.repeat(32)))) <= 200) return local;
  const user = process.getuid?.() ?? createHash('sha256').update(homedir).digest('hex').slice(0, 16);
  return path.join(tmpdir, 'scranton-iso-' + user);
}

function canonicalRoot(root) {
  try { return fs.realpathSync.native(root); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return path.join(canonicalRoot(path.dirname(root)), path.basename(root));
  }
}

function privateRoot(root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.statSync(root);
  if (!stat.isDirectory() || process.getuid && stat.uid !== process.getuid()) throw new Error('Isolation root must be owned by the current user');
  if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
  safePath(root);
}

export function isolationRemovalTargets(hiveDir, location = hiveDir) {
  if (readRunLease(hiveDir)) throw new Error('Isolation storage is in use or requires recovery');
  if (!fs.lstatSync(path.join(location, 'isolation'), { throwIfNoEntry: false })) return [];
  const folder = safePath(path.resolve(location), 'isolation');
  const pointers = fs.realpathSync.native(folder);
  const root = canonicalRoot(path.resolve(resolveIsolationRoot({ hiveDir })));
  const targets = [];
  for (const name of fs.readdirSync(pointers)) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const file = safePath(pointers, name);
    const entry = fs.lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Invalid isolation pointer');
    const pointer = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pointer.v !== 1 || typeof pointer.runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(pointer.runId) || typeof pointer.storage !== 'string' || !path.isAbsolute(pointer.storage)) throw new Error('Invalid isolation pointer');
    const storage = path.resolve(pointer.storage);
    try { fs.lstatSync(storage); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
      targets.push({ source: file, directory: false });
      continue;
    }
    if (path.dirname(storage) !== root || path.basename(storage) !== name.slice(0, -5)) throw new Error(`Isolation pointer is outside the configured root: ${storage}`);
    safePath(root, path.basename(storage));
    const hiveLocal = root === pointers;
    if (typeof pointer.workspace !== 'string' || !path.isAbsolute(pointer.workspace) || inside(storage, path.dirname(pointers)) || inside(storage, pointer.workspace) || !hiveLocal && inside(pointer.workspace, storage)) throw new Error('Isolation pointer overlaps workspace or Hive');
    if (activeStorage.has(storage)) throw new Error('Isolation storage is in use');
    if (fs.existsSync(storage)) {
      let owner;
      try { owner = JSON.parse(fs.readFileSync(safePath(storage, '.scranton-isolation.json'), 'utf8')); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        // Older storage has only a pointer; require its run's durable Hive record.
        const stateFile = safePath(path.dirname(pointers), 'state.json');
        const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
        const archived = safePath(path.dirname(pointers), 'runs/' + pointer.runId + '/state.json');
        owner = state?.runId === pointer.runId ? state : fs.existsSync(archived) ? JSON.parse(fs.readFileSync(archived, 'utf8')) : null;
      }
      if (!owner || owner.runId !== pointer.runId || owner.workspace !== pointer.workspace || owner.storage && owner.storage !== storage || owner.hiveDir && owner.hiveDir !== path.resolve(hiveDir)) throw new Error('Isolation pointer run does not match storage');
      if (readRunLease(hiveDir)) throw new Error('Isolation storage is in use or requires recovery');
      const local = hiveLocal ? pointer.workspace : undefined;
      targets.push({ source: storage, directory: true, local });
      targets.push({ source: file, directory: false, local: pointer.workspace, requires: storage });
    }
  }
  return targets;
}

export function cleanupIsolationStorage(hiveDir) {
  const targets = isolationRemovalTargets(hiveDir);
  if (readRunLease(hiveDir)) throw new Error('Isolation storage is in use or requires recovery');
  let removed = 0;
  for (const { source, directory } of targets) {
    if (directory) {
      fs.rmSync(source, { recursive: true });
      removed++;
    } else fs.unlinkSync(source);
  }
  return removed;
}

// What a run integrated into its workspace, as a unified diff: from the snapshot the run started from (the root of
// refs/heads/integrated in its private repository) to what it integrated last. Read-only, and safe while the run
// is still going: it reads two commits and never the worktrees. null: the run kept no private repository (it ran
// without worktree isolation, or its storage was removed with its chat).
export async function readRunDiff({ hiveDir, runId, maxBytes = 1024 * 1024, timeoutMs = 15000 }) {
  const hive = path.resolve(hiveDir);
  id(runId);
  const pointers = safePath(hive, 'isolation');
  if (!fs.existsSync(pointers)) return null;
  const root = canonicalRoot(path.resolve(resolveIsolationRoot({ hiveDir: hive })));
  let storage = null;
  let createdAt = '';
  for (const name of fs.readdirSync(pointers)) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    let pointer;
    try { pointer = JSON.parse(fs.readFileSync(safePath(pointers, name), 'utf8')); } catch { continue; }
    if (pointer?.v !== 1 || pointer.runId !== runId || typeof pointer.storage !== 'string' || !path.isAbsolute(pointer.storage)) continue;
    const candidate = path.resolve(pointer.storage);
    // the same bounds the cleanup holds a pointer to: a directory of the isolation root, named like its pointer
    if (path.dirname(candidate) !== root || path.basename(candidate) !== name.slice(0, -5)) throw new Error(`Isolation pointer is outside the configured root: ${candidate}`);
    if (inside(candidate, hive) || typeof pointer.workspace === 'string' && inside(candidate, pointer.workspace)) throw new Error('Isolation pointer overlaps workspace or Hive');
    const at = typeof pointer.createdAt === 'string' ? pointer.createdAt : '';
    if (!storage || at >= createdAt) { storage = candidate; createdAt = at; }
  }
  if (!storage) return null;
  safePath(root, path.basename(storage));
  let owner;
  try { owner = JSON.parse(fs.readFileSync(safePath(storage, '.scranton-isolation.json'), 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (owner?.runId !== runId || owner.hiveDir && owner.hiveDir !== hive) throw new Error('Isolation pointer run does not match storage');
  const gitDir = safePath(storage, 'shadow/.git');
  if (!fs.existsSync(gitDir)) return null;
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const git = (args, maxBuffer) => new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.attributesFile=', `--git-dir=${gitDir}`, ...args], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      encoding: 'buffer', maxBuffer, timeout: timeoutMs, windowsHide: true,
    }, (error, stdout) => {
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ stdout: stdout.subarray(0, maxBuffer), truncated: true });
      else if (error) reject(error);
      else resolve({ stdout, truncated: false });
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
  let base;
  try { base = (await git(['rev-list', '--max-parents=0', 'refs/heads/integrated'], 64 * 1024)).stdout.toString('utf8').trim().split('\n')[0]; }
  catch { return null; }
  if (!/^[a-f0-9]{40,64}$/.test(base)) return null;
  // no external diff, text conversion or rename guessing: the bytes of the two snapshots, as plain hunks
  const { stdout, truncated } = await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, 'refs/heads/integrated', '--'], maxBytes);
  return { content: stdout.toString('utf8'), truncated };
}

export class WorktreeManager {
  constructor({ workspace, hiveDir, runId, recoverable = false }) {
    this.workspace = path.resolve(workspace);
    this.hiveDir = path.resolve(hiveDir);
    this.runId = id(runId);
    this.recoverable = recoverable;
    if (inside(this.hiveDir, this.workspace)) throw new Error('Hive must not contain the workspace');
    this.worktrees = new Map();
    this.snapshots = new Map();
    this.instructionWarnings = [];
    this.closed = false;
    this.queue = Promise.resolve();
  }

  git(args, input, extraEnv = {}, { gitDir = path.join(this.repo, '.git'), workTree = this.repo } = {}) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', '-C', this.repo, `--git-dir=${gitDir}`, `--work-tree=${workTree}`, ...args], {
        env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_AUTHOR_NAME: 'Scranton', GIT_AUTHOR_EMAIL: 'scranton@localhost', GIT_COMMITTER_NAME: 'Scranton', GIT_COMMITTER_EMAIL: 'scranton@localhost', ...extraEnv },
        encoding: 'buffer', maxBuffer: 128 * 1024 * 1024, windowsHide: true, signal: this.signal
      }, (error, stdout) => {
        if (error) reject(error); else resolve(stdout);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  assertReady() { if (!this.repo || this.closed) throw new Error('Worktree manager is not open'); }

  async init({ signal } = {}) {
    signal?.throwIfAborted();
    this.signal = signal;
    if (this.repo) throw new Error('Worktree manager already initialized');
    safePath(this.workspace);
    safePath(this.hiveDir);
    let root = resolveIsolationRoot({ hiveDir: this.hiveDir });
    if (!path.isAbsolute(root) || /[,\x00-\x1f\x7f]/.test(root)) throw new Error('SCRANTON_ISOLATION_ROOT must be an absolute path without commas or control characters');
    root = canonicalRoot(root);
    this.isolationRoot = root;
    const hiveLocal = !process.env.SCRANTON_ISOLATION_ROOT && process.platform !== 'win32' && root === path.join(this.hiveDir, 'isolation');
    if (!hiveLocal && (inside(this.workspace, root) || inside(root, this.workspace))) throw new Error('Isolation root must not overlap the workspace (integration target)');
    const token = randomUUID().replaceAll('-', '');
    const storage = path.join(root, token);
    // Git for Windows rejects GIT_DIR > 220 bytes; reserve space for lock suffixes.
    const metadata = metadataPath(storage);
    if (Buffer.byteLength(metadata) > 200) throw new Error('Isolation Git path is too long (' + Buffer.byteLength(metadata) + ' bytes; maximum 200): ' + metadata + '. Set SCRANTON_ISOLATION_ROOT to a shorter absolute directory before starting a run.');
    privateRoot(root);
    const pointers = path.join(this.hiveDir, 'isolation');
    fs.mkdirSync(pointers, { recursive: true, mode: 0o700 });
    this.pointerFile = safePath(pointers, token + '.json');
    const pointer = JSON.stringify({ v: 1, runId: this.runId, storage, workspace: this.workspace, hiveDir: this.hiveDir, createdAt: new Date().toISOString() });
    const temp = this.pointerFile + '.' + randomUUID() + '.tmp';
    let created = false;
    try {
      fs.writeFileSync(temp, pointer, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, this.pointerFile);
      fs.mkdirSync(storage, { mode: 0o700 });
      created = true;
      fs.writeFileSync(path.join(storage, '.scranton-isolation.json'), pointer, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (created) fs.rmSync(storage, { recursive: true, force: true });
      fs.rmSync(temp, { force: true });
      fs.rmSync(this.pointerFile, { force: true });
      throw err;
    }
    this.storage = storage;
    activeStorage.add(storage);
    this.repo = path.join(this.storage, 'shadow');
    fs.mkdirSync(this.repo);
    await this.git(['init', '--quiet']);
    this.initial = await this.collect(this.workspace, new Map(), { initial: true });
    this.integrated = new Map(this.initial);
    this.integratedRef = await this.commit(this.initial, null);
    await this.git(['update-ref', 'refs/heads/integrated', this.integratedRef]);
    signal?.throwIfAborted();
    this.signal = undefined;
    return this;
  }

  async collect(root, tracked = new Map(), { initial = false } = {}) {
    safePath(root);
    const entries = new Map();
    const ignoreRoot = path.join(this.storage, `ignore-${randomUUID()}`);
    fs.mkdirSync(ignoreRoot);
    const trackedDirs = new Set();
    for (const name of tracked.keys()) {
      const parts = name.split('/');
      while (parts.length > 1) { parts.pop(); trackedDirs.add(parts.join('/')); }
    }
    const walk = async (dir, prefix = '') => {
      this.signal?.throwIfAborted();
      const ignore = path.join(dir, '.gitignore');
      if (fs.existsSync(ignore)) {
        const entry = readEntry(root, prefix + '.gitignore');
        const destination = path.join(ignoreRoot, ...prefix.split('/').filter(Boolean), '.gitignore');
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, entry.data);
      }
      const candidates = fs.readdirSync(dir, { withFileTypes: true }).filter((ent) => {
        const full = path.join(dir, ent.name);
        return !skipped.has(ent.name) && !credential(ent.name) && !(root === this.workspace && (inside(this.hiveDir, full) || inside(this.storage, full)));
      });
      const paths = candidates.map((ent) => prefix + ent.name + (ent.isDirectory() ? '/' : ''));
      let ignored = new Set();
      if (paths.length) {
        try {
          const output = await this.git(['check-ignore', '--no-index', '-z', '--stdin'], Buffer.from(paths.join('\0') + '\0'), {}, { workTree: ignoreRoot });
          ignored = new Set(output.toString('utf8').split('\0').filter(Boolean));
        } catch (err) { if (err.code !== 1) throw err; }
      }
      for (const ent of candidates) {
        this.signal?.throwIfAborted();
        const rel = prefix + ent.name;
        if (!tracked.has(rel) && !trackedDirs.has(rel) && ignored.has(rel + (ent.isDirectory() ? '/' : ''))) continue;
        if (initial && ent.name === 'AGENTS.md' && ent.isDirectory()) this.instructionWarnings.push({ file: rel, reason: 'not_regular', message: `${rel}: not_regular` });
        if (initial && ent.name === 'AGENTS.md' && !ent.isDirectory()) {
          const file = path.join(dir, ent.name);
          let real, stat;
          const warn = (reason) => this.instructionWarnings.push({ file: rel, reason, message: `${rel}: ${reason}` });
          try { real = fs.realpathSync(file); stat = fs.statSync(real); } catch { warn('read_error'); continue; }
          if (!inside(fs.realpathSync(root), real)) { warn('escape'); continue; }
          if (!stat.isFile() || stat.nlink > 1 || fs.lstatSync(file).isSymbolicLink()) { warn('not_regular'); continue; }
          try {
            const entry = readEntry(root, rel);
            if (entry) entries.set(rel, entry);
          } catch { warn('read_error'); }
          continue;
        }
        safePath(root, rel);
        if (ent.isDirectory()) await walk(path.join(dir, ent.name), rel + '/');
        else {
          entries.set(rel, readEntry(root, rel));
          if (entries.size % 32 === 0) await setImmediate();
        }
      }
    };
    try { await walk(root); return entries; }
    finally { fs.rmSync(ignoreRoot, { recursive: true, force: true }); }
  }

  async commit(entries, parent) {
    const staging = path.join(this.storage, `objects-${randomUUID()}`);
    fs.mkdirSync(staging);
    const index = path.join(staging, 'index');
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.git(['read-tree', '--empty'], undefined, env);
      const files = [];
      for (const [name, entry] of entries) {
        safePath(this.workspace, name);
        const file = path.join(staging, String(files.length));
        fs.writeFileSync(file, entry.data, { flag: 'wx' });
        files.push(JSON.stringify(file.replaceAll('\\', '/')));
        if (files.length % 32 === 0) await setImmediate();
      }
      // Private staging bypasses agent pointers; --no-filters preserves exact bytes.
      const hashes = files.length ? (await this.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], files.join('\n') + '\n')).toString().trim().split('\n') : [];
      if (hashes.length !== files.length || hashes.some((hash) => !/^[a-f0-9]{40,64}$/.test(hash))) throw new Error('Invalid snapshot object response');
      const records = [...entries].map(([name, entry], i) => `${entry.mode} ${hashes[i]}\t${name}\0`);
      if (records.length) await this.git(['update-index', '-z', '--index-info'], Buffer.from(records.join('')), env);
      const tree = (await this.git(['write-tree'], undefined, env)).toString().trim();
      return (await this.git(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], 'Scranton isolated snapshot\n')).toString().trim();
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }

  async createWorktree({ agent, milestoneId, baseRef } = {}) {
    this.assertReady();
    const key = `${id(agent)}-${id(milestoneId)}`;
    if (this.worktrees.has(key)) {
      const { dir, ref, base } = this.worktrees.get(key);
      return { dir, ref, baseRef: base };
    }
    const base = baseRef ?? this.integratedRef;
    if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error('Invalid private snapshot ref');
    const name = `w${randomUUID().replaceAll('-', '')}`;
    const ref = `refs/heads/${name}`;
    const dir = path.join(this.storage, name);
    createOwnedDirectory(dir);
    // Git accepts an empty existing directory; retain the issued marker across registration.
    const marker = path.join(dir, ownershipMarker);
    const ownership = fs.readFileSync(marker);
    fs.unlinkSync(marker);
    try { await this.git(['worktree', 'add', '--quiet', '--no-checkout', '-b', ref.slice(11), dir, base]); }
    finally { fs.writeFileSync(marker, ownership, { flag: 'wx', mode: 0o600 }); }
    const metadata = fs.readFileSync(path.join(dir, '.git'), 'utf8').trim().slice('gitdir: '.length);
    if (!inside(path.join(this.repo, '.git', 'worktrees'), path.resolve(metadata))) throw new Error('Unexpected private worktree metadata');
    await this.git(['read-tree', base], undefined, {}, { gitDir: metadata });
    const baseline = await this.readSnapshot(base);
    // Checkout filters/attributes must not change the bytes that QA is verifying.
    let written = 0;
    for (const [name, entry] of baseline) {
      const file = safePath(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, entry.data, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
      if (++written % 32 === 0) await setImmediate();
    }
    const record = { dir, ref, base, baseline };
    if (this.recoverable && agent === 'dwight') {
      fs.writeFileSync(path.join(this.storage, name + '.recovery.json'), JSON.stringify({ agent, milestoneId, baseRef: base }), { flag: 'wx', mode: 0o600 });
    }
    this.worktrees.set(key, record);
    return { dir, ref, baseRef: base };
  }

  async readSnapshot(ref, env = {}) {
    const result = new Map();
    const rows = (await this.git(['ls-tree', '-rz', ref], undefined, env)).toString('utf8').split('\0').filter(Boolean).map((row) => {
      const tab = row.indexOf('\t');
      const [mode, type, hash] = row.slice(0, tab).split(' ');
      const name = row.slice(tab + 1);
      safePath(this.workspace, name);
      if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error('Unsupported snapshot entry');
      return { mode, hash, name };
    });
    if (!rows.length) return result;
    const data = await this.git(['cat-file', '--batch'], rows.map((row) => row.hash).join('\n') + '\n', env);
    let offset = 0;
    for (const { mode, hash, name } of rows) {
      const end = data.indexOf(10, offset);
      const header = data.subarray(offset, end).toString('ascii').split(' ');
      const size = Number(header[2]);
      offset = end + 1;
      if (end < 0 || header[0] !== hash || header[1] !== 'blob' || !Number.isSafeInteger(size) || size < 0 || offset + size >= data.length || data[offset + size] !== 10) throw new Error('Invalid snapshot blob response');
      result.set(name, { mode, data: Buffer.from(data.subarray(offset, offset + size)) });
      offset += size + 1;
    }
    if (offset !== data.length) throw new Error('Unexpected snapshot blob response');
    return result;
  }

  async recoverDeveloper({ milestoneId, prior }) {
    this.assertReady();
    const key = `dwight-${id(milestoneId)}`;
    const { runId, worktree, baseRef } = prior;
    id(runId);
    if (runId === this.runId || !/^[a-f0-9]{40,64}$/.test(baseRef) || typeof worktree !== 'string' || !path.isAbsolute(worktree)) throw new Error('Invalid prior Developer checkout');
    const name = path.basename(worktree);
    const storage = path.dirname(worktree);
    const token = path.basename(storage);
    if (!/^w[a-f0-9]{32}$/.test(name) || !/^[a-f0-9]{32}$/.test(token) || path.dirname(storage) !== this.isolationRoot || activeStorage.has(storage)) throw new Error('Prior Developer checkout is outside retained isolation storage');
    const readRecord = (root, file) => JSON.parse(readEntry(root, file)?.data.toString('utf8') ?? 'null');
    const pointer = readRecord(this.hiveDir, `isolation/${token}.json`);
    const owner = readRecord(storage, '.scranton-isolation.json');
    for (const record of [pointer, owner]) {
      if (record?.v !== 1 || record.runId !== runId || record.storage !== storage || record.hiveDir !== this.hiveDir || record.workspace !== this.workspace) throw new Error('Prior Developer checkout does not belong to this workspace and Hive');
    }
    const manifest = readRecord(storage, name + '.recovery.json');
    if (manifest?.agent !== 'dwight' || manifest.milestoneId !== milestoneId || manifest.baseRef !== baseRef) throw new Error('Prior Developer checkout base or milestone could not be verified');
    const source = safePath(storage, name);
    if (readEntry(source, '.scranton-sandbox-owned')?.data.toString('utf8') !== 'scranton-sandbox-v1\n') throw new Error('Prior Developer checkout ownership could not be verified');
    const objects = safePath(storage, 'shadow/.git/objects');
    if (!fs.statSync(objects).isDirectory()) throw new Error('Prior Developer object directory is invalid');
    for (const file of ['info/alternates', 'info/http-alternates']) {
      if (readEntry(objects, file)) throw new Error('Prior Developer snapshot has external object storage');
    }
    // Read retained objects through this run's Git config, without interpreting the old checkout's Git files.
    const oldBase = await this.readSnapshot(baseRef, {
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
    });
    const oldFiles = await this.collect(source, oldBase);
    await this.createWorktree({ agent: 'dwight', milestoneId });
    const { dir, baseline } = this.worktrees.get(key);
    const conflicts = [];
    const changes = new Map();
    for (const name of [...new Set([...oldBase.keys(), ...oldFiles.keys()])].sort()) {
      const before = oldBase.get(name);
      const after = oldFiles.get(name);
      if (same(before, after)) continue;
      try {
        const file = safePath(dir, name);
        for (let parent = path.dirname(file); parent !== dir; parent = path.dirname(parent)) {
          if (fs.existsSync(parent) && !fs.lstatSync(parent).isDirectory()) throw new Error('Recovery path ancestor is a file');
        }
        const current = readEntry(dir, name);
        const fresh = baseline.get(name);
        if (same(current, after)) continue;
        if (!same(fresh, before) || !same(current, fresh)) conflicts.push(name);
        else changes.set(name, { before: current, after });
      } catch {
        conflicts.push(name);
      }
    }
    // Pause on an ambiguous checkout before applying any portion of the old edits.
    if (conflicts.length) return { files: [], conflicts };
    const files = [];
    const createdDirs = [];
    try {
      for (const [name, { after }] of changes) {
        writeEntry(dir, name, after, createdDirs);
        files.push(name);
      }
    } catch (error) {
      const failures = [];
      for (const name of files.reverse()) {
        try { writeEntry(dir, name, changes.get(name).before, createdDirs); }
        catch (failure) { failures.push(failure); }
      }
      for (const dir of createdDirs.reverse()) { try { fs.rmdirSync(dir); } catch {} }
      if (failures.length) throw new AggregateError([error, ...failures], 'Developer recovery failed and rollback was incomplete');
      throw error;
    }
    return { files, conflicts };
  }

  async snapshotWorktree({ agent, milestoneId }) {
    this.assertReady();
    const record = this.worktrees.get(`${id(agent)}-${id(milestoneId)}`);
    if (!record || agent !== 'dwight') throw new Error('Only a developer worktree can be submitted');
    const entries = await this.collect(record.dir, record.baseline);
    const ref = await this.commit(entries, record.base);
    await this.git(['update-ref', record.ref, ref]);
    this.snapshots.set(milestoneId, { ref, entries, baseline: record.baseline });
    return ref;
  }

  changedFiles({ milestoneId }) {
    const snapshot = this.snapshots.get(milestoneId);
    if (!snapshot) return null;
    return changedPaths(snapshot.baseline, snapshot.entries);
  }

  integrationSummary() {
    if (!this.initial || !this.integrated) return null;
    const paths = changedPaths(this.initial, this.integrated);
    return projectChanges({ total: paths.length, paths });
  }

  /** Text of the changed files at the Developer's snapshot, bounded, so gates need not re-read them first. */
  changedContents({ milestoneId, perFile = 4000, total = 12000 } = {}) {
    const snapshot = this.snapshots.get(milestoneId), names = this.changedFiles({ milestoneId });
    if (!snapshot || !names) return null;
    let left = total;
    return names.map((name) => {
      const entry = snapshot.entries.get(name);
      if (!entry) return { path: name, status: 'deleted', text: null, truncated: false };
      const status = snapshot.baseline.has(name) ? 'modified' : 'added';
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(entry.data); } catch { return { path: name, status, text: null, truncated: false, binary: true }; }
      if (text.includes('\0')) return { path: name, status, text: null, truncated: false, binary: true };
      const room = Math.max(0, Math.min(perFile, left));
      const shown = text.slice(0, room);
      left -= shown.length;
      return { path: name, status, text: room ? shown : null, truncated: shown.length < text.length };
    });
  }

  async createQaWorktree({ milestoneId }) { return this.createGateWorktree({ agent: 'angela', milestoneId }); }

  async createGateWorktree({ agent, milestoneId }) {
    if (typeof agent !== 'string' || !/^[a-z][a-z0-9]{1,19}$/.test(agent) || ['michael', 'dwight'].includes(agent)) throw new Error('Invalid gate role');
    const priorTask = this.gateQueue ?? Promise.resolve();
    const task = priorTask.then(() => this.prepareGate({ agent, milestoneId }));
    this.gateQueue = task.catch(() => {});
    return task;
  }

  async prepareGate({ agent, milestoneId }) {
    this.assertReady();
    const snapshot = this.snapshots.get(milestoneId);
    if (!snapshot) throw new Error('Developer snapshot required before QA');
    const key = `${agent}-${id(milestoneId)}`;
    const prior = this.worktrees.get(key);
    if (prior) {
      await this.git(['worktree', 'remove', '--force', prior.dir]);
      this.worktrees.delete(key);
      await this.git(['update-ref', '-d', prior.ref]);
    }
    const result = await this.createWorktree({ agent, milestoneId, baseRef: snapshot.ref });
    this.worktrees.get(key).qaSnapshot = snapshot;
    return result;
  }

  async integrateToTarget({ milestoneId, workspace = this.workspace }) {
    this.assertReady();
    const root = path.resolve(workspace);
    if (root !== this.workspace) throw new Error('Integration target must be the original workspace');
    const task = withWorkspaceLock(root, () => this.integrate(milestoneId, root));
    this.queue = task.catch(() => {});
    return task;
  }

  async integrate(milestoneId, root) {
    const snapshot = this.snapshots.get(milestoneId);
    if (!snapshot) throw new Error('No developer snapshot to integrate');
    if (![...this.worktrees.values()].some((record) => record.qaSnapshot === snapshot)) throw new Error('Latest developer snapshot requires a matching QA checkout before integration');
    const changes = changedPaths(snapshot.baseline, snapshot.entries);
    const before = new Map();
    for (const name of changes) {
      const entry = readEntry(root, name);
      if (!same(entry, snapshot.baseline.get(name))) throw new Error(`Integration conflict: ${name}`);
      before.set(name, entry);
    }
    const merged = new Map(this.integrated);
    for (const name of changes) { const entry = snapshot.entries.get(name); if (entry) merged.set(name, entry); else merged.delete(name); }
    const ref = await this.commit(merged, this.integratedRef);
    const restore = prepareRestorePoint({ hiveDir: this.hiveDir, runId: this.runId, workspace: root, changes, before, initial: this.initial, after: snapshot.entries });
    const applied = [];
    const createdDirs = [];
    let refUpdated = false;
    const write = (name, entry) => writeEntry(root, name, entry, createdDirs, before.get(name));
    try {
      for (const name of changes) {
        if (!same(readEntry(root, name), before.get(name))) throw new Error(`Concurrent integration conflict: ${name}`);
        write(name, snapshot.entries.get(name));
        applied.push(name);
      }
      await this.git(['update-ref', 'refs/heads/integrated', ref]);
      refUpdated = true;
      restore.commit();
    } catch (err) {
      const failures = [];
      for (const name of applied.reverse()) {
        try {
          if (!same(readEntry(root, name), snapshot.entries.get(name))) throw new Error(`Rollback conflict: ${name}`);
          if (before.get(name)) write(name, before.get(name));
          else if (fs.existsSync(safePath(root, name))) fs.unlinkSync(safePath(root, name));
        } catch (rollback) { failures.push(rollback.message); }
      }
      for (const dir of createdDirs.reverse()) { try { fs.rmdirSync(dir); } catch {} }
      if (refUpdated) { try { await this.git(['update-ref', 'refs/heads/integrated', this.integratedRef, ref]); } catch { failures.push('Private integration ref rollback failed'); } }
      if (!failures.length) { try { restore.rollback(); } catch { failures.push('Restore point rollback could not be persisted'); } }
      if (failures.length) throw new AggregateError([err, ...failures.map((message) => new Error(message))], 'Integration failed; rollback incomplete, preserve artifacts for recovery');
      throw err;
    }
    this.integrated = merged;
    this.integratedRef = ref;
    return { ref, files: changes, ...(restore.notRestorable.length ? { notRestorable: restore.notRestorable } : {}) };
  }

  async close() { await this.gateQueue; await this.queue; this.closed = true; activeStorage.delete(this.storage); }
}
