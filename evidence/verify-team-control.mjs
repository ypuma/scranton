// Real owner records, stop route and consumer in a disposable chat. Drive
// the 250 ms consumer directly so the one-shot fault cases are repeatable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] || '.');
const repeats = Number(process.argv[3] || 200);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0);
const base = resolve('.scratch/team-controls');
fs.mkdirSync(base, { recursive: true });
const folder = fs.mkdtempSync(join(base, 'case-'));
process.env.SCRANTON_CREDENTIALS_DIR = join(folder, 'credentials');
process.env.PI_CODING_AGENT_DIR = join(folder, 'empty');
const source = name => import(pathToFileURL(join(root, 'src', name + '.js')));
const { acquireRunLease, releaseRunLease } = await source('core/run-lease');
const { pollStop } = await source('core/file-control');
const { createControl } = await source('server/control');
const hive = join(folder, 'hive');
const owner = join(hive, 'control', 'owner.json');
const request = join(hive, 'control', 'stop.json');
const control = createControl({ hive, workspace: folder, auth: { close() {} } });
const acquire = runId => acquireRunLease(hive, { runId, mode: 'run', startedAt: new Date().toISOString() });
const result = { os: process.platform, node: process.version, repeats, cases: {}, idle: {}, accepted: 0, failed: 0 };

async function send(runId) {
  const req = Readable.from([Buffer.from(JSON.stringify({ runId }))]);
  req.headers = { 'x-scranton-client': '1', 'content-type': 'application/json' };
  req.socket = { localPort: 80, remoteAddress: '127.0.0.1' };
  req.method = 'POST';
  let status;
  await control.handle(req, { writeHead(code) { status = code; }, end() {} }, '/api/runs/stop');
  assert.equal(status, 202);
  result.accepted++;
}

function watch(runId) {
  const interval = globalThis.setInterval;
  const call = { count: 0 };
  try {
    globalThis.setInterval = fn => { call.tick = fn; };
    pollStop(hive, runId, () => call.count++, () => {});
    return call;
  } finally { globalThis.setInterval = interval; }
}

function fault(stage) {
  const operation = stage === 'remove' ? 'rmSync' : 'readFileSync';
  const file = ['attach', 'owner'].includes(stage) ? owner : request;
  const original = fs[operation];
  let pending = true;
  fs[operation] = (name, ...args) => {
    if (pending && file === name) {
      pending = false;
      throw Object.assign(Error('test I/O fault'), { code: 'EIO' });
    }
    return original(name, ...args);
  };
  return () => { fs[operation] = original; };
}

function check(stage, good) {
  const row = result.cases[stage] ??= { passed: 0, failed: 0 };
  if (good) row.passed++;
  else { row.failed++; result.failed++; }
}

try {
  const initial = acquire('idle');
  const idle = watch(initial.runId);
  const old = fs.readFileSync, stat = fs.lstatSync;
  let reads = 0, stats = 0;
  try {
    fs.readFileSync = (...args) => { reads++; return old(...args); };
    fs.lstatSync = (...args) => { stats++; return stat(...args); };
    const t = performance.now();
    for (let i = 0; i < 10000; i++) idle.tick();
    result.idle = { ticks: 10000, reads, stats, ms: +(performance.now() - t).toFixed(2) };
  } finally { fs.readFileSync = old; fs.lstatSync = stat; }
  releaseRunLease(hive, initial.token);
  for (let i = 0; i < repeats; i++) {
    for (const stage of ['attach', 'owner', 'request', 'remove', 'replace']) {
      const id = 'test-' + i + '-' + stage;
      const first = acquire(id);
      let last = first;
      const reset = stage === 'attach' ? fault(stage) : () => {};
      let reader;
      try { reader = watch(id); } finally { reset(); }
      if (stage === 'replace') {
        releaseRunLease(hive, first.token);
        last = acquire(id);
      }
      const actual = stage === 'replace' ? watch(id) : reader;
      await send(id);
      const restore = ['attach', 'replace'].includes(stage) ? () => {} : fault(stage);
      try { reader.tick(); } finally { restore(); }
      actual.tick();
      actual.tick();
      check(stage, actual.count === 1 && (reader === actual || reader.count === 0) && !fs.existsSync(request));
      releaseRunLease(hive, last.token);
      fs.rmSync(request, { force: true });
    }
    const own = acquire('stale');
    fs.writeFileSync(request, JSON.stringify({ v: 1, runId: own.runId, ts: '2000-01-01T00:00:00.000Z' }));
    const worker = watch(own.runId);
    worker.tick();
    check('stale', worker.count === 0);
    releaseRunLease(hive, own.token);
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.failed || result.idle.reads || result.idle.stats) process.exitCode = 1;
} finally {
  await control.close();
  fs.rmSync(folder, { recursive: true, force: true });
}
