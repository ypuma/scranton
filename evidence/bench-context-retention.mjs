// Follow a deterministic reader through the same file sequences in each
// trusted checkout. Input usage is simulated from JSON size. This measures
// observable bytes and requests, not provider tokens or a model's choices.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = resolve('.scratch/context-comparison');
await mkdir(base, { recursive: true });

async function measure(where) {
  const load = name => import(pathToFileURL(resolve(where, 'src/core', name + '.js')));
  const { createDurableRuntime } = await load('durable/index');
  const { startAgent } = await load('agent/index');
  const { createScriptedProvider, getModel } = await load('llm/index');
  const model = getModel('openai', 'gpt-4o');
  const root = await mkdtemp(join(base, 'trial-'));
  const runtime = await createDurableRuntime({ databasePath: join(root, 'db.sqlite'),
    markerDir: join(root, 'markers'), executorId: 'offline', appVersion: 'bench', env: {} });
  async function trial(id, batchSizes, systemPrompt = '', limit = 12000, window = model.contextWindow) {
    const expected = new Map(), batches = [];
    for (const [i, sizes] of batchSizes.entries()) {
      const tools = [];
      for (const [j, size] of sizes.entries()) {
        const name = 'file-' + i + '-' + j;
        const text = ('Example ' + name + ' ').repeat(Math.ceil(size / 12)).slice(0, size);
        await writeFile(join(root, name), text);
        expected.set(name, text);
        tools.push({ id: name, name: 'read', arguments: { path: name } });
      }
      batches.push(tools);
    }
    const stats = { turns: 0, summaries: 0, requests: 0, contextBytes: 0, results: 0,
      visible: 0, completeBatches: 0, visibleBytes: 0, returnedBytes: 0 };
    const llm = { stream(current, context, opts) {
      const bytes = Buffer.byteLength(JSON.stringify(context));
      stats.requests++;
      stats.contextBytes += bytes;
      const isSummary = String(context.messages.at(-1).content).includes('CONTEXT CHECKPOINT COMPACTION');
      let response;
      if (isSummary) {
        stats.summaries++;
        response = { text: 'Inspection is in progress. Do not rely on partial results.' };
      } else {
        const batch = batches[stats.turns - 1];
        if (batch) {
          const seen = context.messages.filter(m => m.role === 'toolResult').slice(-batch.length);
          let found = 0;
          for (const { id } of batch) {
            const count = Buffer.byteLength(expected.get(id));
            stats.results++;
            stats.returnedBytes += count;
            const receipt = seen.find(m => m.toolCallId === id);
            if (receipt) {
              assert.equal(receipt.isError, false);
              assert.equal(receipt.content, expected.get(id));
              found++;
              stats.visible++;
              stats.visibleBytes += count;
            }
          }
          if (found === batch.length) stats.completeBatches++;
        }
        const next = batches[stats.turns++];
        response = next ? { toolCalls: next } : { text: 'Finished [TASK_COMPLETE]' };
      }
      return createScriptedProvider([{ ...response, usage: { input: Math.ceil(bytes / 3), output: 32 } }]).stream(current, context, opts);
    } };
    const runner = startAgent({ workflowId: id, runId: id, cwd: root, hiveDir: root, runtime, overview: false,
      message: 'Inspect the listed files.', systemPrompt, model: { ...model, contextWindow: window }, llm, compactTokenLimit: limit, agentId: 'dwight',
      agentConfig: { tools: ['read'], keywords: ['TASK_COMPLETE'] } });
    const answer = await runner.done;
    assert.ok(answer.ok, answer.failure?.message);
    assert.equal(answer.keyword, 'TASK_COMPLETE');
    assert.equal(stats.turns, batches.length + 1);
    assert.equal(stats.results, expected.size);
    return stats;
  }
  try {
    if (process.argv.includes('--grid')) {
      const trials = {};
      for (const window of [13334, 128000]) for (const large of [9500, 15000, 20000, 24000, 28000, 31000]) {
        for (const small of [700, 2600, 4300, 6500, 8000]) {
          const key = [window, large, small].join('-');
          trials[key] = await trial(key, Array(6).fill([[large], [small]]).flat(), '', 12000, window);
        }
      }
      return trials;
    }
    return {
      small: await trial('small', Array(50).fill([90])),
      fixed: await trial('fixed', Array(50).fill([90]), 'Rules '.repeat(1900), 3500),
      read: await trial('read', [[28000], [6400]]),
      mixed: await trial('mixed', Array(12).fill([[13000], [13000], [7300]]).flat()),
      groups: await trial('groups', Array(12).fill([[14000, 14000], [2200, 2700, 1800]]).flat()),
      tooLarge: await trial('tooLarge', [[27500], [11000, 1400]]),
    };
  } finally {
    await runtime.shutdown();
    await rm(root, { force: true, recursive: true });
  }
}

const directories = process.argv.slice(2).filter(name => name !== '--grid');
for (const where of directories.length ? directories : ['.']) {
  console.log(JSON.stringify({ where, results: await measure(where) }));
}
