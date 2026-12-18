import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { continuableHistory } from '../../../src/core/agent/history.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { goalShellTrace } from '../../../src/core/goal-evidence.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const shell = process.platform === 'win32' ? 'powershell' : 'bash';
const call = (id, name, args) => ({ id, name, arguments: args });
const write = id => call(id, 'write', { path: id, content: 'one' });
const read = call('inspect', 'read', { path: 'example' });
const command = id => call(id, shell, { command: 'check', timeout: 1 });
const results = messages => messages.filter(m => m.role === 'toolResult');

test('duplicate IDs in provider output fail before authorization, instead of guessing at new IDs', async t => {
  const starts = [];
  const s = await fixture(t, { onTool: data => starts.push(data) });
  const llm = createScriptedProvider([{ toolCalls: [write('a'), { ...write('b'), id: 'a' }] }, done]);
  assert.equal((await s.start({ llm }).done).ok, false);
  assert.deepEqual(starts, []);
  for (const id of ['a','b']) await assert.rejects(fs.stat(path.join(s.dir, id)), { code: 'ENOENT' });
});

test('each result in a legacy history can supply only one call even if IDs collide', () => {
  const called = names => ({ role: 'assistant', content: names.map(name => ({ type: 'toolCall', id: 'x', name })) });
  const observed = (content, name = 'read') => ({ role: 'toolResult', toolCallId: 'x', toolName: name, content });
  const input = [called(['read', 'read', 'write']), observed('one'), observed('two'), observed('three', 'write'),
    called(['read','read']), observed('four'), called(['write']), observed('wrong')];
  const before = structuredClone(input);
  const resumed = continuableHistory(input);
  assert.deepEqual(input, before);
  const out = results(resumed);
  assert.deepEqual(out.slice(0,4).map(r => r.content), ['one','two','three','four']);
  for (const r of out.slice(4)) {
    assert.equal(r.isError, true);
    assert.match(r.content, /outcome is unknown/);
  }
  assert.deepEqual(continuableHistory(resumed), resumed, 'a context may be repaired more than once');
});

test('a completed tool keeps its real result if the final callback fails, later calls never started', async t => {
  const s = await fixture(t);
  const llm = createScriptedProvider([{ toolCalls: [write('example'), write('second')] }]);
  const runner = s.start({ llm, onToolEnd() { throw new Error('simulated observer failure'); } });
  const settled = await runner.done;
  assert.equal(settled.ok, false);
  assert.match(settled.failure.message, /observer failure/);
  const messages = await readAgentHistory(s.runtime, runner.workflowId);
  const calls = results(messages);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].isError, false);
  assert.match(calls[0].content, /example/);
  assert.equal(calls[1].isError, true);
  assert.match(calls[1].content, /not executed/i);
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), 'one');
  await assert.rejects(fs.stat(path.join(s.dir, 'second')), { code: 'ENOENT' });
});

test('an uncertain chat delivery prevents further effects until the next assistant response', async t => {
  const s = await fixture(t);
  await fs.writeFile(path.join(s.dir, 'example'), 'confirmed');
  const sent = [], starts = [];
  const chat = id => call(id, 'agent_chat', { to: 'qa', text: id });
  const llm = createScriptedProvider([{ toolCalls: [chat('first'), chat('second'), read, write('late')] },
    { toolCalls: [write('verified')] }, done]);
  const runner = s.start({ llm, agentConfig: { tools: ['agent_chat', 'read', 'write'] },
    onMessage({ text }) { sent.push(text); throw new Error('no acknowledgement'); },
    onTool(data) { starts.push(data.tool); },
  });
  assert.equal((await runner.done).ok, true);
  assert.deepEqual(sent, ['first']);
  assert.deepEqual(starts, ['agent_chat', 'read', 'write']);
  const calls = results(llm.calls[1].context.messages);
  assert.deepEqual(calls.map(r => r.isError), [true, true, false, true]);
  assert.match(calls[2].content, /confirmed/);
  assert.equal(await fs.readFile(path.join(s.dir, 'verified'), 'utf8'), 'one');
  await assert.rejects(fs.stat(path.join(s.dir, 'late')), { code: 'ENOENT' });
});

test('a timeout isolates the rest of the batch and retains shell evidence numbers', async t => {
  const ends = [];
  let started = 0;
  const s = await fixture(t);
  const llm = createScriptedProvider([{ toolCalls: [command('wait'), write('b'), command('skip')] },
    { toolCalls: [command('inspect')] }, done]);
  const runner = s.start({ llm, numberShellRequests: true, onToolEnd: data => ends.push(data),
    spawn() {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killOwnsTree: true,
        kill() { setImmediate(() => child.emit('close', null)); } });
      if (++started > 1) setImmediate(() => child.emit('close', 0));
      return child;
    },
  });
  assert.ok((await runner.done).ok);
  assert.equal(started, 2);
  assert.deepEqual(ends.map(r => [r.reason, r.exitCode]), [['timeout', undefined], [undefined, 0]]);
  const calls = results(llm.calls[2].context.messages);
  assert.match(calls[0].content, /^\[shell #1\][\s\S]*partial effects/i);
  for (const result of calls.slice(1,3)) assert.match(result.content, /^Not executed/i);
  assert.match(calls[3].content, /^\[shell #2\]/);
  await assert.rejects(fs.stat(path.join(s.dir, 'b')), { code: 'ENOENT' });
});

for (const boundary of ['approval', 'tool', 'completion']) {
  test('a cancelled workflow distinguishes known, unstarted and uncertain effects at ' + boundary, async t => {
    const s = await fixture(t);
    const llm = createScriptedProvider([{ toolCalls: [write('first'), write('second')] }]);
    // Stop at a durable boundary. No cancellation sleeps or scheduler races.
    const register = s.runtime.registerWorkflow.bind(s.runtime);
    s.runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
      const notify = wf.setTimedEvent;
      wf.setTimedEvent = async (event, state) => {
        await notify(event, state);
        if (state.phase === (boundary === 'approval' ? 'waiting_approval' : boundary === 'tool' ? 'tool_call' : null)) {
          await s.runtime.cancelWorkflow(wf.workflowId);
        }
      };
      return body(wf, input);
    });
    let runner;
    runner = s.start({ llm, ...(boundary === 'approval' && { approvals: { tools: ['write'], timeoutSeconds: 30 } }),
      onToolEnd: () => boundary === 'completion' ? s.runtime.cancelWorkflow(runner.workflowId) : undefined,
    });
    assert.equal((await runner.done).ok, false);
    const raw = await readAgentHistory(s.runtime, runner.workflowId);
    const continued = await readAgentHistory(s.runtime, runner.workflowId, { forContinuation: true });
    const output = results(continued);
    assert.deepEqual(output.map(r => r.toolCallId), ['first', 'second']);
    assert.equal(results(raw).length, boundary === 'completion' ? 1 : 0, 'raw history only includes committed receipts');
    assert.equal(output[0].isError, boundary !== 'completion');
    if (boundary === 'approval') assert.match(output[0].content, /^Not executed/);
    if (boundary === 'tool') assert.match(output[0].content, /outcome is unknown/);
    if (boundary === 'completion') assert.equal(await fs.readFile(path.join(s.dir, 'first'), 'utf8'), 'one');
    assert.match(output[1].content, /^Not executed/);
    await assert.rejects(fs.stat(path.join(s.dir, 'second')), { code: 'ENOENT' });
  });
}

test('absent or stale evidence cannot turn a missing outcome into a confident not-started result', async () => {
  const assistant = { role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'write' }] };
  for (const [turn, step, tool, callId] of [[undefined, 'tool:3:0','write','x'], [3,'tool:2:0','write','x'], [3,'tool:3:0','read','x'], [3,'tool:3:0','write','y']]) {
    const runtime = {
      async *readStream() { yield { value: { type: 'append', message: assistant, turn } }; },
      async getEvent() { return { phase: 'waiting_approval', detail: { step, tool, callId } }; },
    };
    const history = await readAgentHistory(runtime, 'test', { forContinuation: true });
    assert.match(history.at(-1).content, /outcome is unknown/);
  }
});

for (const stage of ['request', 'tool', 'mutation']) {
  test('work waits for the asynchronous ' + stage + ' gate', async t => {
    const s = await fixture(t);
    const llm = createScriptedProvider([{ toolCalls: [write('first')] }, done]);
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    const starts = [];
    let checks = 0;
    const gate = () => { reached.resolve(); return release.promise; };
    const runner = s.start({ llm,
      onTool: data => starts.push(data.tool),
      ...(stage === 'request' && { beforeRequest: gate }),
      ...(stage === 'tool' && { beforeTool: () => { if (++checks === 2) return gate(); } }),
      ...(stage === 'mutation' && { beforeMutation: gate }),
    });
    try {
      await Promise.race([reached.promise, runner.done.then(() => { throw Error('Gate never reached'); })]);
      await new Promise(resolve => setImmediate(resolve));
      if (stage === 'request') assert.equal(llm.calls.length, 0);
      if (stage === 'tool') assert.deepEqual(starts, []);
      await assert.rejects(fs.stat(path.join(s.dir, 'first')), { code: 'ENOENT' });
    } finally { release.resolve(); await runner.done; }
    assert.equal((await runner.done).ok, true);
    assert.equal(await fs.readFile(path.join(s.dir, 'first'), 'utf8'), 'one');
  });
}

for (const stage of ['budget', 'tool', 'start', 'mutation']) {
  test('a ' + stage + ' veto is unstarted in history, including on reattachment', async t => {
    const s = await fixture(t);
    const llm = createScriptedProvider([{ toolCalls: [stage === 'mutation' ? write('first') : command('first'), write('second')] }]);
    let checks = 0, executions = 0;
    const ends = [];
    const veto = () => { throw Object.assign(new Error('Limit reached'), { agentFailure: 'exit' }); };
    const options = { invocationKey: 'veto', llm, numberShellRequests: true,
      spawn() { executions++; throw Error('Unexpected spawn'); },
      onToolEnd: data => ends.push(data),
      ...(stage === 'budget' && { beforeTool: async () => veto() }),
      ...(stage === 'tool' && { beforeTool: async () => { if (++checks === 2) veto(); } }),
      ...(stage === 'start' && { onTool: veto }),
      ...(stage === 'mutation' && { beforeMutation: async () => veto() }),
    };
    for (let i = 0; i < 2; i++) {
      const runner = s.start(options);
      const result = await runner.done;
      assert.deepEqual(result.failure, { kind: 'exit', message: 'Limit reached' });
      const calls = results(await readAgentHistory(s.runtime, runner.workflowId));
      assert.equal(calls.length, 2);
      for (const receipt of calls) assert.match(receipt.content, /^Not executed:/);
      assert.equal(executions, 0);
      assert.deepEqual(ends.map(e => [e.reason, e.uncertain]), ['tool','budget'].includes(stage) ? [] : [['skipped', false]]);
      for (const file of ['first', 'second']) await assert.rejects(fs.stat(path.join(s.dir, file)), { code: 'ENOENT' });
    }
  });
}

test('a later test failure printed before timeout overrides only that earlier pass', async t => {
  const trace = goalShellTrace(false, 'r');
  const ended = [];
  let started = 0;
  const s = await fixture(t);
  const llm = createScriptedProvider([{ toolCalls: [command('verify')] },
    { toolCalls: [call('wait', shell, { command: 'check', timeout: 0.1 })] }, done]);
  const runner = s.start({ llm, numberShellRequests: true,
    onTool: data => trace.start({ seq: started + 1, tool: data.tool }),
    onToolEnd: data => { ended.push(data); trace.finish(data); },
    spawn() {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killOwnsTree: true,
        kill() { setImmediate(() => child.emit('close', null)); } });
      if (++started === 1) queueMicrotask(() => {
        child.stdout.end('✔ export (3ms)\n✔ deploy (1ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\n');
        child.emit('close', 0);
      });
      else queueMicrotask(() => child.stdout.write('✔ other (1ms)\n✖ export (1.25ms)\n'));
      return child;
    } });
  assert.equal((await runner.done).ok, true);
  assert.equal(ended[1].reason, 'timeout');
  assert.equal(ended[1].exitCode, undefined);
  assert.equal(trace.passed(1, 'export'), false);
  assert.equal(trace.passed(1, 'deploy'), true);
  assert.equal(trace.passed(2, 'other'), false);
  assert.equal(trace.lastFailure('export'), 2);
  assert.doesNotMatch(JSON.stringify(trace.data), /export|deploy|Hashes/);
});
