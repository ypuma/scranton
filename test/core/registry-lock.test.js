import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRegistryLock, commitRegistry } from '../../src/core/registry-lock.js';

function setup(t) {
  const parent = resolve('.scratch/registry-lock');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(parent, 'held-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { dir, marker: join(dir, '.registry-lock'), locked: createRegistryLock(dir, { nonBlocking: true }) };
}

test('the gate protects the critical section even while a legacy marker is empty or missing', async t => {
  const { dir, locked, marker } = setup(t);
  const contender = createRegistryLock(dir, { nonBlocking: true });
  locked(() => {
    fs.truncateSync(marker, 0);
    fs.utimesSync(marker, new Date(0), new Date(0));
    assert.throws(() => contender(() => assert.fail('Overlapping writer')), { status: 409 });
    fs.unlinkSync(marker);
    assert.throws(() => contender(() => assert.fail('Overlapping writer')), { status: 409 });
  });
  assert.equal(contender(() => 'clear'), 'clear');
});

test('the server never retries an error thrown by a mutation after taking the lock', async t => {
  const { locked } = setup(t);
  let entries = 0;
  assert.throws(() => commitRegistry(() => locked(() => {
    entries++;
    throw Object.assign(Error('Operation conflicted'), { status: 409 });
  })), /Operation conflicted/);
  assert.equal(entries, 1);
  assert.equal(locked(() => 5), 5);
});

test('a failed marker write releases both the descriptor and OS lock', t => {
  const { locked, marker } = setup(t);
  const sync = t.mock.method(fs, 'fsyncSync', () => { throw Error('disk error'); });
  assert.throws(() => locked(() => assert.fail('Was not acquired')), /disk error/);
  sync.mock.restore();
  assert.equal(fs.existsSync(marker), false);
  assert.equal(locked(() => 1), 1);
});

test('a stopped writer releases the OS lock, then a different process can claim its stale marker', { timeout: 10000 }, async t => {
  const { dir, locked, marker } = setup(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    "import { createRegistryLock } from './src/core/registry-lock.js';",
    "createRegistryLock(process.argv[1])(() => { process.send('inside'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000); });",
  ].join('\n'), dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  try {
    await Promise.race([once(child, 'message'), exit.then(() => { throw Error('Child did not enter the lock'); })]);
    assert.throws(() => locked(() => assert.fail('Overlap')), { status: 409 });
    child.kill('SIGKILL');
    await exit;
    assert.equal(JSON.parse(fs.readFileSync(marker)).pid, child.pid);
    assert.equal(locked(() => 1), 1);
    assert.equal(fs.existsSync(marker), false);
  } finally { if (child.exitCode === null && !child.signalCode) child.kill(); }
});

test('foreign locks, unknown artifacts and cancelled updates do not admit a writer', async t => {
  const { locked, marker, dir } = setup(t);
  fs.writeFileSync(marker, JSON.stringify({ host: 'different-machine.example', pid: 2147483647 }));
  assert.throws(() => locked(() => assert.fail('Foreign marker')), { status: 409 });
  let cancelled = false;
  const waiting = commitRegistry(() => locked(() => assert.fail('Cancelled')), () => cancelled);
  cancelled = true;
  await assert.rejects(waiting, /closing/);
  fs.unlinkSync(marker);
  fs.writeFileSync(join(dir, '.registry.sqlite'), 'unknown artifact');
  assert.throws(() => locked(() => assert.fail('Unknown gate')), { status: 409 });
  assert.equal(fs.readFileSync(join(dir, '.registry.sqlite'), 'utf8'), 'unknown artifact');
});

test('a concurrent recovery cannot steal a live cleanup when the old PID marker ages out', { timeout: 12000 }, async t => {
  const { dir } = setup(t);
  const { EventRecorder } = await import('../../src/core/events.js');
  const { recoverOrphan } = await import('../../src/core/run-recovery.js');
  const { acquireRunLease, readRunLease } = await import('../../src/core/run-lease.js');
  const runId = 'cleanup', hive = join(dir, 'hive');
  const lease = acquireRunLease(hive, { runId });
  const recorder = new EventRecorder({ hiveDir: hive, runId });
  recorder.start();
  recorder.emit('run_started', { request: 'Cleanup test', workspace: dir, execution: { sandbox: { mode: 'docker' } }, roles: [] });
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    "import { recoverOrphan } from './src/core/run-recovery.js';",
    "let held = false;",
    "const run = async () => { if (!held) { held = true; process.send('inside'); await new Promise(resolve => process.once('message', resolve)); } return ''; };",
    "await recoverOrphan(process.argv[1], 'cleanup', 'Released', { executable: 'fixture', run });",
    "process.disconnect();",
  ].join('\n'), hive], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  try {
    await Promise.race([once(child, 'message'), exit.then(() => { throw Error('Child did not enter the lock'); })]);
    const file = join(hive, 'control', 'recovery.lock');
    fs.utimesSync(file, new Date(0), new Date(0));
    const docker = { executable: 'fixture', run: async () => '' };
    await assert.rejects(recoverOrphan(hive, runId, 'Second owner', docker), { status: 409 });
    assert.equal(readRunLease(hive).token, lease.token);
    child.send('continue');
    assert.equal((await exit)[0], 0);
    assert.equal(readRunLease(hive), null);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
  }
});

test('the server never retries a callback containing a nested lock attempt', async t => {
  const { dir, locked } = setup(t);
  const nested = createRegistryLock(dir, { nonBlocking: true });
  let entries = 0;
  await assert.rejects(async () => commitRegistry(() => locked(() => {
    entries++;
    if (entries > 1) throw Error('Replayed callback');
    nested(() => assert.fail('Overlapping entry'));
  })), { status: 409 });
  assert.equal(entries, 1);
});

test('a replacement marker is never unlinked by a previous owner', async t => {
  const { locked, marker } = setup(t);
  const replacement = JSON.stringify({ pid: process.pid });
  locked(() => fs.writeFileSync(marker, replacement));
  assert.equal(fs.readFileSync(marker, 'utf8'), replacement);
  assert.throws(() => locked(() => assert.fail('Replacement owner is active')), { status: 409 });
});

test('transient marker cleanup and stale tagged PIDs cannot turn a committed write into a conflict', t => {
  const { locked, marker } = setup(t);
  let failures = 0, held;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', function (file) {
    if (file === marker && !failures++) throw Object.assign(Error('Busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  assert.equal(locked(() => { held = fs.readFileSync(marker); return 'committed'; }), 'committed');
  assert.equal(fs.existsSync(marker), false);
  assert.ok(failures > 1);
  fs.writeFileSync(marker, held);
  assert.equal(locked(() => 'reclaimed'), 'reclaimed');
  assert.equal(fs.existsSync(marker), false);
});

for (const stage of ['writing', 'linked', 'retired']) test('a crash while the registry marker is ' + stage + ' never stalls the next owner', async t => {
  const { dir, locked, marker } = setup(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    "import fs from 'node:fs';",
    "import { createRegistryLock } from './src/core/registry-lock.js';",
    "const stage = process.argv[2];",
    "const stop = () => process.exit(82);",
    "const write = fs.writeFileSync, link = fs.linkSync, unlink = fs.unlinkSync;",
    "fs.writeFileSync = (...args) => { if (stage === 'writing') stop(); return write(...args); };",
    "fs.linkSync = (...args) => { link(...args); if (stage === 'linked') stop(); };",
    "fs.unlinkSync = file => { unlink(file); if (stage === 'retired' && file.endsWith('.tmp')) stop(); };",
    "createRegistryLock(process.argv[1])(() => process.exit(84));",
  ].join('\n'), dir, stage], { stdio: ['ignore', 'ignore', 'inherit'] });
  const [code] = await once(child, 'exit');
  assert.equal(code, 82);
  assert.equal(locked(() => 1), 1);
  assert.equal(fs.existsSync(marker), false);
});

test('a late legacy writer wins exclusive publication without losing its marker', t => {
  const { locked, marker } = setup(t);
  const link = fs.linkSync;
  const owner = JSON.stringify({ pid: process.pid });
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === marker) fs.writeFileSync(to, owner, { flag: 'wx' });
    return link(from, to);
  });
  assert.throws(() => locked(() => assert.fail('Overlapping entry')), { status: 409 });
  assert.equal(fs.readFileSync(marker, 'utf8'), owner);
});

test('a linked unknown marker is never unlinked', t => {
  const { locked, marker, dir } = setup(t);
  const keep = join(dir, 'keep');
  const raw = JSON.stringify({ pid: process.pid, token: 'unverified', gate: 1 });
  fs.writeFileSync(keep, raw);
  fs.linkSync(keep, marker);
  assert.throws(() => locked(() => assert.fail('Overlapping entry')), { status: 409 });
  assert.equal(fs.readFileSync(marker, 'utf8'), raw);
  assert.equal(fs.readFileSync(keep, 'utf8'), raw);
});

test('a filesystem without link support still uses exclusive creation', t => {
  const { locked, marker } = setup(t);
  const links = t.mock.method(fs, 'linkSync', () => { throw Object.assign(Error('No links'), { code: 'ENOTSUP' }); });
  locked(() => assert.equal(JSON.parse(fs.readFileSync(marker)).pid, process.pid));
  assert.equal(links.mock.callCount(), 1);
  assert.equal(fs.existsSync(marker), false);
});
