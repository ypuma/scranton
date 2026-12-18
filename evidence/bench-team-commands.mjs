// Same Mac and Seatbelt policy for both runners. The control launches a
// fixed printf without monitoring. No project, sessions or provider calls.
import { subscribe } from 'node:diagnostics_channel';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'darwin');
const repo = path.resolve(import.meta.dirname, '..');
const source = process.argv[2] ? path.join(fs.realpathSync(process.argv[2]), 'Contents/Resources/app') : repo;
const samples = +(process.argv[3] ?? 201);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 1000);
const parent = path.join(repo, '.scratch/team-commands');
fs.mkdirSync(parent, { recursive: true });
const folder = fs.mkdtempSync(path.join(parent, 'bench-'));
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin' };
for (const name of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR']) {
  fs.mkdirSync(env[name] = process.env[name] = path.join(folder, name));
}
const { runTool } = await import(pathToFileURL(path.join(source, 'src/core/tools/index.js')));
const { createSandbox, createOwnedDirectory } = await import(pathToFileURL(path.join(source, 'src/core/sandbox-native/index.js')));
const worktree = createOwnedDirectory(path.join(folder, 'workspace'));
const tempDir = createOwnedDirectory(path.join(folder, 'temp'));
const sandbox = createSandbox({ worktree, tempDir, env, network: false });
const visible = groups => groups.filter(id => {
  try { process.kill(-id, 0); return true; }
  catch (error) {
    // Darwin can return EPERM during the brief exit/reap window.
    if (error.code === 'EPERM') return true;
    assert.equal(error.code, 'ESRCH');
    return false;
  }
});
const descriptors = () => fs.readdirSync('/dev/fd').length;
const quantile = (a, q) => +a.toSorted((a, b) => a - b)[Math.ceil(a.length * q) - 1].toFixed(3);
const elapsed = { control: [], monitored: [] };
const sync = { control: [], monitored: [] };
const lag = monitorEventLoopDelay({ resolution: 1 });
let surveys = 0;
subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => { if (child.spawnfile === '/bin/ps') surveys++; });
});
let groups = [], count = 0, peak = 0, highWater = 0;
async function run(kind) {
  const started = performance.now();
  const result = await runTool('bash', { command: 'printf ok', timeout: 5 }, {
    root: worktree, allow: ['bash'], env, spawn: (file, argv, options) => {
      if (kind === 'control') delete options.trackCommand;
      const start = performance.now();
      const child = sandbox.spawn(file, argv, options);
      sync[kind].push(performance.now() - start);
      groups.push(child.pid);
      return child;
    },
  });
  const ms = performance.now() - started;
  assert.equal(result.isError, false, result.content);
  assert.equal(result.content, 'ok');
  return ms;
}
try {
  sandbox.prepare();
  for (let i = 0; i < 6; i++) await run(i % 2 ? 'control' : 'monitored');
  await delay(350);
  surveys = 0;
  sync.control.length = sync.monitored.length = 0;
  const initial = descriptors();
  lag.enable();
  for (let i = 0; i < samples; i++) {
    for (const kind of i % 2 ? ['control', 'monitored'] : ['monitored', 'control']) elapsed[kind].push(await run(kind));
    count += 2;
    groups = visible(groups);
    peak = Math.max(peak, groups.length);
    highWater = Math.max(highWater, descriptors());
  }
  for (let n = 0; n < 100 && groups.length; n++) { await delay(20); groups = visible(groups); }
  await delay(100);
  lag.disable();
  const loopMs = { p95: lag.percentile(95) / 1e6, max: lag.max / 1e6 };
  const final = descriptors();
  const stats = Object.fromEntries(Object.entries(elapsed).map(([k, ms]) => [k, { p50: quantile(ms, .5), p95: quantile(ms, .95), syncP50: quantile(sync[k], .5), syncP95: quantile(sync[k], .95) }]));
  console.log(JSON.stringify({ count, samples, node: process.version, initial, final, highWater, peak, remaining: groups.length, surveys, loopMs, stats, elapsed }));
  assert.equal(groups.length, 0);
  assert.ok(final <= initial + 1, 'file descriptors did not return to baseline');
} finally {
  await sandbox.dispose();
  fs.rmSync(folder, { recursive: true, force: true });
}
