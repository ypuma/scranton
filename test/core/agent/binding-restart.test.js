import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createDurableClient, createDurableRuntime } from '../../../src/core/durable/index.js';
import { registerAgentWorkflow, startAgent, shutdownAgentRuntimes } from '../../../src/core/agent/index.js';
import { getModel, createScriptedProvider } from '../../../src/core/llm/index.js';

const url = process.env.SCRANTON_TEST_DBOS_URL;
const base = path.resolve('.scratch/agent-tests');
const model = getModel('openai', 'gpt-4o');
const child = async (dir, mode, backend = 'sqlite') => {
  const options = { timeout: 45000, env: { ...process.env, SCRANTON_CREDENTIALS_DIR: path.join(dir, 'credentials'),
    PI_CODING_AGENT_DIR: path.join(dir, 'pi'), SCRANTON_FAKE_MODE: '0' } };
  await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--child', dir, mode, backend], options);
};

async function runChild(dir, mode, backend) {
  const common = { cwd: dir, hiveDir: dir, message: mode, model, agentId: 'dwight', overview: false };
  if (mode === 'first' || mode === 'second') {
    const llm = createScriptedProvider([{ text: mode }]);
    try {
      const result = await startAgent({ ...common, llm }).done;
      assert.equal(result.text, mode);
      assert.equal(llm.calls.length, 1);
    } finally { await shutdownAgentRuntimes(); }
    return;
  }
  const id = path.basename(dir);
  const config = { env: {}, hiveDir: dir, markerDir: path.join(dir, 'markers'),
    executorId: id, appVersion: 'binding-restart-v1', name: 'scranton-binding-test',
    systemDatabaseUrl: backend === 'dbos' ? url : undefined };
  const runtime = await createDurableRuntime(config);
  const jobs = ['a', 'b', 'c'].map(suffix => ({ ...common, workflowId: id + '-' + suffix, runtime,
    beforeRequest() {}, beforeTool() {}, onToolEnd() {}, sandbox: { spawn() { throw new Error('unexpected command'); } } }));
  if (mode === 'stop') {
    let calls = 0;
    const llm = { stream() {
      if (++calls === jobs.length) process.exit(77);
      return { async *[Symbol.asyncIterator]() { await delay(30000); } };
    } };
    await Promise.all(jobs.map(job => startAgent({ ...job, llm }).done));
    assert.fail('Simulated stop did not occur');
  }
  try {
    const fallback = createScriptedProvider([{ text: 'wrong' }]);
    registerAgentWorkflow(runtime, { llm: fallback });
    await runtime.launch();
    const [a, b, c] = jobs;
    const row = job => runtime.retrieveWorkflow(job.workflowId).getStatus();
    const llm = createScriptedProvider([{ text: 'a' }, { text: 'b' }]);
    const attach = job => startAgent({ ...job, llm }).done;
    // DBOS re-enqueues pending rows first. Wait until it has dispatched each.
    for (let i = 0; i < 200; i++) {
      const rows = await Promise.all(jobs.map(row));
      if (rows.every(r => r.status !== 'ENQUEUED')) break;
      await delay(50);
    }
    await delay(100);
    assert.equal((await row(b)).status, 'PENDING');
    if (mode === 'park') return;
    const invalid = await attach({ ...b, beforeTool: undefined });
    assert.equal(invalid.failure?.kind, 'binding_incompatible');
    assert.equal((await attach(a)).text, 'a');
    assert.equal((await row(b)).status, 'PENDING');
    assert.equal((await attach(b)).text, 'b');
    assert.equal(llm.calls.length, 2);
    assert.equal(fallback.calls.length, 0);
    assert.equal((await row(c)).status, 'PENDING');
    await runtime.cancelWorkflow(c.workflowId);
    await delay(50);
    assert.equal((await row(c)).status, 'CANCELLED');
    assert.equal((await row(a)).status, 'SUCCESS');
    assert.equal((await row(b)).status, 'SUCCESS');
  } finally { await runtime.shutdown(); }
}

async function setup(t) {
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'bind-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

if (process.argv[2] === '--child') {
  await runChild(...process.argv.slice(3));
} else {
  for (const backend of ['sqlite', 'dbos']) test(backend + ' recovers three interrupted workflows without crossing their tool controls',
    { timeout: 140000, skip: backend === 'dbos' && !url && 'disposable PostgreSQL required' }, async t => {
      const dir = await setup(t);
      await assert.rejects(child(dir, 'stop', backend), { code: 77 });
      await child(dir, 'park', backend);
      await child(dir, 'recover', backend);
    });
  test('an unkeyed task in another process receives a fresh invocation even when the previous task finished', async t => {
    const dir = await setup(t);
    await child(dir, 'first');
    await child(dir, 'second');
  });
  test('two runs in one process keep separate durable executor identities in the same hive', async t => {
    const dir = await setup(t);
    const client = await createDurableClient({ env: {}, hiveDir: dir });
    try {
      for (const runId of ['first', 'second']) {
        const runner = startAgent({ runId, cwd: dir, hiveDir: dir, model, message: runId, llm: createScriptedProvider([{ text: runId }]) });
        assert.equal((await runner.done).text, runId);
        assert.equal((await client.retrieveWorkflow(runner.workflowId).getStatus()).executorId, 'run:' + runId);
      }
    } finally {
      await client.shutdown();
      await shutdownAgentRuntimes();
    }
  });
}
