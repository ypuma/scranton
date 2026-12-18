// Includes SQLite checkpoints and scripted model turns. No credentials or external service.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startAgent, readAgentHistory } from '../src/core/agent/index.js';
import { createDurableRuntime } from '../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../src/core/llm/index.js';

const base = path.resolve('.scratch/workflow-benchmark');
await fs.mkdir(base, { recursive: true });
const model = getModel('openai', 'gpt-4o');
const read = id => ({ id, name: 'read', arguments: { path: 'example', limit: 6 } });
const edit = { id: 'change', name: 'edit', arguments: { path: 'example', oldText: 'original', newText: 'replacement' } };
const done = { text: 'Ready\n[TASK_COMPLETE]', usage: { input: 800, output: 16 } };
const batch = Array.from({ length: 10 }, (_, n) => read('probe-' + n));
const cases = {
  inspect: [{ toolCalls: batch }, done],
  revise: [{ toolCalls: [read('before'), edit, read('after')] }, done],
  finish: [{ ...done, usage: { input: model.contextWindow, output: 16 } }, { text: 'handoff' }],
};

async function measure(name, turns) {
  const root = await fs.mkdtemp(path.join(base, name + '-'));
  const runtime = await createDurableRuntime({ databasePath: path.join(root, 'db.sqlite'),
    markerDir: path.join(root, 'markers'), executorId: 'offline', appVersion: 'bench', env: {} });
  try {
    const file = path.join(root, 'example');
    const before = 'original\n' + 'x'.repeat(60) + '\nend';
    await fs.writeFile(file, before);
    const llm = createScriptedProvider(turns);
    const options = { runtime, cwd: root, hiveDir: root, model, llm, runId: 'bench', instanceId: 'worker',
      agentId: 'dwight', agentConfig: { tools: ['read', 'edit'] }, overview: false, message: 'Inspect the file.',
      invocationKey: name, sessionId: 'stable' };
    const start = performance.now();
    const runner = startAgent(options);
    const answer = await runner.done;
    const elapsed = performance.now() - start;
    assert.ok(answer.ok, answer.failure?.message);
    assert.equal(answer.keyword, 'TASK_COMPLETE');
    const history = await readAgentHistory(runtime, runner.workflowId);
    const results = history.filter(m => m.role === 'toolResult');
    if (name !== 'finish') {
      assert.deepEqual(results.map(r => r.toolCallId), turns[0].toolCalls.map(c => c.id));
      assert.ok(results.every(m => !m.isError));
      assert.equal(results[0].content, before);
    }
    const final = name === 'revise' ? before.replace('original', 'replacement') : before;
    assert.equal(await fs.readFile(file, 'utf8'), final);
    if (name === 'revise') assert.equal(results.at(-1).content, final);
    const calls = llm.calls.length;
    assert.deepEqual(await startAgent(options).done, answer);
    assert.equal(llm.calls.length, calls);
    const checksum = createHash('sha256').update(JSON.stringify([final, results, answer.text])).digest('hex');
    return { elapsed, calls, checksum };
  } finally {
    await runtime.shutdown();
    await fs.rm(root, { force: true, recursive: true });
  }
}

const runs = [];
for (const [name, turns] of Object.entries(cases)) {
  await measure(name, turns);
  const samples = [];
  for (let n = 0; n < 15; n++) samples.push(await measure(name, turns));
  assert.equal(new Set(samples.map(s => s.checksum)).size, 1);
  const sorted = samples.map(s => s.elapsed).sort((a, b) => a - b);
  runs.push({ name, medianMs: +sorted[7].toFixed(2), rangeMs: [sorted[0], sorted.at(-1)].map(n => +n.toFixed(2)),
    checksum: samples[0].checksum, calls: samples.map(s => s.calls).reduce((a, b) => a + b) });
}
console.log(JSON.stringify({ node: process.version, samples: 15, runs }, null, 2));
