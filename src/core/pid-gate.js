import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tryFileGate } from './sqlite-gate.js';
import { withFsRetry } from './util.js';

const conflict = message => Object.assign(Error(message), { status: 409 });

const staging = (file, token) => file + '.' + token + '.tmp';

function same(file, stat, raw) {
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  return current?.isFile() && current.nlink === 1 && current.dev === stat.dev && current.ino === stat.ino &&
    (raw === undefined || current.size === Buffer.byteLength(raw) && fs.readFileSync(file, 'utf8') === raw);
}

// Called only while holding the permanent OS lock. Tagged local markers left
// behind by another gate holder are stale even if its PID has been reused.
function reclaim(file, recovery) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isFile() || stat.nlink > 2 || stat.size > 4096) throw conflict('Unsafe lock marker');
  const raw = fs.readFileSync(file, 'utf8');
  let owner;
  if (raw.trim()) {
    try { owner = JSON.parse(raw); }
    catch { throw conflict('Corrupt lock marker'); }
    if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) throw conflict('Invalid lock owner');
    if (owner.host !== undefined && owner.host !== os.hostname()) return false;
  }
  // A killed publisher can leave both names for the same complete marker.
  // Never unlink an arbitrary second link to a file in the data directory.
  if (stat.nlink === 2) {
    if (owner?.gate !== 1 || owner.host !== os.hostname() || typeof owner.token !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(owner.token)) throw conflict('Unsafe lock marker');
    const pending = staging(file, owner.token);
    const pair = fs.lstatSync(pending, { throwIfNoEntry: false });
    if (!pair?.isFile() || pair.dev !== stat.dev || pair.ino !== stat.ino || pair.nlink !== 2)
      throw conflict('Unsafe lock marker');
    fs.unlinkSync(pending);
  }
  const age = Date.now() - stat.mtimeMs;
  let stale = !owner ? recovery || age > 30000 : recovery && age > 300000;
  if (owner && !stale) {
    if (owner.gate === 1 && owner.host === os.hostname() && typeof owner.token === 'string') stale = true;
    else {
      try { process.kill(owner.pid, 0); } catch (error) { stale = error.code === 'ESRCH'; }
    }
  }
  if (!stale || !same(file, stat, raw) || fs.lstatSync(file).mtimeMs !== stat.mtimeMs) return false;
  fs.unlinkSync(file);
  return true;
}

function writeMarker(file, raw) {
  const fd = fs.openSync(file, 'wx', 0o600);
  let stat;
  try {
    stat = fs.fstatSync(fd);
    fs.writeFileSync(fd, raw);
    fs.fsyncSync(fd);
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    if (stat && same(file, stat)) fs.unlinkSync(file);
    throw error;
  }
}

// A legacy process might still race us for this name. Publish all bytes
// at once without replacing its marker. Filesystems without hard links
// keep the older exclusive-create protocol.
function publish(file, raw, token) {
  const draft = staging(file, token);
  const marker = writeMarker(draft, raw);
  try {
    try { fs.linkSync(draft, file); }
    finally { withFsRetry(() => fs.unlinkSync(draft), 3); }
    return marker;
  } catch (error) {
    fs.closeSync(marker.fd);
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
    return writeMarker(file, raw);
  }
}

function claim(file, recovery) {
  const token = randomUUID();
  const raw = JSON.stringify({ pid: process.pid, host: os.hostname(), gate: 1, token });
  let fd, stat, timer;
  try {
    try { if (!reclaim(file, recovery)) return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    ({ fd, stat } = publish(file, raw, token));
  } catch (error) {
    if (['EEXIST', 'EBUSY', 'EPERM'].includes(error.code)) return;
    throw error;
  }
  function close(written) {
    clearInterval(timer);
    try { fs.closeSync(fd); }
    finally {
      // The write may have committed. A failed unlink is reclaimable on
      // the next acquisition and must never invite a replay.
      try {
        withFsRetry(() => {
          if (stat && same(file, stat, written)) fs.unlinkSync(file);
        }, 3);
      } catch { /* the tagged marker is stale after the gate closes */ }
    }
  }
  try {
    // Older versions expire recovery.lock after five minutes, even for
    // a live PID. Update only the descriptor that we actually own.
    if (recovery) timer = setInterval(() => {
      const now = new Date();
      try { fs.futimesSync(fd, now, now); } catch { /* OS lock remains held */ }
    }, 60000).unref();
    return () => close(raw);
  } catch (error) {
    close();
    throw error;
  }
}

// Keep the PID marker for older clients. Recovery awaits container cleanup
// under a per-Hive gate, independent of the short registry transactions.
export function tryPidGate(directory, kind) {
  const recovery = kind === 'recovery';
  const marker = path.join(directory, recovery ? 'recovery.lock' : '.registry-lock');
  const gate = path.join(directory, recovery ? '.recovery.sqlite' : '.registry.sqlite');
  const check = () => {
    if (fs.realpathSync.native(directory) !== directory) throw conflict('Lock directory changed');
  };
  const release = tryFileGate(gate, check);
  if (!release) return null;
  let drop;
  try {
    drop = claim(marker, recovery);
    if (!drop) return null;
    return () => { try { drop(); } finally { release(); } };
  } finally { if (!drop) release(); }
}
