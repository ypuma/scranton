import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tryFileGate } from '../sqlite-gate.js';

const STATE = '.owner-lock', JOB = '.reflection-job';
const unknown = () => { throw Object.assign(Error('Unknown Dreams lock. Close older Scranton processes and check recovery instructions.'), { status: 409, code: 'DREAMS_LOCK_UNRECOGNIZED' }); };
const busy = () => { throw Object.assign(Error('Dreaming is busy'), { status: 409, code: 'DREAMS_BUSY' }); };

// Gates live outside removable history. A valid v2 marker is stale only when
// its exact gate is available. Age and PID liveness cannot prove ownership.
export function createOwnership({ root, projectId, directory, checkPath, readBytes, atomic, current, warn }) {
  const gate = (name) => path.join(root, '.project-gates', projectId, name + '.sqlite');

  function knownLinks(file, stat) {
    if (stat.nlink === 1) return true;
    if (stat.nlink !== 2) return false;
    const pending = fs.lstatSync(file + '.pending', { throwIfNoEntry: false });
    return pending?.isFile() && pending.ino === stat.ino && pending.dev === stat.dev;
  }

  function inspect(name) {
    const file = path.join(directory, name);
    checkPath(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isFile() && knownLinks(file, stat) && stat.size <= 256) {
      try {
        const text = readBytes(file, 256, stat.nlink).toString('utf8');
        const owner = JSON.parse(text);
        if (owner?.v === 2 && owner.gate === name && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(owner.token) &&
          JSON.stringify({ v: 2, gate: name, pid: owner.pid, token: owner.token }) === text) return { stat, text };
      } catch { /* An unknown marker must never be stolen. */ }
    }
    return { legacy: true };
  }

  function held(name) {
    const marker = inspect(name);
    if (!marker) return false;
    if (marker.legacy) return true;
    const release = tryFileGate(gate(name), checkPath, { create: false });
    if (!release) return true;
    release();
    return false;
  }

  function discard(file, opened, text, partial = false) {
    checkPath(file, false);
    const stat = fs.lstatSync(file);
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || !stat.isFile() || !knownLinks(file, stat)) return false;
    const found = readBytes(file, 256, stat.nlink).toString('utf8');
    if (found !== text && !(partial && text.startsWith(found))) return false;
    fs.unlinkSync(file);
    if (stat.nlink === 2) fs.unlinkSync(file + '.pending');
    return true;
  }

  function reserve(name) {
    const before = inspect(name);
    if (before?.legacy) unknown();
    const release = tryFileGate(gate(name), checkPath, { create: !before });
    if (!release) busy();
    try {
      current();
      const marker = inspect(name);
      if (marker?.legacy) unknown();
      if (marker && !discard(path.join(directory, name), marker.stat, marker.text)) busy();
      return release;
    } catch (error) { release(); throw error; }
  }

  // Publish an already complete marker without replacing an earlier client.
  // If killed between link and unlink, only this exact pair can be reclaimed.
  function publish(name, file, text) {
    const pending = file + '.pending';
    atomic(name + '.pending', text);
    const stat = fs.lstatSync(pending);
    try {
      fs.linkSync(pending, file);
      return stat;
    } catch (error) {
      if (error.code === 'EEXIST') busy();
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(error.code)) throw error;
      return publishPlain(file, text);
    } finally {
      try { fs.unlinkSync(pending); } catch { warn(); }
    }
  }

  // On filesystems without hard links, retain the conservative exclusive-create protocol.
  function publishPlain(file, text) {
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') busy(); throw error; }
    let opened;
    try {
      try {
        opened = fs.fstatSync(fd);
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (opened) discard(file, opened, text, true);
      throw error;
    }
    return opened;
  }

  function claim(name) {
    const release = reserve(name);
    try {
      checkPath(directory);
      fs.mkdirSync(directory, { recursive: true });
      checkPath(directory, false);
      const file = path.join(directory, name);
      const text = JSON.stringify({ v: 2, gate: name, pid: process.pid, token: randomUUID() });
      const opened = publish(name, file, text);
      return () => {
        try { if (!discard(file, opened, text)) warn(); }
        catch { warn(); }
        finally { release(); }
      };
    } catch (error) { release(); throw error; }
  }

  function locked(fn) {
    const release = claim(STATE);
    try { return fn(); } finally { release(); }
  }

  function removing(fn) {
    const release = claim(STATE);
    try {
      const finish = claim(JOB);
      try { return fn(); } finally { finish(); }
    } finally { release(); }
  }

  return { locked, removing, lease: () => claim(JOB),
    isLocked: () => held(STATE), isReflecting: () => held(JOB),
    canCancel: () => inspect(JOB)?.text !== undefined,
    refuseBusy() {
      if (inspect(STATE)?.legacy || inspect(JOB)?.legacy) unknown();
      busy();
    } };
}
