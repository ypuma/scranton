import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { acquireRunLease, readRunLease, readRunHeartbeat, releaseRunLease, runOwnerStatus, startRunHeartbeat } from '../../src/core/run-lease.js';
import { pollStop } from '../../src/core/file-control.js';

function setup(t) {
  const parent = resolve('.scratch/run-lease');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(join(parent, 'lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const acquire = () => acquireRunLease(dir, { mode: 'pipeline', runId: 'test1234' });
  return { dir, acquire, file: join(dir, 'control', 'owner.json'), heartbeat: join(dir, 'control', 'heartbeat.json') };
}

for (const stage of ['writeFileSync', 'fsyncSync']) test('a failed ownership ' + stage + ' leaves no unrecoverable record', t => {
  const { dir, acquire } = setup(t);
  const original = fs[stage];
  const hook = t.mock.method(fs, stage, (fd, ...rest) => {
    if (stage === 'writeFileSync') original.call(fs, fd, '{');
    throw Object.assign(Error('out of space'), { code: 'ENOSPC' });
  });
  assert.throws(acquire, { code: 'ENOSPC' });
  hook.mock.restore();
  assert.equal(readRunLease(dir), null);
  const next = acquire();
  assert.equal(readRunLease(dir).token, next.token);
});

test('readers never see a partially written owner and a second writer cannot claim it', t => {
  const { dir, acquire } = setup(t);
  const write = fs.writeFileSync;
  let observed = 'not called';
  const hook = t.mock.method(fs, 'writeFileSync', (fd, bytes, ...rest) => {
    if (typeof fd === 'number' && String(bytes).includes('"token"')) {
      observed = readRunLease(dir);
      return write(fd, bytes, ...rest);
    }
    return write(fd, bytes, ...rest);
  });
  const current = acquire();
  hook.mock.restore();
  assert.equal(observed, null);
  assert.throws(acquire, { code: 'EEXIST' });
  assert.equal(readRunLease(dir).token, current.token);
});

test('failure to unlink an owner retains the matching heartbeat for recovery', t => {
  const { dir, acquire, file } = setup(t);
  const lease = acquire();
  startRunHeartbeat(dir, lease.token)();
  const rm = fs.rmSync;
  const hook = t.mock.method(fs, 'rmSync', (path, ...args) => {
    if (path === file) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return rm(path, ...args);
  });
  assert.throws(() => releaseRunLease(dir, lease.token), { code: 'EIO' });
  hook.mock.restore();
  assert.equal(readRunLease(dir).token, lease.token);
  assert.equal(runOwnerStatus(dir), 'alive');
  releaseRunLease(dir, lease.token);
  assert.equal(readRunHeartbeat(dir), null);
  assert.equal(readRunLease(dir), null);
});

test('a stale heartbeat cannot identify a later owner of the same Pipeline run', t => {
  const { dir, acquire, heartbeat } = setup(t);
  const lease = acquire();
  startRunHeartbeat(dir, lease.token)();
  const old = readRunHeartbeat(dir);
  releaseRunLease(dir, lease.token);
  const next = acquire();
  fs.writeFileSync(heartbeat, JSON.stringify(old));
  assert.equal(runOwnerStatus(dir), 'unknown');
  startRunHeartbeat(dir, next.token)();
  releaseRunLease(dir, lease.token);
  assert.equal(runOwnerStatus(dir), 'alive');
  assert.equal(readRunLease(dir).token, next.token);
});

test('an unverifiable ownership record must not report a successful release', t => {
  const { dir, acquire, file } = setup(t);
  const lease = acquire();
  const read = fs.readFileSync;
  const hook = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === file) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return read(path, ...args);
  });
  assert.throws(() => releaseRunLease(dir, lease.token), /cannot be verified/);
  hook.mock.restore();
  assert.equal(readRunLease(dir).token, lease.token);
});

test('an old process cannot consume the next owner’s stop even when the run ID matches', t => {
  const { dir, acquire } = setup(t);
  const old = acquire();
  let tick;
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; });
  let stopped = 0;
  const start = () => pollStop(dir, old.runId, () => { stopped++; }, () => {});
  start();
  releaseRunLease(dir, old.token);
  const next = acquire();
  const file = join(dir, 'control', 'stop.json');
  fs.writeFileSync(file, JSON.stringify({ v: 1, runId: next.runId, instance: next.instance, ts: new Date().toISOString() }));
  tick();
  assert.equal(stopped, 0);
  assert.ok(fs.existsSync(file));
  start();
  tick();
  assert.equal(stopped, 1);
  assert.ok(!fs.existsSync(file));
});

test('legacy stop requests from a previous run cannot abort a new process with a reused ID', t => {
  const { dir } = setup(t);
  const own = acquireRunLease(dir, { runId: 'again', startedAt: new Date().toISOString() });
  let tick;
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; });
  let stopped = 0;
  pollStop(dir, own.runId, () => { stopped++; }, () => {});
  const file = join(dir, 'control', 'stop.json');
  for (const ts of ['2000-01-01T00:00:00.000Z', new Date().toISOString()]) {
    fs.writeFileSync(file, JSON.stringify({ v: 1, runId: own.runId, ts }));
    tick();
    assert.equal(stopped, ts === own.startedAt || ts > own.startedAt ? 1 : 0);
    assert.ok(!fs.existsSync(file));
  }
});

for (const fault of ['read', 'publish', 'persist']) test('a ' + fault + ' error cannot quietly lose the cleanup warning', t => {
  const { dir, acquire, file, heartbeat } = setup(t);
  const own = acquire();
  const end = startRunHeartbeat(dir, own.token);
  const key = fault === 'read' ? 'readFileSync' : 'renameSync';
  const original = fs[key];
  let failed = false;
  const hook = t.mock.method(fs, key, (...args) => {
    if ((key === 'readFileSync' ? args[0] === file : args[1] === heartbeat) && (!failed || fault === 'persist')) {
      failed = true;
      throw Object.assign(Error('I/O failed'), { code: 'EIO' });
    }
    return original(...args);
  });
  if (fault === 'persist') assert.throws(() => end('unverified'), /cleanup/i);
  else end('unverified');
  hook.mock.restore();
  assert.equal(readRunLease(dir)?.token, own.token);
  if (fault !== 'persist') assert.equal(readRunHeartbeat(dir)?.cleanup, 'unresolved');
  assert.equal(runOwnerStatus(dir), 'unknown');
});

test('a permanently unreadable owner cannot disable the stop listener silently', t => {
  const { dir, acquire, file } = setup(t);
  const own = acquire();
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return read(target, ...args);
  });
  t.mock.method(globalThis, 'setInterval', () => assert.fail('listener cannot prove its owner'));
  assert.throws(() => pollStop(dir, own.runId, () => {}, () => {}), /verified ownership/);
});
