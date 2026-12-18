// Compare the cost of reopening a populated database and running tool-shaped operations.
// Each sample has its own scratch directory. No model or network requests.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createDurableRuntime } from '../src/core/durable/index.js';
import { encode } from '../src/core/durable/shared.js';

const root = resolve('.scratch/durable-benchmark');
mkdirSync(root, { recursive: true });
const hash = value => createHash('sha256').update(value).digest('hex');
const name = (id, position, legacy = false) => (legacy ? '' : hash(id) + '-') + hash(JSON.stringify([id, position]));
const samples = Number(process.argv[2] ?? 7);
if (!Number.isInteger(samples) || samples < 1) throw Error('Expected a positive sample count');

async function measure(test) {
  const directory = mkdtempSync(join(root, 'sample-'));
  const config = { hiveDir: directory, markerDir: join(directory, 'markers'), executorId: 'offline', appVersion: 'bench', env: {} };
  const runtime = await createDurableRuntime(config);
  try {
    mkdirSync(config.markerDir, { recursive: true });
    const insert = runtime.db.prepare('INSERT INTO workflows(id,name,args,executor,version,status,output) VALUES(?,?,?,?,?,?,?)');
    const step = runtime.db.prepare('INSERT INTO operations(workflow,position,name,output,error) VALUES(?,?,?,?,?)');
    const data = encode([]);
    if (test.startsWith('launch-')) {
      const expected = name('live', 0);
      runtime.transaction(() => {
        for (let i = 0; i < 80; i++) {
          const id = 'old-' + i;
          insert.run(id, 'test', data, 'old', '1', 'SUCCESS', data);
          for (let n = 0; n < 200; n++) step.run(id, n, 'step-' + n, data, null);
        }
        insert.run('live', 'test', data, 'other', '1', 'PENDING', data);
      });
      if (test !== 'launch-empty') {
        writeFileSync(join(config.markerDir, expected), 'pending');
        writeFileSync(join(config.markerDir, name('old-79', 199, test === 'launch-legacy')), 'stale');
      }
      const start = performance.now();
      await runtime.launch();
      const elapsed = performance.now() - start;
      const kept = readdirSync(config.markerDir);
      assert.deepEqual(kept, test === 'launch-empty' ? [] : [expected]);
      const rows = await runtime.listWorkflows();
      assert.equal(rows.length, 81);
      return { elapsed, checksum: hash(JSON.stringify([rows, kept])) };
    }

    if (test.startsWith('stream-')) {
      const initial = Number(test.slice('stream-'.length));
      const seed = runtime.db.prepare('INSERT INTO streams(workflow,key,offset,value,closed) VALUES(?,?,?,?,0)');
      runtime.transaction(() => {
        for (let n = 0; n < initial; n++) seed.run('append', 'output', n, data);
      });
      runtime.registerWorkflow('append', async wf => wf.runStep(async () => {
        const start = performance.now();
        for (let i = 0; i < 64; i++) await wf.writeStream('output', i);
        return performance.now() - start;
      }, { name: 'stream' }));
      await runtime.launch();
      const elapsed = await (await runtime.startWorkflow('append', { workflowId: 'append' })).getResult();
      const items = await Array.fromAsync(runtime.readStream('append', 'output', { fromOffset: initial }));
      assert.deepEqual(items.map(row => row.value), Array.from({ length: 64 }, (_, n) => n));
      return { elapsed, checksum: hash(JSON.stringify(items)) };
    }

    let executed = 0;
    const steps = test === 'roundtrip' ? 0 : 40;
    const dataBytes = test === 'xlarge-input' ? 4096 * 1024 : test === 'large-input' ? 512 * 1024 : 512;
    const payload = 'x'.repeat(dataBytes);
    runtime.registerWorkflow('work', async (wf, input) => {
      for (let i = 0; i < steps; i++) {
        const name = 'tool:0:' + i;
        const detail = { phase: 'tool_call', detail: { step: name, tool: 'read' } };
        if (wf.setTimedEvent) await wf.setTimedEvent('agent_state', detail);
        else await wf.setEvent('agent_state', { ...detail, ts: new Date(await wf.now()).toISOString() });
        const text = await wf.runStep(() => { executed++; return input.slice(i, i + 32); }, { name });
        await wf.writeStream('history', { text });
        await wf.runStep(() => false, { name: name + ':end' });
      }
      return input.length;
    });
    await runtime.launch();
    const start = performance.now();
    const handle = await runtime.startWorkflow('work', { workflowId: 'work' }, payload);
    const answer = await handle.getResult();
    const elapsed = performance.now() - start;
    assert.equal(answer, dataBytes);
    const history = await Array.fromAsync(runtime.readStream('work', 'history'));
    assert.equal(history.length, steps);
    assert.deepEqual(history.map(e => e.value.text), Array(steps).fill('x'.repeat(32)));
    if (steps) {
      const state = await runtime.getEvent('work', 'agent_state');
      assert.equal(state.detail.step, 'tool:0:39');
      assert.ok(Number.isFinite(Date.parse(state.ts)));
    }
    const replay = await runtime.startWorkflow('work', { workflowId: 'work' }, 'never');
    assert.equal(await replay.getResult(), dataBytes);
    assert.equal(executed, steps);
    const operations = runtime.db.prepare('SELECT COUNT(*) AS n FROM operations').get().n;
    return { elapsed, operations, checksum: hash(JSON.stringify([history, answer])) };
  } finally {
    await runtime.shutdown();
    rmSync(directory, { force: true, recursive: true });
  }
}

const cases = process.argv.length > 3 ? process.argv.slice(3)
  : ['launch-empty', 'launch-current', 'launch-legacy', 'stream-100', 'stream-10000', 'roundtrip', 'small-input', 'large-input'];
const runs = [];
for (const test of cases) {
  const warmup = await measure(test);
  const values = [];
  for (let i = 0; i < samples; i++) {
    const run = await measure(test);
    assert.equal(run.checksum, warmup.checksum);
    assert.equal(run.operations, warmup.operations);
    values.push(run.elapsed);
  }
  values.sort((a,b) => a - b);
  runs.push({ test, medianMs: values[Math.floor(values.length / 2)], maxMs: values.at(-1), operations: warmup.operations, checksum: warmup.checksum, values });
}
console.log(JSON.stringify({ node: process.version, samples, runs }, null, 2));
