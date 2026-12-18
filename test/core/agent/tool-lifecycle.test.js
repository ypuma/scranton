import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { approveToolCall, readAgentHistory } from '../../../src/core/agent/index.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { runTool } from '../../../src/core/tools/index.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const call = (name, args, id = 'c') => ({ id, name, arguments: args });
const write = call('write', { path: 'example', content: 'first' });
const observe = runtime => {
  const events = [];
  const register = runtime.registerWorkflow.bind(runtime);
  runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
    const set = wf.setTimedEvent.bind(wf);
    wf.setTimedEvent = async (key, value) => {
      if (value.phase === 'waiting_approval') events.push(value.detail);
      return set(key, value);
    };
    return body(wf, input);
  });
  return events;
};

test('unavailable and malformed calls are answered in order without asking a human', async t => {
  const calls = [
    call('bash', {}, 'no-command'),
    call('bash', { command: 'echo example', timeout: 1801 }, 'bad-timeout'),
    call('agent_chat', { to: 'x', text: '   ' }, 'blank'),
    call('write', { path: 'no-content' }, 'malformed'),
    call('edit', { path: 'missing', edits: [] }, 'empty'),
    call('powershell', { command: 'echo unused' }, 'not-granted'),
  ];
  const llm = createScriptedProvider([{ toolCalls: calls }, done]);
  const s = await fixture(t, { llm, approvals: { tools: calls.map(c => c.name), timeoutSeconds: 0.02 },
    agentConfig: { tools: ['write', 'edit', 'agent_chat', 'bash'] } });
  const approvals = observe(s.runtime);
  const r = s.start();
  assert.ok((await r.done).ok);
  assert.deepEqual(approvals.map(d => d.callId), []);
  const results = (await readAgentHistory(s.runtime, r.workflowId)).filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => m.toolCallId), calls.map(c => c.id));
  assert.ok(results.every(m => m.isError));
  for (const [i, reason] of [/command/, /1800/, /non-whitespace/, /content/, /at least one/, /not allowed/].entries())
    assert.match(results[i].content, reason);
});

test('direct access requests require an explicit grant in the tool list', async t => {
  const s = await fixture(t);
  let asked = 0;
  const result = await runTool('request_access', { path: s.dir, mode: 'read', reason: 'view' },
    { allow: [], root: s.dir, requestAccess() { asked++; return { content: 'none' }; } });
  assert.equal(asked, 0);
  assert.equal(result.isError, true);
  assert.match(result.content, /not allowed/);
});

test('invalid field types cannot abort the workflow while formatting a tool description', async t => {
  const llm = createScriptedProvider([{ toolCalls: [call('read', { path: { toString: 'value' } })] }, done]);
  const s = await fixture(t, { llm, onTool() {} });
  const result = await s.start().done;
  assert.ok(result.ok, result.failure?.message);
  assert.match(llm.calls[1].context.messages.at(-1).content, /path must be string/);
});

test('approved legacy edit uses the exact normalized arguments shown in the request', async t => {
  const llm = createScriptedProvider([{ toolCalls: [call('edit', { path: 'a', oldText: 'old', newText: 'new' })] }, done]);
  const s = await fixture(t, { llm, agentConfig: { tools: ['edit'] }, approvals: { tools: ['edit'], timeoutSeconds: 3 } });
  await fs.writeFile(path.join(s.dir, 'a'), 'old');
  const approvals = observe(s.runtime);
  const r = s.start();
  for (let i = 0; i < 200 && !approvals.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(approvals.length);
  const request = approvals[0];
  await approveToolCall(s.runtime, r.workflowId, request, true, 'test');
  assert.ok((await r.done).ok);
  assert.deepEqual(request.args, { path: 'a', edits: [{ oldText: 'old', newText: 'new' }] });
  assert.equal(await fs.readFile(path.join(s.dir, 'a'), 'utf8'), 'new');
});

test('an explicit denial is distinguishable from an expired prompt', async t => {
  const llm = createScriptedProvider([{ toolCalls: [write, { ...write, id: 'later' }] }, done]);
  const s = await fixture(t, { llm, approvals: { tools: ['write'], timeoutSeconds: 0.25 } });
  const approvals = observe(s.runtime);
  const r = s.start();
  for (let i = 0; i < 200 && !approvals.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await approveToolCall(s.runtime, r.workflowId, approvals[0], false, 'test');
  assert.ok((await r.done).ok);
  const results = llm.calls[1].context.messages.filter(m => m.role === 'toolResult');
  assert.equal(results.length, 2);
  assert.match(results[0].content, /denied/i);
  assert.doesNotMatch(results[0].content, /timed out/i);
  assert.match(results[1].content, /timed out/i);
  await assert.rejects(fs.stat(path.join(s.dir, 'example')), { code: 'ENOENT' });
});

test('an output-limit stop never executes even complete-looking calls, then retries once', async t => {
  const llm = createScriptedProvider([{ toolCalls: [write], stopReason: 'length', usage: { output: 100 } },
    { ...done, usage: { output: 20 } }]);
  const s = await fixture(t, { llm });
  const r = s.start({ invocationKey: 'short' });
  const result = await r.done;
  assert.equal(result.ok, true);
  assert.equal(result.usage.output, 120);
  assert.equal(result.keyword, 'TASK_COMPLETE');
  await assert.rejects(fs.stat(path.join(s.dir, 'example')), { code: 'ENOENT' });
  assert.ok(!(await readAgentHistory(s.runtime, r.workflowId)).some(m => m.role === 'toolResult'));
  assert.equal(llm.calls.length, 2);
  assert.equal(llm.calls[1].cacheKey, llm.calls[0].cacheKey);
  const [original, retry] = llm.calls.map(record => record.context);
  assert.equal(retry.systemPrompt, original.systemPrompt);
  assert.deepEqual(retry.messages.slice(0, -1), original.messages);
  assert.match(retry.messages.at(-1).content, /output limit/);
  assert.doesNotMatch(JSON.stringify(await readAgentHistory(s.runtime, r.workflowId)), /output limit/);
  assert.deepEqual(await s.start({ invocationKey: 'short' }).done, result);
  assert.equal(llm.calls.length, 2);
});

test('a second truncated answer fails closed even when it contains a completion keyword', async t => {
  const llm = createScriptedProvider([{ ...done, stopReason: 'length' }, { ...done, stopReason: 'length' }, done]);
  const s = await fixture(t, { llm });
  const result = await s.start().done;
  assert.equal(result.ok, false);
  assert.equal(result.keyword, null);
  assert.match(result.failure.message, /output limit/);
  assert.equal(llm.calls.length, 2);
});

test('an interrupted batch keeps completed results and marks calls stopped before budget admission as not executed', async t => {
  let checks = 0;
  const first = createScriptedProvider([{ toolCalls: [write, call('ls', {}, 'list'), call('read', { path: 'example' }, 'read')] }]);
  const s = await fixture(t);
  const r = s.start({ llm: first, beforeTool() { if (++checks > 2) throw Error('budget'); } });
  assert.equal((await r.done).ok, false);
  const messages = await readAgentHistory(s.runtime, r.workflowId);
  assert.equal(messages.filter(m => m.role === 'toolResult').length, 3);
  const second = createScriptedProvider([done]);
  const result = await s.start({ llm: second, messages: [...messages, { role: 'user', content: 'continue' }] }).done;
  assert.ok(result.ok);
  const resumed = second.calls[0].context.messages;
  const results = resumed.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => m.toolCallId), ['c', 'list', 'read']);
  assert.ok(!results[0].isError);
  for (const result of results.slice(1)) {
    assert.equal(result.isError, true);
    assert.match(result.content, /^Not executed/);
  }
  assert.equal(resumed.at(-1).content, 'continue');
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), 'first');
});

for (const mode of ['edit', 'write', 'new', 'delete', 'regenerate']) test('approval cannot authorize a different file revision, ' + mode, async t => {
  const change = mode === 'edit' ? call('edit', { path: 'example', oldText: 'original', newText: 'revision' })
    : mode === 'regenerate' ? { ...write, arguments: { ...write.arguments, replaceUnread: true } } : write;
  const calls = [change, call('edit', { path: 'next', oldText: 'second', newText: 'changed' }, 'second'),
    call('read', { path: 'next' }, 'check')];
  // Only the first tool requests approval. The next edit would normally run.
  if (mode === 'edit') calls[1] = call('write', { path: 'next', content: 'changed' }, 'second');
  const inspect = ['write', 'delete'].includes(mode) ? [{ toolCalls: [call('read', { path: 'example' }, 'seen')] }] : [];
  const llm = createScriptedProvider([...inspect, { toolCalls: calls }, done]);
  const s = await fixture(t, { llm, approvals: { tools: [change.name], timeoutSeconds: 2 },
    agentConfig: { tools: ['write', 'edit', 'read'] } });
  const file = path.join(s.dir, 'example'), next = path.join(s.dir, 'next');
  if (mode !== 'new') await fs.writeFile(file, 'original');
  await fs.writeFile(next, 'second');
  const approvals = observe(s.runtime);
  const r = s.start();
  for (let i = 0; i < 200 && !approvals.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(approvals.length, 1);
  if (mode === 'delete') await fs.unlink(file);
  else {
    await fs.writeFile(file + '.save', 'IDE changed this original');
    await fs.rename(file + '.save', file);
  }
  await approveToolCall(s.runtime, r.workflowId, approvals[0], true, 'test');
  assert.ok((await r.done).ok);
  if (mode === 'delete') await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  else assert.equal(await fs.readFile(file, 'utf8'), 'IDE changed this original');
  assert.equal(await fs.readFile(next, 'utf8'), 'second');
  assert.equal(approvals.length, 1);
  const [original, held, read] = llm.calls.at(-1).context.messages.filter(m => m.role === 'toolResult').slice(-3);
  assert.equal(original.isError, true);
  assert.match(original.content, /changed.*approval/i);
  assert.match(held.content, /not executed/i);
  assert.match(read.content, /second/);
});

test('paths that cannot be changed do not prompt for approval', async t => {
  const calls = ['../outside', '.git/config', '.scranton-sandbox-owned', 'directory'].map((name, i) =>
    call('write', { path: name, content: 'no' }, 'bad' + i));
  const llm = createScriptedProvider([{ toolCalls: calls }, done]);
  const s = await fixture(t, { llm, approvals: { tools: ['write'], timeoutSeconds: .05 } });
  await fs.mkdir(path.join(s.dir, 'directory'));
  const approvals = observe(s.runtime);
  assert.ok((await s.start().done).ok);
  assert.deepEqual(approvals.map(d => d.callId), []);
  const results = llm.calls[1].context.messages.filter(m => m.role === 'toolResult');
  assert.equal(results.length, calls.length);
  assert.ok(results.every(m => m.isError));
});

for (const mode of ['whole', 'slice']) test('full overwrite after a stale ' + mode + ' read must inspect the newer file first', async t => {
  const request = call('read', { path: 'example', ...(mode === 'slice' && { limit: 1 }) }, 'first');
  const llm = createScriptedProvider([
    { toolCalls: [request] },
    { toolCalls: [write, call('write', { path: 'skip', content: 'no' }, 'second'), call('read', { path: 'example' }, 'observe')] },
    { toolCalls: [{ ...write, id: 'again' }] }, done,
  ]);
  let file, first = true;
  const s = await fixture(t, { llm, onToolEnd: async ({ tool }) => {
    if (tool === 'read' && first) {
      first = false;
      await fs.writeFile(file, 'title\nIDE version');
    }
  } });
  file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'title\nold version');
  assert.ok((await s.start().done).ok);
  const responses = llm.calls[2].context.messages.filter(m => m.role === 'toolResult');
  assert.match(responses[1].content, /changed.*read/i);
  assert.match(responses[2].content, /not executed/i);
  assert.match(responses[3].content, /IDE version/);
  await assert.rejects(fs.stat(path.join(s.dir, 'skip')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
});

test('each successful same-file mutation advances the known content for a later write', async t => {
  const llm = createScriptedProvider([
    { toolCalls: [call('read', { path: 'example' }, 'inspect')] },
    { toolCalls: [write,
      call('edit', { path: 'example', oldText: 'first', newText: 'second' }, 'middle'),
      call('write', { path: 'example', content: 'last' }, 'final')] }, done,
  ]);
  const s = await fixture(t, { llm, agentConfig: { tools: ['read', 'edit', 'write'] } });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'old');
  assert.ok((await s.start().done).ok);
  const responses = llm.calls[2].context.messages.filter(m => m.role === 'toolResult');
  assert.equal(responses.length, 4);
  assert.ok(responses.every(r => !r.isError));
  assert.equal(await fs.readFile(file, 'utf8'), 'last');
});

test('an exact edit that preserves an unseen IDE change cannot license a later full overwrite', async t => {
  const llm = createScriptedProvider([
    { toolCalls: [call('read', { path: 'example' }, 'seen')] },
    { toolCalls: [call('edit', { path: 'example', oldText: 'title', newText: 'heading' }, 'exact'), write] },
    { toolCalls: [call('read', { path: 'example' }, 'refresh')] },
    { toolCalls: [{ ...write, id: 'later' }] }, done,
  ]);
  let file;
  const s = await fixture(t, { llm, agentConfig: { tools: ['read', 'edit', 'write'] }, onToolEnd: async (_, step) => {
    if (step === 'tool:0:0') await fs.writeFile(file, 'title\nIDE change');
  } });
  file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'title\nold');
  assert.ok((await s.start().done).ok);
  const responses = llm.calls[4].context.messages.filter(m => m.role === 'toolResult');
  assert.equal(responses[1].isError, false);
  assert.match(responses[2].content, /changed.*read/i);
  assert.equal(responses[3].content, 'heading\nIDE change');
  assert.equal(responses[4].isError, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
});

for (const mode of ['deleted', 'restored', 'binary']) test('a fresh read after an external deletion, ' + mode, async t => {
  const llm = createScriptedProvider([
    { toolCalls: [call('read', { path: 'example' }, 'seen')] },
    { toolCalls: [write] },
    { toolCalls: [call('read', { path: 'example' }, 'refresh')] },
    { toolCalls: [{ ...write, id: 'later' }] }, done,
  ]);
  let file;
  const s = await fixture(t, { llm, onToolEnd: async (_, step) => {
    if (step === 'tool:0:0') await fs.unlink(file);
    if (step === 'tool:1:0' && mode === 'binary') await fs.writeFile(file, '\0');
    if (step === 'tool:2:0' && mode === 'restored') await fs.writeFile(file, 'newer');
  } });
  file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'old');
  assert.ok((await s.start().done).ok);
  const responses = llm.calls[4].context.messages.filter(m => m.role === 'toolResult');
  assert.match(responses[1].content, /changed.*read/i);
  assert.match(responses[2].content, mode === 'binary' ? /binary/i : /ENOENT/);
  assert.equal(responses[3].isError, mode !== 'deleted');
  assert.equal(await fs.readFile(file, 'utf8'), mode === 'binary' ? '\0' : mode === 'deleted' ? 'first' : 'newer');
});

test('a file absent on its first read cannot be clobbered if it appears before a write', async t => {
  const llm = createScriptedProvider([{ toolCalls: [call('read', { path: 'example' }, 'seen'), write] }, done]);
  const s = await fixture(t, { llm, onToolEnd: async (_, step) => {
    if (step === 'tool:0:0') await fs.writeFile(path.join(s.dir, 'example'), 'IDE');
  } });
  assert.ok((await s.start().done).ok);
  const responses = llm.calls[1].context.messages.filter(m => m.role === 'toolResult');
  assert.match(responses[0].content, /ENOENT/);
  assert.match(responses[1].content, /changed.*read/i);
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), 'IDE');
});

test('independently readable files need no approval for invalid edits or stale writes', async t => {
  const edit = (oldText, newText, id) => call('edit', { path: 'example', oldText, newText }, id);
  const llm = createScriptedProvider([{ toolCalls: [call('read', { path: 'example' }, 'seen')] },
    { toolCalls: [edit('absent', 'new', 'absent'), edit('IDE', 'IDE', 'same'), edit('a', 'b', 'ambiguous'), write] }, done]);
  const s = await fixture(t, { llm, agentConfig: { tools: ['read', 'edit', 'write'] },
    approvals: { tools: ['write', 'edit'], timeoutSeconds: .04 }, onToolEnd: async (_, step) => {
      if (step === 'tool:0:0') await fs.writeFile(path.join(s.dir, 'example'), 'IDE aa');
    } });
  await fs.writeFile(path.join(s.dir, 'example'), 'old');
  const approvals = observe(s.runtime);
  assert.ok((await s.start().done).ok);
  assert.deepEqual(approvals.map(d => d.callId), []);
  const responses = llm.calls[2].context.messages.filter(m => m.role === 'toolResult');
  assert.match(responses[1].content, /could not find/i);
  assert.match(responses[2].content, /no changes/i);
  assert.match(responses[3].content, /unique/i);
  assert.match(responses[4].content, /changed.*read/i);
});

for (const read of ['disabled', 'gated']) test('approval preflight keeps contents private when read is ' + read, async t => {
  const llm = createScriptedProvider([{ toolCalls: [call('edit', { path: 'example', oldText: 'prefix\nwrong', newText: 'x' })] }, done]);
  const tools = read === 'disabled' ? ['edit'] : ['edit', 'read'];
  const s = await fixture(t, { llm, agentConfig: { tools }, approvals: { tools, timeoutSeconds: .04 } });
  await fs.writeFile(path.join(s.dir, 'example'), 'prefix SECRET');
  const approvals = observe(s.runtime);
  assert.ok((await s.start().done).ok);
  assert.deepEqual(approvals.map(d => d.tool), ['edit']);
  const response = llm.calls[1].context.messages.find(m => m.role === 'toolResult');
  assert.match(response.content, /timed out/i);
  assert.doesNotMatch(response.content, /SECRET/);
});

test('a continued conversation keeps prior observations across two handoffs without adding them to model messages', async t => {
  const s = await fixture(t);
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'old');
  let prior = s.start({ llm: createScriptedProvider([{ toolCalls: [call('read', { path: 'example' })] }, done]) });
  assert.ok((await prior.done).ok);
  await fs.writeFile(file, 'IDE');
  for (const turn of [1, 2]) {
    const fileReads = new Map();
    const messages = await readAgentHistory(s.runtime, prior.workflowId, { forContinuation: true, fileReads });
    messages.push({ role: 'user', content: 'Keep going' });
    const llm = createScriptedProvider(turn === 1 ? [done] : [{ toolCalls: [{ ...write, id: 'later' }] }, done]);
    prior = s.start({ messages, fileReads, llm, sessionId: prior.sessionId });
    assert.ok((await prior.done).ok);
    if (turn === 2) {
      const data = llm.calls[1].context.messages;
      const response = data.find(m => m.role === 'toolResult' && m.toolCallId === 'later');
      assert.match(response.content, /changed.*read/i);
      assert.equal(await fs.readFile(file, 'utf8'), 'IDE');
      assert.doesNotMatch(JSON.stringify(data), /observed|fileReads|[a-f0-9]{64}/);
    }
  }
});
