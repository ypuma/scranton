import '../isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deserialize } from 'node:v8';
import fs from 'node:fs/promises';
import path from 'node:path';
import { requestWithRetries, retryPlan } from '../../../src/core/agent/provider-retry.js';
import { createDurableRuntime } from '../../../src/core/durable/index.js';
import { createLLM, createScriptedProvider } from '../../../src/core/llm/index.js';
import { readAgentHistory, startAgent } from '../../../src/core/agent/index.js';
import { model, authFor, sse } from '../llm/helpers.js';

async function fixture(t, dbos = false) {
  const base = path.resolve('.scratch/agent-tests');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pressure-'));
  const storage = dbos
    ? { systemDatabaseUrl: process.env.SCRANTON_TEST_DBOS_URL, name: 'scranton-pressure-test' }
    : { databasePath: path.join(dir, 'test.sqlite'), env: {} };
  const runtime = await createDurableRuntime({ ...storage, appVersion: 'pressure-test-v1',
    markerDir: path.join(dir, 'markers'), executorId: path.basename(dir) });
  t.after(async () => { await runtime.shutdown(); await fs.rm(dir, { recursive: true, force: true }); });
  const usage = [], records = [];
  const start = (llm, extra) => startAgent({
    llm, runtime, cwd: dir, hiveDir: dir, model: model('openai-responses', 'https://example.test'),
    runId: 'rate', instanceId: 'dwight', agentId: 'dwight', invocationKey: 'work', retrySeconds: 0.001,
    message: 'Try a single request', agentConfig: { tools: [], keywords: ['TASK_COMPLETE'] },
    onUsage: row => usage.push(row.usage.input), onUsageMissing: () => usage.push('unknown'),
    onLive: event => records.push(event), ...extra,
  });
  return { runtime, start, usage, records };
}

const ready = () => new Response(sse([
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'Clean [TASK_COMPLETE]' },
  { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 120, output_tokens: 4 } } },
]));

function limited(seconds, readyAfter = 0) {
  const calls = [];
  const llm = createLLM({ resolveAuth: () => authFor('openai-responses'), fetcher: () => {
    calls.push(Date.now());
    if (calls.length > 1 && calls.at(-1) - calls[0] >= readyAfter) return ready();
    return new Response('PRIVATE PRESSURE PROBE', { status: 429, headers: { 'Retry-After': String(seconds) } });
  } });
  return { llm, calls };
}

async function retryAndCancel(t, dbos) {
  const { runtime, start, usage } = await fixture(t, dbos);
  const { llm, calls } = limited(1, 980);
  const first = start(llm);
  const outcome = await first.done;
  assert.equal(outcome.ok, true, outcome.failure?.message);
  assert.equal(calls.length, 2);
  assert.ok(calls[1] - calls[0] >= 980);
  assert.deepEqual(usage, [120]);
  assert.equal(outcome.usage.input, 120);
  assert.deepEqual((await readAgentHistory(runtime, first.workflowId)).map(row => row.role), ['user', 'assistant']);
  const rows = [];
  for await (const row of runtime.readStream(first.workflowId, 'output')) rows.push(row.value);
  assert.deepEqual(rows.filter(v => v.type === 'attempt_start').map(v => [v.step, v.attempt]), [['llm:0', 1], ['llm:0', 2]]);
  const wait = rows.find(v => v.type === 'retry_wait');
  assert.equal(wait.step, 'llm:0');
  assert.equal(wait.retry.attempt, 2);
  assert.equal(wait.retry.reason, 'rate_limit');
  assert.ok(Date.parse(wait.retry.until) <= calls[1]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE PRESSURE PROBE/);
  if (!dbos) {
    const ops = runtime.db.prepare('select name, output from operations where workflow=? order by position').all(first.workflowId);
    assert.ok(ops.find(v => v.name === 'sleepUntil'));
    const record = deserialize(ops.find(v => v.name === 'llm:0').output);
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE PRESSURE PROBE|content|messages/);
  }
  assert.deepEqual(await start(llm).done, outcome);
  assert.equal(calls.length, 2);
  assert.deepEqual(usage, [120]);

  const stop = limited(12), runner = start(stop.llm, { invocationKey: 'abort' });
  let state;
  for (let n = 0; n < 180; n++) {
    state = await runtime.getEvent(runner.workflowId, 'agent_state', { timeoutSeconds: 0 });
    if (state?.detail?.retry || state?.phase === 'done') break;
    await delay(15);
  }
  const time = Date.now();
  const aborted = await runner.abort();
  const cancelMs = Date.now() - time;
  t.diagnostic('Second request after ' + (calls[1] - calls[0]) + ' ms. Cancelled a 12-second wait in ' + cancelMs + ' ms.');
  assert.ok(cancelMs < 2000, 'cancellation did not wake the rate-limit wait promptly');
  assert.equal(state?.phase, 'thinking');
  assert.equal(state?.detail?.retry?.attempt, 2);
  assert.ok(Date.parse(state.detail.retry.until) > time);
  assert.equal(aborted.failure.kind, 'aborted');
  assert.equal(stop.calls.length, 1);
}

test('SQLite honours a real provider wait, replays a clean answer and cancels while waiting', { timeout: 20000 }, t => retryAndCancel(t, false));
test('DBOS honours a real provider wait, replays a clean answer and cancels while waiting', {
  timeout: 60000,
  skip: !process.env.SCRANTON_TEST_DBOS_URL && 'Disposable PostgreSQL required',
}, t => retryAndCancel(t, true));

test('when the provider wait outlasts the agent, fail immediately with the wait time and never send a second request', async t => {
  const { start, usage } = await fixture(t);
  const { llm, calls } = limited(45);
  const result = await start(llm, { timeoutMs: 2000 }).done;
  assert.equal(calls.length, 1);
  assert.equal(result.ok, false);
  assert.match(result.failure.message, /429.*45/);
  assert.deepEqual(usage, []);
});

test('recorded usage on an interrupted provider stream counts towards the budget before the next attempt', async t => {
  const { start, usage, runtime } = await fixture(t);
  const llm = createScriptedProvider([
    { error: { status: 503 }, text: 'failed partial', usage: { input: 100, output: 13 } },
    { text: 'Done [TASK_COMPLETE]', usage: { input: 120, output: 8 } },
  ]);
  const observations = [];
  const runner = start(llm, { beforeRequest: () => observations.push(usage.slice()) });
  const outcome = await runner.done;
  assert.equal(outcome.ok, true);
  assert.deepEqual(usage, [100, 120]);
  assert.deepEqual(observations, [[], [100]]);
  assert.deepEqual([outcome.usage.input, outcome.usage.output], [220, 21]);
  const history = await readAgentHistory(runtime, runner.workflowId);
  assert.doesNotMatch(JSON.stringify(history), /failed partial/);
});

test('a budget guard can stop a retry using partial usage, before any follow-up spend', async t => {
  const { start, usage } = await fixture(t);
  const llm = createScriptedProvider([{ error: { status: 503 }, usage: { input: 100 } }, { text: '[TASK_COMPLETE]' }]);
  const outcome = await start(llm, { beforeRequest: () => { if (usage.includes(100)) throw Error('Budget already exhausted'); } }).done;
  assert.deepEqual(usage, [100]);
  assert.equal(llm.calls.length, 1);
  assert.equal(outcome.usage.input, 100);
  assert.match(outcome.failure.message, /Budget already exhausted/);
});

test('a failed last attempt keeps reported usage and stays within the five-attempt limit', async t => {
  const { start, usage } = await fixture(t);
  const llm = createScriptedProvider(Array.from({ length: 6 }, (_, index) => ({ error: { status: 503 }, usage: { input: index + 1 } })));
  const result = await start(llm).done;
  assert.equal(llm.calls.length, 5);
  assert.equal(result.ok, false);
  assert.deepEqual(usage, [1, 2, 3, 4, 5]);
  assert.equal(result.usage.input, 15);
  assert.match(result.failure.message, /503/);
});

test('provider waits respect both floors and the absolute and cumulative budgets', () => {
  for (const attempt of [1, 2, 3, 4]) {
    const backoff = 2000 * 2 ** (attempt - 1);
    for (const hint of [undefined, 0, 1, 999, 3000, 45000, 590000, 600000, 600001, Number.MAX_SAFE_INTEGER]) {
      for (const spent of [0, 1000, 60_000, 599_000]) {
        for (const remaining of [Infinity, 90000, 45000, 45001, 2001, 0, -2000]) {
          const floor = Math.max(backoff, hint ?? 0);
          for (const random of [() => 0, () => 0.99999]) {
            const answer = retryPlan({ attempt, base: 2, hint, spent, remaining }, random);
            if (floor + spent > 600000 || floor >= remaining) assert.equal(answer.refused, true);
            else assert.ok(floor <= answer.delay && answer.delay <= floor + 1000 &&
              answer.delay < remaining && answer.delay + spent <= 600000);
          }
        }
      }
    }
  }
});

test('older retry inputs retain a single named step with backend retry options', async () => {
  const checkpoints = [];
  const run = async attempt => attempt;
  const wf = { runStep(body, options) { checkpoints.push(options); return body(3); } };
  const result = await requestWithRetries({ wf, input: { retrySeconds: 2 }, deps: { controller: new AbortController() }, name: 'llm:1', run });
  assert.equal(result, 3);
  assert.deepEqual(checkpoints.map(item => [item.name, item.retries.maxAttempts]), [['llm:1', 5]]);
});
