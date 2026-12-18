// macOS Team commands may keep a local server alive across tool calls.
// The sandboxed watcher owns its own group. Closing the writer (including
// on owner death) stops the group without signalling a reused numeric PID.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Ignore group-wide shutdown requests before forking. The payload must
// continue to see ordinary signals. Only the watcher inherits the reader.
const watch = [
  'trap "" HUP INT TERM USR1 USR2',
  '( (IFS= read -r line <&3; kill -KILL -- "-$$") >/dev/null 2>&1 & ) || exit 126',
  'trap - HUP INT TERM USR1 USR2',
  'exec "$@" 3<&-',
].join('\n');

const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const same = (a, b) => a?.isFIFO() && b?.isFIFO() && a.ino === b.ino && a.dev === b.dev;
const close = fd => { if (fd !== undefined) fs.closeSync(fd); };

// Numeric inherited descriptors don't delay ChildProcess's close event.
// Never block the owner on a path below a writable root. Node clears the
// nonblocking flag on the inherited child descriptor before exec on Darwin.
function channel(tempDir) {
  const name = path.join(tempDir, '.watch-' + randomUUID());
  const made = spawnSync('/usr/bin/mkfifo', ['-m', '600', name], { env, stdio: 'ignore', timeout: 2000 });
  if (made.status !== 0) throw Error('Could not create the command watcher.');
  const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  let reader, writer;
  try {
    reader = fs.openSync(name, fs.constants.O_RDONLY | flags);
    writer = fs.openSync(name, fs.constants.O_WRONLY | flags);
    const stat = fs.fstatSync(reader);
    if (!same(stat, fs.fstatSync(writer)) || !same(stat, fs.lstatSync(name))) throw Error('Command watcher changed.');
    fs.unlinkSync(name);
    return {
      reader,
      get released() { return writer === undefined; },
      release() { close(writer); writer = undefined; },
    };
  } catch (error) {
    close(reader); close(writer);
    throw error;
  }
}

// Inspect only the groups we created. This is a garbage collection hint,
// never a source of signal targets. On failure retain watchers until dispose.
function members(groups) {
  return new Promise(resolve => {
    execFile('/bin/ps', ['-g', groups.join(','), '-o', 'pgid=,state='], { env, timeout: 750 }, (error, stdout) => {
      if (error) return resolve(null);
      const counts = new Map();
      for (const row of stdout.trim().split('\n')) {
        const [id, state] = row.trim().split(/\s+/);
        if (!id || !state) return resolve(null);
        if (!state.startsWith('Z')) counts.set(+id, (counts.get(+id) ?? 0) + 1);
      }
      resolve(counts);
    });
  });
}

function groupGone(pid) {
  try { process.kill(-pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export function commandGroups(tempDir, { sample = members, gone = groupGone } = {}) {
  const groups = new Map();
  let disposed = false, timer, pending, again = false;

  function schedule() {
    if (disposed || timer) return;
    if (pending) { again = true; return; }
    timer = setTimeout(() => {
      timer = null;
      pending = retire().catch(() => { /* Keep leases on failed sampling. */ }).finally(() => {
        pending = null;
        if (again) { again = false; schedule(); }
      });
    }, 40);
    timer.unref();
  }

  async function retire() {
    // ps exits 1 when no IDs match. Drop vanished groups even without ps.
    const stopped = [];
    for (const [id, group] of groups) {
      if (!group.exited) continue;
      if (gone(id)) {
        groups.delete(id);
        group.release();
      } else if (group.released) {
        if (++group.rechecks < 3) again = true;
      } else stopped.push([id, group]);
    }
    if (!stopped.length) return;
    const counts = await sample(stopped.map(([id]) => id));
    if (disposed || !counts) return;
    for (const [id, group] of stopped) {
      if (groups.get(id) !== group) continue;
      if (counts.get(id) === 1) {
        // Wait for two samples with only the watcher, then check it left.
        if (group.idle) group.release();
        group.idle = true;
        again = true;
      } else group.idle = false;
    }
  }

  function start(spawn) {
    if (disposed) throw Error('Command sandbox has closed.');
    const group = channel(tempDir);
    group.rechecks = 0;
    let child;
    try {
      child = spawn(['/bin/bash', '-p', '-c', watch, 'scranton'], group.reader);
      if (!child.pid) { group.release(); return child; }
    } catch (error) {
      group.release();
      throw error;
    } finally { close(group.reader); }
    groups.get(child.pid)?.release();
    groups.set(child.pid, group);
    child.stopGroup = group.release;
    child.once('exit', () => { group.exited = true; schedule(); });
    return child;
  }

  async function dispose() {
    disposed = true;
    clearTimeout(timer);
    const end = performance.now() + 1800;
    for (const group of groups.values()) group.release();
    while (groups.size) {
      for (const id of groups.keys()) if (gone(id)) groups.delete(id);
      if (!groups.size) break;
      if (performance.now() > end) throw Error('Command group termination was not confirmed.');
      await delay(10);
    }
  }

  return { start, dispose };
}
