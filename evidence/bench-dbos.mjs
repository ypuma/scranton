// Optional. Use only a disposable SCRANTON_TEST_DBOS_URL, as in the DBOS tests.
// Compare the handle returned on start with an independent reader of the same job.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDurableRuntime, createDurableClient } from '../src/core/durable/index.js';

const url = process.env.SCRANTON_TEST_DBOS_URL;
if (!url) throw Error('A disposable SCRANTON_TEST_DBOS_URL is required');
const count = Number(process.argv[2] ?? 7);
if (!Number.isSafeInteger(count) || count < 1) throw Error('Expected a positive sample count');
const config = { env: {}, systemDatabaseUrl: url, name: 'scranton-dbos-bench',
  appVersion: 'scranton-dbos-bench-v1', executorId: randomUUID() };
const runtime = await createDurableRuntime(config);
const samples = [];
let client;
const elapsed = start => Math.round((performance.now() - start) * 100) / 100;
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const started = new Map(), release = Promise.withResolvers();
const streams = process.argv.includes('--streams');

async function streamCosts() {
  const cases = [];
  for (const length of [4, 64, 1024]) {
    const id = randomUUID();
    await (await runtime.startWorkflow('stream', { workflowId: id }, length)).getResult();
    for (const skip of [length - 2, length, length * 2 + 1]) {
      const trials = { linear: [], seek: [] };
      for (let i = 0; i <= count; i++) {
        for (const mode of i % 2 ? ['linear', 'seek'] : ['seek', 'linear']) {
          const start = performance.now();
          const fromOffset = mode === 'seek' ? await client.seekStream(id, 'output', skip) : 0;
          let total = fromOffset, delivered = 0;
          for await (const { offset, value } of client.readStream(id, 'output', { fromOffset })) {
            assert.equal(value.i, offset);
            assert.equal(total++, offset);
            if (offset >= skip) delivered++;
          }
          if (i) trials[mode].push(elapsed(start));
          assert.equal(total, length);
          assert.equal(delivered, Math.max(length - skip, 0));
        }
      }
      cases.push({ length, skip, linearMs: median(trials.linear), seekMs: median(trials.seek), trials });
    }
  }
  return cases;
}
try {
  runtime.registerWorkflow('work', async (wf, ms) => {
    await wf.setEvent('ready', true);
    return wf.runStep(async () => {
      if (ms === -1) { started.get(wf.workflowId).resolve(); await release.promise; }
      else await delay(ms);
      return 'finished';
    }, { name: 'work' });
  });
  if (streams) runtime.registerWorkflow('stream', async (wf, n) => {
    await wf.runStep(async () => {
      for (let i = 0; i < n; i++) await wf.writeStream('output', { i, delta: 'x'.repeat(256) });
    }, { name: 'produce' });
    await wf.closeStream('output');
    return true;
  });
  await runtime.launch();
  client = await createDurableClient(config);
  const readers = streams ? await streamCosts() : undefined;
  for (const ms of [3, 1100]) {
    const results = [];
    for (let i = 0; i <= count; i++) {
      const id = randomUUID();
      const start = performance.now();
      const handle = await runtime.startWorkflow('work', { workflowId: id }, ms);
      const wait = async h => { assert.equal(await h.getResult(), 'finished'); return elapsed(start); };
      const [local, remote] = await Promise.all([wait(handle), wait(client.retrieveWorkflow(id))]);
      assert.equal((await handle.getStatus()).status, 'SUCCESS');
      assert.equal(await handle.getResult(), 'finished');
      if (i) results.push({ local, remote });
    }
    samples.push({ workMs: ms, local: median(results.map(r => r.local)), remote: median(results.map(r => r.remote)), results });
  }

  // An external cancellation must still reach a local reader even while the body
  // is deliberately blocked, without having to release the body to see it.
  const id = randomUUID();
  started.set(id, Promise.withResolvers());
  const handle = await runtime.startWorkflow('work', { workflowId: id }, -1);
  await started.get(id).promise;
  const wait = assert.rejects(handle.getResult(), /cancel/i);
  const start = performance.now();
  await client.cancelWorkflow(id);
  const timeout = setTimeout(() => release.resolve(), 5000);
  try {
    await wait;
    assert.ok(elapsed(start) < 5000, 'Result reader depended on the blocked local body');
    assert.equal((await handle.getStatus()).status, 'CANCELLED');
    console.log(JSON.stringify({ node: process.version, count, samples, readers, externalCancellationMs: elapsed(start) }, null, 2));
  } finally { clearTimeout(timeout); }
} finally {
  release.resolve();
  await client?.shutdown();
  await runtime.shutdown();
}
