import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { deserialize } from 'node:v8';
import { fixture } from './helpers.js';
import { createDurableRuntime } from '../../../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../../../src/core/llm/index.js';
import { startAgent, registerAgentWorkflow } from '../../../src/core/agent/index.js';
import { createAccess } from '../../../src/core/access.js';

const answer = text => createScriptedProvider([{ text }]);
const forbidden = () => { throw new Error('Unbound adapter ran'); };
const credentials = { resolveAuth: forbidden };

async function suspend(t, ...runs) {
  const base = path.resolve('.scratch/agent-tests');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pending-'));
  const all = new Set();
  t.after(async () => {
    for (const runtime of all) if (!runtime.closed) await runtime.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const open = async (version = 'review', executor = 'review') => {
    const runtime = await createDurableRuntime({ databasePath: path.join(dir, 'db.sqlite'),
      markerDir: path.join(dir, 'markers'), executorId: executor, appVersion: version, env: {} });
    all.add(runtime);
    return runtime;
  };
  const runtime = await open();
  const start = opts => startAgent({ cwd: dir, hiveDir: dir, runtime, message: 'task', agentId: 'dwight',
    model: getModel('openai', 'gpt-4o'), agentConfig: { tools: ['ls'] }, ...opts });
  // Equivalent to process loss after SQLite durably saves input, before the first step.
  runtime.execute = () => { throw new Error('simulated stop'); };
  for (const options of runs) {
    const result = await start(options).done;
    assert.match(result.failure.message, /simulated stop/);
  }
  await runtime.shutdown();
  return { dir, start, open };
}

test('dependency injection is scoped to the invocation, even with undefined overrides', async t => {
  const s = await fixture(t);
  const a = answer('one'), b = answer('two');
  assert.equal((await s.start({ dependencies: { llm: a, credentials } }).done).text, 'one');
  const second = await s.start({ dependencies: { llm: b, credentials }, llm: undefined }).done;
  assert.equal(second.text, 'two');
  assert.deepEqual([a.calls.length, b.calls.length], [1, 1]);
});

test('registration defaults survive absent values, local injection wins for just its own invocation', async t => {
  const s = await fixture(t);
  const a = answer('outer'), b = answer('inner');
  registerAgentWorkflow(s.runtime, { llm: a, credentials });
  await s.runtime.launch();
  assert.equal((await s.start({ dependencies: { llm: b } }).done).text, 'inner');
  assert.equal((await s.start({ llm: undefined }).done).text, 'outer');
});

test('a concurrent duplicate attaches without swapping the original input, controller or callbacks', async t => {
  const s = await fixture(t);
  const a = answer('owner'), b = answer('duplicate'), events = [];
  const inbox = path.join(s.dir, 'task');
  await fs.writeFile(inbox, 'original task');
  const first = s.start({ workflowId: 'same', llm: a, message: undefined, hive: { inboxPath: () => inbox },
    onAssistantMessage: () => events.push('owner') });
  const second = s.start({ workflowId: 'same', llm: b, onAssistantMessage: () => events.push('second') });
  const [one, two] = await Promise.all([first.done, second.done]);
  assert.equal(one.text, 'owner');
  assert.deepEqual(two, one);
  assert.match(a.calls[0].context.messages[0].content, /original task/);
  assert.deepEqual(events, ['owner']);
  assert.equal(b.calls.length, 0);
});

test('a duplicate cannot start a second job if the owner fails during initialization', async t => {
  const s = await fixture(t), b = answer('duplicate');
  const first = s.start({ workflowId: 'failed', llm: answer('owner'), systemPromptFile: path.join(s.dir, 'missing') });
  const second = s.start({ workflowId: 'failed', llm: b });
  const results = await Promise.all([first.done, second.done]);
  assert.ok(results.every(r => !r.ok && r.failure.message.includes('ENOENT')));
  assert.equal(b.calls.length, 0);
  assert.equal(await s.runtime.retrieveWorkflow('failed').getStatus(), null);
  assert.equal((await s.start({ workflowId: 'failed', llm: b }).done).text, 'duplicate');
});

test('launch parks unbound siblings until their adapters are supplied, without running any callbacks', async t => {
  const common = { llm: answer('before'), sandbox: { spawn: forbidden }, beforeTool: forbidden,
    onUsage: forbidden, onToolEnd: forbidden, extraEnv: { SCRANTON_TEST_TOKEN: 'never persist this' } };
  const s = await suspend(t, { workflowId: 'a', ...common }, { workflowId: 'b', ...common });
  const runtime = await s.open();
  const attempts = [];
  const unexpected = answer('unbound!');
  registerAgentWorkflow(runtime, { llm: unexpected, credentials });
  await runtime.launch();
  const opts = { runtime, ...common, beforeTool() {}, onUsage: () => attempts.push('used') };
  const a = await s.start({ ...opts, workflowId: 'a', llm: answer('A') }).done;
  assert.equal(a.text, 'A');
  assert.equal(unexpected.calls.length, 0);
  assert.deepEqual(attempts, ['used']);
  const b = runtime.retrieveWorkflow('b');
  assert.equal((await b.getStatus()).status, 'PENDING');
  assert.equal(runtime.db.prepare("SELECT count(*) n FROM operations WHERE workflow='b'").get().n, 0);
  const [input] = deserialize(runtime.db.prepare("SELECT args FROM workflows WHERE id='b'").get().args);
  assert.ok(!JSON.stringify(input).includes('never persist this'));
  assert.equal((await s.start({ ...opts, workflowId: 'b', llm: answer('B') }).done).text, 'B');
  assert.deepEqual(attempts, ['used', 'used']);
  // Terminal results need no live adapters, and never recreate the provider.
  assert.equal((await s.start({ runtime, workflowId: 'b' }).done).text, 'B');
});

test('compatible explicit defaults can recover unattended from the original message', async t => {
  const s = await suspend(t, { workflowId: 'w', llm: answer('before'), message: 'original', beforeRequest: forbidden });
  const runtime = await s.open(), llm = answer('ok');
  registerAgentWorkflow(runtime, { llm, beforeRequest() {} });
  await runtime.launch();
  assert.equal((await runtime.retrieveWorkflow('w').getResult()).text, 'ok');
  assert.match(llm.calls[0].context.messages[0].content, /original/);
});

const requirements = {
  beforeRequest: forbidden, beforeTool: forbidden, beforeMutation: forbidden, onUsage: forbidden,
  onUsageMissing: forbidden, onTool: forbidden, onToolEnd: forbidden, onAccessEvent: forbidden,
  onMessage: forbidden, onOrchestrate: forbidden, onAssistantMessage: forbidden,
  spawn: forbidden, sandbox: { spawn: forbidden }, access: createAccess({ env: {} }),
};
for (const [key, fn] of Object.entries(requirements)) test('missing ' + key + ' cannot silently consume pending work', async t => {
  const base = { workflowId: 'job', llm: answer('before'), [key]: fn };
  const s = await suspend(t, base);
  const runtime = await s.open(), llm = answer('should not run');
  const attempt = await s.start({ workflowId: 'job', runtime, llm }).done;
  assert.equal(attempt.failure?.kind, 'binding_incompatible');
  assert.equal(llm.calls.length, 0);
  assert.equal((await runtime.retrieveWorkflow('job').getStatus()).status, 'PENDING');
});

test('a scripted recovery cannot become a real request and resumes with the saved task', async t => {
  const base = { workflowId: 'job', scripted: 'happy', agentId: 'michael', message: '## Request\noriginal' };
  const s = await suspend(t, base);
  const runtime = await s.open();
  let called = 0;
  const rejected = await s.start({ runtime, workflowId: 'job', credentials: { resolveAuth() { called++; forbidden(); } } }).done;
  assert.equal(called, 0);
  assert.equal(rejected.failure.kind, 'binding_incompatible');
  const wrong = await s.start({ runtime, ...base, scripted: 'flaky', credentials }).done;
  assert.equal(wrong.failure.kind, 'binding_incompatible');
  const resumed = await s.start({ runtime, ...base, message: 'replacement', credentials }).done;
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.match(resumed.text, /original/);
  assert.doesNotMatch(resumed.text, /replacement/);
});

test('an explicitly scripted fresh launch can recover a scripted pending run without credentials', async t => {
  const base = { workflowId: 'job', scripted: 'happy', agentId: 'michael' };
  const s = await suspend(t, base);
  const runtime = await s.open();
  const result = await s.start({ runtime, ...base, credentials }).done;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.text, /PLAN_READY/);
});

test('restoring the same interface with a different sandbox policy cannot consume the job', async t => {
  const base = { workflowId: 'w', llm: answer('initial'), sandbox: { spawn: forbidden }, executorPolicy: 'native-offline' };
  const s = await suspend(t, base);
  const runtime = await s.open(), llm = answer('resumed');
  assert.equal((await s.start({ ...base, runtime, llm, executorPolicy: 'other' }).done).failure?.kind, 'binding_incompatible');
  assert.equal(llm.calls.length, 0);
  assert.equal((await s.start({ ...base, runtime, llm }).done).text, 'resumed');
});

test('a change in the shared access policy cannot increase permissions during recovery', async t => {
  const access = createAccess({ permissions: 'ask', env: {} });
  const base = { workflowId: 'job', llm: answer('initial'), access };
  const s = await suspend(t, base);
  const runtime = await s.open(), llm = answer('resumed');
  const altered = createAccess({ permissions: 'bypass', env: {} });
  assert.equal((await s.start({ ...base, runtime, llm, access: altered }).done).failure.kind, 'binding_incompatible');
  assert.equal(llm.calls.length, 0);
  assert.equal((await s.start({ ...base, runtime, llm }).done).text, 'resumed');
});

for (const [field, version, executor] of [['version', 'old', 'review'], ['executor', 'review', 'old']]) {
  test('pending work with a mismatched ' + field + ' reports the mismatch immediately', { timeout: 3000 }, async t => {
    const base = { workflowId: 'job', llm: answer('initial') };
    const s = await suspend(t, base);
    const runtime = await s.open(version, executor);
    const result = await s.start({ ...base, runtime }).done;
    assert.equal(result.ok, false);
    assert.match(result.failure.message, /executor or application version/);
    assert.equal((await runtime.retrieveWorkflow('job').getStatus()).status, 'PENDING');
    assert.equal(base.llm.calls.length, 0);
  });
}

test('a duplicate cannot impose a new timeout on an existing live owner', async t => {
  const s = await fixture(t);
  const a = createScriptedProvider([{ text: 'owner', delayMs: 60 }]);
  const first = s.start({ workflowId: 'slow', llm: a });
  const second = s.start({ workflowId: 'slow', llm: answer('second'), timeoutMs: 5 });
  const results = await Promise.all([first.done, second.done]);
  assert.ok(results.every(r => r.text === 'owner'));
});

test('explicit abort from a second handle reaches the active owner and waits for cleanup', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([{ text: 'owner', delayMs: 1500 }]);
  const first = s.start({ workflowId: 'slow', llm });
  const second = s.start({ workflowId: 'slow', llm: answer('second') });
  while (!llm.calls.length) await new Promise(resolve => setImmediate(resolve));
  const results = await Promise.all([first.done, second.abort()]);
  assert.ok(results.every(r => r.failure.kind === 'aborted' && r.cleanupComplete));
  assert.equal(s.runtime.running.size, 0);
});

test('direct callers cannot resume in a different directory or with changed permissions', async t => {
  const base = { workflowId: 'w', permissions: 'bypass', llm: answer('initial') };
  const s = await suspend(t, base);
  const runtime = await s.open(), llm = answer('resumed');
  for (const changed of [{ cwd: path.join(s.dir, 'other') }, { permissions: 'ask' }]) {
    const result = await s.start({ ...base, runtime, llm, ...changed }).done;
    assert.equal(result.failure?.kind, 'binding_incompatible');
    assert.equal((await runtime.retrieveWorkflow('w').getStatus()).status, 'PENDING');
  }
  assert.equal(llm.calls.length, 0);
  assert.equal((await s.start({ workflowId: 'w', runtime, llm }).done).text, 'resumed');
});

test('extra observers and pre-request checks may attach without granting a new tool channel', async t => {
  const base = { workflowId: 'w', llm: answer('initial'), onTool() {} };
  const s = await suspend(t, base);
  const runtime = await s.open(), llm = answer('resumed');
  assert.equal((await s.start({ ...base, runtime, llm, onOrchestrate() {} }).done).failure.kind, 'binding_incompatible');
  let requests = 0, messages = 0;
  const result = await s.start({ ...base, runtime, llm, beforeRequest() { requests++; }, onAssistantMessage() { messages++; } }).done;
  assert.equal(result.text, 'resumed');
  assert.equal(requests, 1);
  assert.equal(messages, 1);
});
