// Enforce work bounds and recovery properties, not timings that depend on the machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDurableRuntime, createDurableClient } from '../../../src/core/durable/index.js';
import { encode } from '../../../src/core/durable/shared.js';

const root = resolve('.scratch/durable-tests');
const hash = data => createHash('sha256').update(data).digest('hex');
const step = (id, index) => hash(JSON.stringify([id, index]));
const modern = (id, index) => hash(id) + '-' + step(id, index);

async function fixture(t) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'cost-'));
  const config = { hiveDir: dir, markerDir: join(dir, 'markers'), executorId: 'own', appVersion: 'bench', env: {} };
  mkdirSync(config.markerDir);
  const runtime = await createDurableRuntime(config);
  t.after(async () => { await runtime.shutdown(); rmSync(dir, { force: true, recursive: true }); });
  const insert = runtime.db.prepare('INSERT INTO workflows(id,name,args,executor,version,status,output) VALUES(?,?,?,?,?,?,?)');
  const op = runtime.db.prepare('INSERT INTO operations(workflow,position,name,output,error) VALUES(?,?,?,?,?)');
  function add(id, status, input = []) {
    insert.run(id, 'test', encode(input), 'other', '1', status, encode(true));
    op.run(id, 0, 'completed', encode(1), null);
  }
  return { runtime, config, add };
}

test('reopening a current database never walks all old operation positions, even with live markers', async t => {
  const { runtime, config, add } = await fixture(t);
  const live = modern('live', 1);
  runtime.transaction(() => {
    for (let i = 0; i < 100; i++) add('done-' + i, 'SUCCESS');
    add('live', 'PENDING');
  });
  const files = [live, modern('done-4', 9), modern('done-67', 0) + '.done', 'unrelated'];
  for (const file of files) writeFileSync(join(config.markerDir, file), 'file');
  const prepare = runtime.db.prepare.bind(runtime.db);
  let queries = 0;
  runtime.db.prepare = sql => {
    if (/SELECT.*FROM operations/i.test(sql)) queries++;
    return prepare(sql);
  };
  await runtime.launch();
  assert.deepEqual(readdirSync(config.markerDir).sort(), [live, 'unrelated'].sort());
  assert.equal(queries, 0);
});

test('legacy cleanup requires a committed position for a terminal workflow', async t => {
  const { runtime, config, add } = await fixture(t);
  add('old', 'CANCELLED');
  add('other', 'ERROR');
  add('live', 'PENDING');
  const kept = [step('old', 1), step('live', 0), step('live', 1) + '.done', modern('live', 0), hash('old') + '-unrelated'];
  const gone = [step('old', 0), step('old', 0) + '.done', modern('other', 0), modern('old', 5)];
  for (const name of [...kept, ...gone]) writeFileSync(join(config.markerDir, name), 'test');
  await runtime.launch();
  assert.deepEqual(readdirSync(config.markerDir).sort(), kept.sort());
});

test('status reads avoid the workflow input and listing uses one query for all entries', async t => {
  const { runtime, add } = await fixture(t);
  for (let i = 0; i < 6; i++) add('id-' + i, 'SUCCESS', ['x'.repeat(65536)]);
  const prepare = runtime.db.prepare.bind(runtime.db);
  let queries = 0;
  runtime.db.prepare = sql => {
    if (/SELECT.*FROM workflows/i.test(sql)) queries++;
    return prepare(sql);
  };
  const rows = await runtime.listWorkflows({ executorId: 'other' });
  assert.equal(rows.length, 6);
  assert.equal(queries, 1);
  assert.deepEqual(rows[1], await runtime.retrieveWorkflow('id-1').getStatus());
  assert.deepEqual({ ...runtime.row('id-2') }, { status: 'SUCCESS' });
});

test('terminal local results do not wait for a polling interval or need another query for input', async t => {
  const { runtime } = await fixture(t);
  runtime.registerWorkflow('simple', async wf => { await wf.now(); return 'ready'; });
  await runtime.launch();
  let polls = 0;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async () => { polls++; await wait(); };
  const handle = await runtime.startWorkflow('simple', { workflowId: 'demo' });
  const outputs = await Promise.all(Array.from({ length: 10 }, () => handle.getResult()));
  assert.deepEqual(outputs, Array(10).fill('ready'));
  assert.equal(polls, 0);
});

test('a stream stays closed and replayed events keep their original timestamp and values', async t => {
  const { runtime, add } = await fixture(t);
  add('id', 'PENDING');
  runtime.db.prepare('DELETE FROM operations WHERE workflow=?').run('id');
  const a = runtime.context('id');
  await a.setTimedEvent('phase', { value: 1 });
  const event = await runtime.getEvent('id', 'phase');
  assert.ok(Number.isFinite(Date.parse(event.ts)));
  assert.equal(event.value, 1);
  const b = runtime.context('id');
  await b.setTimedEvent('phase', { value: 2 });
  assert.deepEqual(await runtime.getEvent('id', 'phase'), event);
  await b.writeStream('items', 'one');
  await b.closeStream('items');
  await assert.rejects(b.writeStream('items', 'later'), /closed/i);
  assert.deepEqual(await Array.fromAsync(runtime.readStream('id', 'items')), [{ offset: 0, value: 'one' }]);
});

test('an idle message wait probes read-only, then consumes exactly once under a write transaction', async t => {
  const { runtime, config } = await fixture(t);
  const other = await createDurableClient(config);
  t.after(async () => { await other.shutdown(); });
  let checks = 0, polling = false;
  runtime.registerWorkflow('message', async wf => {
    const reply = await wf.recv('topic', { timeoutSeconds: 1 });
    return [reply, await wf.recv('topic', { timeoutSeconds: 0 })];
  });
  // While the first two polls are empty a second connection owns the writer.
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async () => {
    if (!polling) return wait();
    checks++;
    if (checks === 1) other.db.exec('BEGIN IMMEDIATE');
    else if (checks === 2) {
      other.db.exec('ROLLBACK');
      polling = false;
      await other.send('msg', 'arrived', 'topic');
    }
    await wait();
  };
  runtime.db.exec('PRAGMA busy_timeout=1');
  await runtime.launch();
  polling = true;
  const handle = await runtime.startWorkflow('message', { workflowId: 'msg' });
  // Await the local body to avoid using a result poll as the synthetic message wait.
  await runtime.running.get('msg');
  assert.equal(checks, 2);
  assert.deepEqual(await handle.getResult(), ['arrived', null]);
});

test('pending, executor and literal stream filters all search indexes before returning rows', async t => {
  const { runtime, add } = await fixture(t);
  add('old/one', 'SUCCESS');
  add('new/two', 'PENDING');
  const prepare = runtime.db.prepare.bind(runtime.db);
  const plans = [];
  runtime.db.prepare = sql => {
    const statement = prepare(sql);
    if (!/SELECT.*FROM workflows/.test(sql)) return statement;
    return { all(...args) {
      plans.push(prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail));
      return statement.all(...args);
    } };
  };
  for (const filter of [{ status: 'PENDING' }, { executorId: 'other' }, { prefixes: ['old/', 'new/'] }, { workflowId: 'old/one' }]) {
    const rows = await runtime.listWorkflows(filter);
    assert.ok(rows.length);
  }
  assert.equal(plans.length, 4);
  for (const reasons of plans) {
    assert.ok(reasons.some(text => text.includes('SEARCH workflows')), reasons.join(', '));
    assert.ok(!reasons.some(text => text.includes('SCAN workflows')), reasons.join(', '));
  }
});

test('full stream pages let a timer run without fetching the next page ahead', async t => {
  const { runtime, add } = await fixture(t);
  add('done', 'SUCCESS');
  const append = runtime.db.prepare('INSERT INTO streams VALUES (?,?,?,?,0)');
  runtime.transaction(() => {
    for (let i = 0; i < 2048; i++) append.run('done', 'output', i, encode(i));
  });
  let read = 0;
  const tick = new Promise(resolve => setImmediate(() => resolve(read)));
  for await (const { offset, value } of runtime.readStream('done', 'output')) {
    assert.equal(offset, read);
    assert.equal(value, read++);
  }
  assert.equal(read, 2048);
  assert.equal(await tick, 256);
});

test('two observers may shut down the same SQLite reader concurrently', async t => {
  const { config } = await fixture(t);
  const reader = await createDurableClient(config);
  await Promise.all([reader.shutdown(), reader.shutdown()]);
});
