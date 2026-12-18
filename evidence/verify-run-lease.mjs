// Kill a client before and after each ownership publication. The parent
// checks recoverability before taking a fresh lease for the same run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = resolve('.scratch/run-lease-cuts');
fs.mkdirSync(base, { recursive: true });
const root = resolve(process.argv[2] || '.');
const [name, cut] = process.argv.slice(3);
const dir = name && /^cut-[a-zA-Z0-9]+$/.test(name) ? join(base, name) : null;
process.env.SCRANTON_CREDENTIALS_DIR = join(dir || base, 'keys');
process.env.PI_CODING_AGENT_DIR = join(dir || base, 'empty');
const core = file => import(pathToFileURL(join(root, 'src/core', file + '.js')));
const { acquireRunLease, readRunLease, startRunHeartbeat, releaseRunLease, runOwnerStatus } = await core('run-lease');
const take = hive => acquireRunLease(hive, { mode: 'pipeline', runId: 'test1234' }, { heartbeat: true });

if (dir) {
  const events = [];
  function track(label) {
    events.push(label);
    if (events.length === Number(cut)) process.kill(process.pid, 'SIGKILL');
  }
  for (const op of ['openSync', 'closeSync', 'linkSync', 'writeFileSync', 'renameSync', 'rmSync', 'fsyncSync']) {
    const original = fs[op];
    fs[op] = (file, ...args) => {
      if (op === 'openSync' && args[0] !== 'wx') return original(file, ...args);
      const what = op + ' ' + (typeof file === 'number' ? 'descriptor' : basename(file).replace(/\..*\.tmp$/, '.tmp'));
      track('before ' + what);
      const result = original(file, ...args);
      track('after ' + what);
      return result;
    };
  }
  const lease = take(dir);
  startRunHeartbeat(dir, lease.token)();
  releaseRunLease(dir, lease.token);
  process.stdout.write(JSON.stringify(events));
} else {
  const { recoverOrphan } = await core('run-recovery');
  const result = { node: process.version, os: process.platform, recovered: 0, empty: 0, failures: [] };
  let events = [];
  for (let i = 0; i <= events.length; ++i) {
    const hive = fs.mkdtempSync(join(base, 'cut-'));
    try {
      const child = spawnSync(process.execPath, [process.argv[1], root, basename(hive), String(i)], { encoding: 'utf8', timeout: 10000 });
      if (!i) {
        assert.equal(child.status, 0, child.stderr);
        events = JSON.parse(child.stdout);
        assert.ok(events.length > 12);
        continue;
      }
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      const owner = readRunLease(hive);
      if (owner?.recoveryRequired || owner && runOwnerStatus(hive) !== 'gone') {
        result.failures.push({ i, event: events[i - 1], state: owner?.recoveryRequired ? 'invalid' : 'unknown' });
        continue;
      }
      if (owner) {
        await recoverOrphan(hive, owner.runId, 'Test interruption', undefined, { automatic: true });
        result.recovered++;
      } else result.empty++;
      assert.equal(readRunLease(hive), null);
      const next = take(hive);
      const stop = startRunHeartbeat(hive, next.token);
      if (owner) releaseRunLease(hive, owner.token);
      assert.equal(runOwnerStatus(hive), 'alive');
      stop();
      releaseRunLease(hive, next.token);
      assert.equal(readRunLease(hive), null);
    } finally { fs.rmSync(hive, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify({ cuts: events.length, ...result }, null, 2));
  assert.equal(result.recovered + result.empty + result.failures.length, events.length);
  if (result.failures.length) process.exitCode = 1;
}
