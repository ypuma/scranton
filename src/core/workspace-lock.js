import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tryFileGate } from './sqlite-gate.js';

const locks = new Map();
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);

async function processStartedAt(pid) {
  if (pid === process.pid) return Date.now() - process.uptime() * 1000;
  const windows = process.platform === 'win32';
  const command = windows ? 'powershell.exe' : 'ps';
  const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`] : ['-p', String(pid), '-o', 'lstart='];
  try {
    const output = await new Promise((resolve, reject) => execFile(command, args, { windowsHide: true, timeout: 3000 }, (err, stdout) => err ? reject(err) : resolve(stdout)));
    return Date.parse(output.trim());
  } catch { return NaN; }
}

// Wait for pre-upgrade Team writers, including a directory left after
// a crash. New writers hold no PID file that another process must reap.
async function legacyOwner(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid workspace integration lock: ${file}`);
    const entries = fs.readdirSync(file);
    let removed = false;
    for (const name of entries) {
      const match = /^(\d+)-[a-f0-9-]+\.json$/.exec(name);
      if (!match) continue;
      let dead = false;
      try { process.kill(Number(match[1]), 0); } catch (error) { dead = error.code === 'ESRCH'; }
      const ownerPath = path.join(file, name);
      const raw = fs.readFileSync(ownerPath, 'utf8');
      if (!dead && Date.now() - stat.mtimeMs > 30000) {
        try {
          const holder = JSON.parse(raw);
          const started = await processStartedAt(Number(match[1]));
          dead = holder.pid === Number(match[1]) && Date.parse(holder.createdAt) + 2000 < started;
        } catch {}
      }
      if (dead && fs.readFileSync(ownerPath, 'utf8') === raw) {
        try { fs.unlinkSync(ownerPath); removed = true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    // Only the reaper that removed the unique dead owner may remove its directory.
    if (removed || entries.length === 0 && Date.now() - stat.mtimeMs > 30000) {
      const current = fs.lstatSync(file);
      if (current.dev === stat.dev && current.ino === stat.ino && (removed || current.mtimeMs === stat.mtimeMs)) {
        try { fs.rmdirSync(file); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
      }
    }
    return fs.existsSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fs.existsSync(file);
  }
}

function checkPath(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()))
    throw Error('Invalid workspace lock path');
}

async function lockWorkspace(root) {
  // Same key and empty SQLite file as tools/workspace_lock.py. The project
  // itself stays free of lock files, including on abrupt process exit.
  const real = fs.realpathSync.native(root);
  const { dev, ino } = fs.statSync(real, { bigint: true });
  const dir = path.join(os.tmpdir(), 'scranton-locks');
  const label = process.platform === 'win32' ? real.toLowerCase() : real;
  const legacy = path.join(dir, hash(label) + '.lock');
  const identity = process.platform === 'win32' ? label : dev + ':' + ino;
  const file = path.join(dir, hash(identity) + '.sqlite');
  const deadline = Date.now() + 30000;
  let backoff = 10;
  for (;;) {
    checkPath(dir);
    if (!fs.existsSync(legacy) || !await legacyOwner(legacy)) {
      const release = tryFileGate(file, checkPath);
      if (release) return release;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for workspace integration lock: ${real}`);
    await delay(backoff);
    backoff = Math.min(125, backoff * 2);
  }
}

export async function withWorkspaceLock(root, operation) {
  const previous = locks.get(root) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const release = await lockWorkspace(root);
    try { return await operation(); }
    finally { release(); }
  });
  locks.set(root, task);
  try { return await task; } finally { if (locks.get(root) === task) locks.delete(root); }
}
