import { isolationTestEnv } from './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { monitorPipelineChild } from '../../src/core/pipeline-process.js';
import { createPipelineSupervisor } from '../../src/core/pipeline-supervisor.js';
import { execPipeline, probePipeline, spawnPipeline } from '../../src/core/pipeline-command.js';

function engine(t, source) {
  const base = path.resolve('.scratch/pipeline/process');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'command.cjs');
  fs.writeFileSync(file, source);
  const spec = { argv: [process.execPath, file] };
  const env = isolationTestEnv({ SCRANTON_PIPELINE_COMMAND: JSON.stringify(spec.argv) });
  return { dir, file, spec, env, run: options => execPipeline(spec, ['version'], { env, ...options }) };
}

test('split UTF-8 is lossless in both JSON and diagnostic pipes', async t => {
  const { run } = engine(t, String.raw`const data = Buffer.from('{"name":"🛠 für Zürich"}');
    process.stdout.write(data.subarray(0, 10));
    process.stderr.write(data.subarray(0, 10));
    setTimeout(() => {
      process.stderr.write(data.subarray(10));
      process.stdout.write(data.subarray(10));
    }, 75);`);
  const result = await run();
  assert.equal(result.error, null);
  assert.deepEqual(result.value, { name: '🛠 für Zürich' });
  assert.equal(result.stderr, '{"name":"🛠 für Zürich"}');
});

test('ill-formed UTF-8 must not silently change a field of an otherwise valid object', async t => {
  const { run } = engine(t, `process.stdout.write('{"version":"');
    process.stdout.write(Buffer.from([0xff])); process.stdout.write('"}');`);
  const result = await run();
  assert.equal(result.value, null);
  assert.match(result.error, /UTF-8/);
});

test('an oversized response cannot be interpreted as a different, valid JSON suffix', async t => {
  const { run } = engine(t, `process.stdout.write('not json' + '{"version":"ok"}'.padStart(1024 * 1024));`);
  const result = await run();
  assert.equal(result.value, null);
  assert.match(result.error, /exceed|limit/);
});

test('a complete object exactly at the response limit is accepted', async t => {
  const { run } = engine(t, `process.stdout.write('{"version":"valid"}'.padStart(1024 * 1024));`);
  const result = await run();
  assert.deepEqual(result.value, { version: 'valid' });
});

test('a detached descendant retaining the pipes cannot hold a completed command open', async t => {
  const { run } = engine(t, `const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2400)'],
      { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }).unref();
    console.log(JSON.stringify({version:'drained'}));`);
  const started = performance.now();
  const result = await run({ timeoutMs: 1800 });
  assert.ok(performance.now() - started < 1650);
  assert.deepEqual(result.value, { version: 'drained' });
  assert.equal(result.error, null);
});

test('a late timeout never exposes an apparent success', async t => {
  const { run } = engine(t, `console.log('{"version":"early"}'); setTimeout(() => {}, 6000);`);
  const result = await run({ timeoutMs: 300 });
  assert.match(result.error, /timed out/);
  assert.equal(result.value, null);
});

test('aborted callers cannot poison or reuse a successful version probe', async t => {
  const { env } = engine(t, `console.log('{"version":"once"}');`);
  const original = await probePipeline({ env });
  assert.equal(original.version, 'once');
  const aborted = await probePipeline({ env, signal: AbortSignal.abort() });
  assert.equal(aborted.available, false);
  assert.match(aborted.reason, /cancel/);
  assert.equal((await probePipeline({ env })).available, true);
});

test('a new executable script at the same path invalidates the probe immediately', async t => {
  const { env, file } = engine(t, `console.log('{"version":"one"}');`);
  assert.equal((await probePipeline({ env })).version, 'one');
  fs.writeFileSync(file, `console.log('{"version":"upgraded"}');`);
  assert.equal((await probePipeline({ env })).version, 'upgraded');
  fs.unlinkSync(file);
  assert.equal((await probePipeline({ env })).available, false);
});

async function exists(file) {
  const started = performance.now();
  while (!fs.existsSync(file)) {
    if (performance.now() - started > 3000) assert.fail('Timed out waiting for child');
    await sleep(10);
  }
}

for (const cooperates of [true, false]) test('guarded worker ' + (cooperates ? 'can finish accounting before cancellation' : 'is stopped if it ignores EOF'), async t => {
  const { dir, spec, env } = engine(t, `const fs = require('node:fs');
    process.stdin.resume();
    process.stdin.on('end', () => {
      if (${cooperates}) setTimeout(() => { fs.writeFileSync(process.argv[2], 'settled'); process.exit(0); }, 40);
    });
    fs.writeFileSync(process.argv[2] + '.started', '');
    setTimeout(() => {}, 8000);`);
  const marker = path.join(dir, 'marker');
  const stop = new AbortController();
  const child = spawnPipeline(spec, [marker], env);
  const started = performance.now();
  const task = monitorPipelineChild(child, { label: 'Worker', guarded: true, signal: stop.signal, graceMs: 300, timeoutMs: 3500 });
  await exists(marker + '.started');
  stop.abort();
  const result = await task;
  assert.equal(result.error, 'Worker cancelled');
  assert.equal(result.value, null);
  assert.equal(fs.existsSync(marker), cooperates);
  assert.ok(performance.now() - started < 4500);
  assert.ok(child.exitCode != null || child.signalCode != null);
});

test('one cancelled probe cannot stop another caller or hide a later upgrade', async t => {
  const { env } = engine(t, `setTimeout(() => console.log('{"version":"fresh"}'), 80);`);
  const stop = new AbortController();
  const one = probePipeline({ env, signal: stop.signal });
  const two = probePipeline({ env });
  stop.abort();
  assert.equal((await one).available, false);
  assert.equal((await two).version, 'fresh');
});

function storedRun(t, script) {
  const { dir, env } = engine(t, `const fs = require('node:fs');
    if (process.argv[2] === 'version') { console.log('{"version":"one"}'); process.exit(0); }
    const root = process.argv[4] + '/';
    const status = JSON.parse(fs.readFileSync(root + 'status.json', 'utf8'));
    fs.appendFileSync(root + 'commands', process.argv[2] + '\\n');
    ${script}`);
  const chat = { projectId: 'project', id: 'mychat' }, id = 'test1234';
  const base = path.join(dir, 'projects', chat.projectId, 'chats', chat.id, 'pipeline');
  const run = path.join(base, 'runs', id);
  fs.mkdirSync(run, { recursive: true });
  const status = { schema: 1, run_id: id, status: 'running' };
  fs.writeFileSync(path.join(run, 'status.json'), JSON.stringify(status));
  const service = createPipelineSupervisor({ env, dataDir: dir, auth: { listAccounts: async () => [] } });
  t.after(() => service.close());
  return { service, run, chat, id, status, inspect: () => service.inspect(chat, id),
    commands: () => fs.readFileSync(path.join(run, 'commands'), 'utf8').trim().split('\n') };
}

test('shutdown waits for a dispatched deferred cancellation to finish', async t => {
  const f = storedRun(t, `setTimeout(() => {
    status.status = 'cancelled';
    fs.writeFileSync(root + 'status.json', JSON.stringify(status));
    console.log(JSON.stringify(status));
    process.exitCode = 6;
  }, 250);`);
  fs.writeFileSync(path.join(f.run, 'cancel.requested'), '');
  const view = f.inspect();
  await exists(path.join(f.run, 'commands'));
  await f.service.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.run, 'status.json'))).status, 'cancelled');
  assert.equal((await view).status.status, 'cancelled');
  assert.deepEqual(f.commands(), ['cancel']);
});

test('repeated reads share an owner check but a durable cancel bypasses the result immediately', async t => {
  const f = storedRun(t, `if (process.argv[2] === 'cancel') {
    status.status = 'cancelled';
    fs.writeFileSync(root + 'status.json', JSON.stringify(status));
  }
  console.log(JSON.stringify(status));`);
  await Promise.all([f.inspect(), f.inspect()]);
  for (let i = 0; i < 10; i++) assert.equal((await f.inspect()).status.status, 'running');
  assert.deepEqual(f.commands(), ['status']);
  fs.writeFileSync(path.join(f.run, 'cancel.requested'), '');
  assert.equal((await f.inspect()).status.status, 'cancelled');
  assert.deepEqual(f.commands(), ['status', 'cancel']);
});

test('an unavailable owner probe keeps the saved state readable but cannot authorize a transition', async t => {
  const f = storedRun(t, `console.log('unavailable');`);
  const view = await f.inspect();
  assert.equal(view.status.status, 'running');
  assert.match(view.stderrTail, /owner/i);
  await assert.rejects(() => f.service.action(f.chat, f.id, 'cancel', {}), { status: 503 });
  assert.deepEqual(f.commands(), ['status', 'status']);
});

test('split and clipped Pipeline diagnostics mask known values before publication', async t => {
  const credential = 'not-real-über-hidden-marker';
  const after = 'x'.repeat(8170) + ' done\n';
  const { spec, env } = engine(t, 'process.stderr.write("first\\nnot-real-über-");setTimeout(() => { process.stderr.write(' +
    JSON.stringify('hidden-marker' + after) + '); console.log(\'{"value":7}\'); }, 50)');
  const child = spawnPipeline(spec, [], env);
  const seen = [];
  const out = await monitorPipelineChild(child, { diagnosticValues: [credential], onStderr: text => seen.push(text) });
  assert.equal(out.value.value, 7);
  assert.match(out.stderr, / done\n$/);
  for (const text of [...seen, out.stderr]) {
    assert.ok(text.length <= 8192);
    assert.ok(!text.includes('not-real') && !text.includes('marker'), 'partial value exposed');
  }
  assert.ok(seen.some(text => text.includes('first')));
});

test('visible Pipeline controls match the Python status contract while arbitrary fields remain masked', async () => {
  const { publicRecord, pipelineView } = await import('../../src/core/pipeline-records.js');
  const { maskValues } = await import('../../src/core/diagnostic-secrets.js');
  const sample = JSON.parse(fs.readFileSync(new URL('./fixtures/public-status.json', import.meta.url), 'utf8'));
  const keys = new Set(sample.known);
  const show = data => publicRecord({ status: data }, text => maskValues(text, keys, '[REDACTED]'), keys, pipelineView).status;
  assert.deepEqual(show(sample.input), sample.expected);
  const exact = 'abcd'.repeat(16);
  keys.add(exact);
  const result = show({ status: 'foo-cred', pending: { gate: 'foo-cred', digest: exact } });
  assert.equal(result.status, '[REDACTED]');
  assert.equal(result.pending.gate, '[REDACTED]');
  assert.equal(result.pending.digest, '[REDACTED]');
});
