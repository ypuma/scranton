import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApprovalConflict, submitApproval } from '../../../src/core/agent-control.js';
import { promisify } from 'node:util';
import { createDurableRuntime, createDurableClient } from '../../../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../../../src/core/llm/index.js';
import { startAgent, readAgentHistory, readAgentOutput } from '../../../src/core/agent/index.js';

async function competingAnswers(options, client, round) {
  const file = 'decision-' + round;
  const llm = createScriptedProvider([
    { toolCalls: [{ id: 'again', name: 'write', arguments: { path: file, content: 'ok' } }] },
    { text: '[TASK_COMPLETE]' },
  ]);
  const run = startAgent({ ...options, llm, invocationKey: file, approvals: { tools: ['write'], timeoutSeconds: 30 } });
  try {
    let detail;
    for (let n = 0; n < 300 && !detail; n++) {
      const state = await client.getEvent(run.workflowId, 'agent_state', { timeoutSeconds: 0 });
      if (state?.phase === 'waiting_approval') detail = state.detail;
      else await sleep(20);
    }
    assert.ok(detail);
    const votes = round % 2 ? [false, true] : [true, false];
    const send = choice => submitApproval(client, run.workflowId, detail, choice, 'test');
    const attempts = await Promise.allSettled(votes.map(send));
    assert.equal((await run.done).ok, true);
    const written = await fs.readFile(path.join(options.cwd, file), 'utf8').then(text => text === 'ok', e => {
      if (e.code !== 'ENOENT') throw e;
      return false;
    });
    let accepted = 0;
    for (const [i, attempt] of attempts.entries()) {
      if (attempt.status === 'fulfilled' && !attempt.value) continue; // A delayed receipt stays unconfirmed.
      if (votes[i] === written) { assert.equal(attempt.status, 'fulfilled'); accepted++; }
      else assert.ok(attempt.reason instanceof ApprovalConflict);
    }
    assert.equal(await send(written), true);
    await assert.rejects(send(!written), ApprovalConflict);
    const receipt = await client.getEvent(run.workflowId, 'tool_verdict:' + detail.step, { timeoutSeconds: 0 });
    assert.deepEqual(receipt, { callId: detail.callId, approved: written });
    assert.equal(llm.calls.length, 2);
    return accepted;
  } finally { await run.abort(); }
}

async function runAgent(directory) {
  const config = {
    systemDatabaseUrl: process.env.SCRANTON_TEST_DBOS_URL,
    name: 'scranton-agent-test', executorId: path.basename(directory), appVersion: 'dbos-agent-v1',
    markerDir: path.join(directory, 'markers'),
  };
  const runtime = await createDurableRuntime(config);
  let client;
  try {
    const llm = createScriptedProvider([
      { toolCalls: [{ id: 'write-1', name: 'write', arguments: { path: 'result.txt', content: 'DBOS tool executed' } }] },
      { text: 'Verified\n[TASK_COMPLETE]' },
    ]);
    const options = {
      runtime, llm, model: getModel('openai', 'gpt-4o'), cwd: directory, hiveDir: directory,
      runId: 'dbos-test', instanceId: 'dwight-test', agentId: 'dwight', invocationKey: 'tool-and-keyword',
      message: 'Write result.txt and finish.', agentConfig: { tools: ['write'], keywords: ['TASK_COMPLETE'] },
    };
    const runner = startAgent(options);
    const result = await runner.done;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.keyword, 'TASK_COMPLETE');
    assert.equal(await fs.readFile(path.join(directory, 'result.txt'), 'utf8'), 'DBOS tool executed');
    assert.equal(llm.calls.length, 2);
    client = await createDurableClient(config);
    assert.equal((await client.retrieveWorkflow(runner.workflowId).getStatus()).status, 'SUCCESS');
    assert.equal((await client.getEvent(runner.workflowId, 'agent_state')).phase, 'done');
    const history = await readAgentHistory(client, runner.workflowId);
    assert.deepEqual(history.map(message => message.role), ['user', 'assistant', 'toolResult', 'assistant']);
    assert.equal(history[2].isError, false);
    assert.equal((await readAgentOutput(client, runner.workflowId)).map(record => record.delta ?? '').join(''), result.text);
    assert.deepEqual(await startAgent(options).done, result);
    assert.equal(llm.calls.length, 2);
    let confirmed = 0;
    for (let i = 0; i < 4; i++) confirmed += await competingAnswers(options, client, i);
    assert.ok(confirmed > 0, 'at least one concurrent submission observed its receipt');
    const otherHive = path.join(directory, 'other-hive');
    await fs.mkdir(otherHive);
    const otherLLM = createScriptedProvider([{ text: 'Independent hive\n[TASK_COMPLETE]' }]);
    const other = startAgent({ ...options, cwd: otherHive, hiveDir: otherHive, llm: otherLLM });
    const otherResult = await other.done;
    assert.notEqual(other.workflowId, runner.workflowId);
    assert.equal(otherResult.ok, true, JSON.stringify(otherResult));
    assert.equal(otherResult.text, 'Independent hive\n[TASK_COMPLETE]');
    assert.equal(otherLLM.calls.length, 1);
    assert.deepEqual(await client.retrieveWorkflow(runner.workflowId).getResult(), result);
    assert.deepEqual((await readAgentHistory(client, other.workflowId)).map(message => message.role), ['user', 'assistant']);
    assert.equal((await readAgentOutput(client, other.workflowId)).map(record => record.delta ?? '').join(''), otherResult.text);
  } finally {
    try { await client?.shutdown(); } finally { await runtime.shutdown(); }
  }
}

if (process.argv[2] === '--dbos-agent-child') {
  await runAgent(process.argv[3]);
} else {
  test('DBOS agent executes a tool, streams history and output, and replays its final keyword', {
    skip: !process.env.SCRANTON_TEST_DBOS_URL && 'SCRANTON_TEST_DBOS_URL not set; disposable PostgreSQL required',
    timeout: 190000,
  }, async t => {
    const root = path.resolve('.scratch/agent-tests');
    await fs.mkdir(root, { recursive: true });
    const directory = await fs.mkdtemp(path.join(root, 'dbos-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    // Isolate the SDK singleton and never initialize credentials from a real profile.
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--dbos-agent-child', directory], {
      timeout: 180000, maxBuffer: 1024 * 1024,
      env: { ...process.env, SCRANTON_CREDENTIALS_DIR: path.join(directory, 'credentials'), PI_CODING_AGENT_DIR: path.join(directory, 'pi') },
    });
  });
}
