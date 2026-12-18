// Kill only the fixture children and resume the same SQLite workflow while
// a provider cooldown is active or already expired. No network or real data.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';

const root = path.resolve(process.argv[2] ?? '.');
const source = name => import(pathToFileURL(path.join(root, 'src/core', name, 'index.js')));
const base = path.resolve('.scratch/provider-wait');
const db = dir => path.join(dir, 'ledger.sqlite');
const observations = dir => path.join(dir, 'calls.jsonl');
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
const id = 'durable-pressure';

async function child(dir) {
  const { startAgent, readAgentHistory, readAgentOutput } = await source('agent');
  const { createScriptedProvider, getModel } = await source('llm');
  const { createDurableRuntime } = await source('durable');
  const runtime = await createDurableRuntime({ env: {}, databasePath: db(dir), markerDir: path.join(dir, 'markers'),
    executorId: 'offline', appVersion: 'pressure-test-v1' });
  const record = (key, value) => fs.appendFileSync(observations(dir), JSON.stringify({ key, value, at: Date.now() }) + '\n');
  try {
    const llm = { stream(model, context, options) {
      const n = read(observations(dir)).filter(x => x.key === 'provider').length + 1;
      record('provider', n);
      const turn = n === 1 ? { text: 'Discard this attempt', error: { status: 503, retryAfterMs: 1350 }, usage: { input: 100, output: 4 } }
        : n === 2 ? { error: { status: 429, retryAfterMs: 1050 } }
          : { text: 'Clean [TASK_COMPLETE]', usage: { input: 120, output: 8 } };
      return createScriptedProvider([turn]).stream(model, context, options);
    } };
    const runner = startAgent({ workflowId: id, runId: 'retry', cwd: dir, hiveDir: dir, runtime, overview: false,
      agentId: 'dwight', message: 'Test', model: getModel('openai', 'gpt-4o'), llm, retrySeconds: 0.02,
      agentConfig: { tools: [], keywords: ['TASK_COMPLETE'] },
      onUsage: info => record('usage', info.usage.input), onUsageMissing: () => record('missing', 0) });
    const result = await runner.done;
    const history = await readAgentHistory(runtime, id);
    const output = await readAgentOutput(runtime, id);
    const attempts = [];
    for await (const { value } of runtime.readStream(id, 'output')) if (value.type === 'attempt_start') attempts.push(value.attempt);
    fs.writeFileSync(path.join(dir, 'outcome.json'), JSON.stringify({ result, history, output, attempts }));
  } finally { await runtime.shutdown(); }
}

function inspect(dir) {
  if (!fs.existsSync(db(dir))) return [];
  const file = new DatabaseSync(db(dir), { readOnly: true, timeout: 500 });
  try {
    if (!file.prepare("select 1 from sqlite_master where name='operations'").get()) return [];
    return file.prepare('select position, name, hex(output) as data from operations where workflow=? order by position').all(id);
  } finally { file.close(); }
}

async function run(dir, stop, prefix) {
  const env = { ...process.env, SCRANTON_CREDENTIALS_DIR: path.join(dir, 'credentials'), PI_CODING_AGENT_DIR: path.join(dir, 'pi') };
  const proc = spawn(process.execPath, [import.meta.filename, root, '--child', dir], { stdio: 'inherit', env });
  const closed = once(proc, 'close');
  const until = Date.now() + 12000;
  try {
    while (proc.exitCode === null && proc.signalCode === null) {
      assert.ok(Date.now() < until, 'Timed out waiting for fixture');
      if (stop) {
        const operations = inspect(dir);
        if (operations.filter(op => op.name === 'sleepUntil').length === stop) {
          const deadline = deserialize(Buffer.from(operations.at(-1).data, 'hex'));
          assert.ok(deadline > Date.now() + 250, 'Wait has already elapsed');
          proc.kill('SIGKILL');
          await closed;
          assert.equal(proc.signalCode, 'SIGKILL');
          assert.deepEqual(operations.slice(0, prefix.length), prefix);
          return { deadline, operations };
        }
      }
      await delay(15);
    }
    const [code] = await closed;
    assert.equal(code, 0);
    assert.ok(!stop, 'Child did not persist its wait');
    const operations = inspect(dir);
    assert.deepEqual(operations.slice(0, prefix.length), prefix);
    return { operations };
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed;
  }
}

async function verify() {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'replay-'));
  try {
    const active = await run(dir, 1, []);
    await delay(300);
    const expired = await run(dir, 2, active.operations);
    await delay(Math.max(0, expired.deadline - Date.now() + 75));
    const restart = Date.now();
    const final = await run(dir, null, expired.operations);
    await run(dir, null, final.operations);
    const { result, history, output, attempts } = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json')));
    assert.equal(result.ok, true);
    assert.deepEqual([result.usage.input, result.usage.output], [220, 12]);
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.deepEqual(history.map(x => x.role), ['user', 'assistant']);
    assert.doesNotMatch(JSON.stringify({ result, history, output }), /Discard this attempt/);
    const calls = read(observations(dir));
    assert.deepEqual(calls.map(x => [x.key, x.value]), [['provider', 1], ['usage', 100], ['provider', 2], ['provider', 3], ['usage', 120]]);
    const early = calls[2].at - active.deadline, late = calls[3].at - restart;
    assert.ok(early >= 0 && early < 750, 'Premature retry or restarted wait');
    assert.ok(late >= 0 && late < 850, 'Expired cooldown was repeated');
    console.log(JSON.stringify({ attempts, hardExits: 2, pastOriginalDeadlineMs: early, restartAfterExpiryMs: late,
      usage: result.usage, checkpoints: final.operations.length, replay: 'identical' }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[3] === '--child') await child(process.argv[4]);
else await verify();
