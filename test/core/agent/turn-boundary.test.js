import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { createApprovalGate } from '../../../src/core/agent/approval.js';
import { createToolDispatcher } from '../../../src/core/agent/tool-dispatch.js';
import { goalShellTrace } from '../../../src/core/goal-progress.js';
import { matchResult, resultLabel, resultTone } from '../../../visualizer/public/js/tool-results.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const write = { id: 'w', name: 'write', arguments: { path: 'example', content: 'first' } };
const read = { id: 'r', name: 'read', arguments: { path: 'example' } };
const overflow = { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 } };

for (const short of [false, true]) test('last permitted turn reserves space for the result inside the hard cap, shortened=' + short, async t => {
  const llm = createScriptedProvider([{ toolCalls: [write] },
    ...(short ? [{ text: 'cut', stopReason: 'length' }] : []), done]);
  const s = await fixture(t, { llm, maxTurns: 2 });
  const r = s.start(), result = await r.done;
  assert.ok(result.ok);
  assert.equal(result.turns, 2);
  assert.equal(llm.calls.length, short ? 3 : 2);
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), 'first');
  assert.doesNotMatch(llm.calls[0].context.messages.at(-1).content, /final turn/i);
  for (const { context } of llm.calls.slice(1)) {
    assert.equal(context.systemPrompt, llm.calls[0].context.systemPrompt);
    assert.deepEqual(context.tools, llm.calls[0].context.tools);
    const instruction = context.messages.at(-1).content;
    assert.match(instruction, /final turn/i);
    assert.match(instruction, /text only/i);
    assert.match(instruction, /\[BLOCKED\]/);
    assert.doesNotMatch(instruction, /smaller tool call/);
    assert.equal(context.messages.at(-2).role, 'toolResult');
  }
  const history = await readAgentHistory(s.runtime, r.workflowId);
  assert.ok(!JSON.stringify(history).includes('final turn'));
});

test('a closing reply cannot execute, request approval or claim success beside tool calls', async t => {
  const llm = createScriptedProvider([{ ...done, toolCalls: [write, read] }]), tools = [];
  const s = await fixture(t, { llm, maxTurns: 1, onTool: data => tools.push(data.tool) });
  const r = s.start(), result = await r.done;
  assert.equal(result.ok, false);
  assert.equal(result.keyword, null);
  assert.match(result.failure.message, /max-turns/);
  assert.equal(llm.calls.length, 1);
  assert.deepEqual(tools, []);
  await assert.rejects(fs.stat(path.join(s.dir, 'example')), { code: 'ENOENT' });
  const history = await readAgentHistory(s.runtime, r.workflowId, { forContinuation: true });
  assert.deepEqual(history.slice(-2).map(m => m.toolCallId), ['w', 'r']);
  for (const message of history.slice(-2)) {
    assert.equal(message.isError, true);
    assert.match(message.content, /^Not executed.*final turn/i);
  }
});

test('a lead closing prompt uses the lead status vocabulary and cannot delegate', async t => {
  const llm = createScriptedProvider([{ toolCalls: [{ id: 'x', name: 'team_status', arguments: {} }] }]);
  let sent = 0;
  const s = await fixture(t, { llm, agentId: 'michael', maxTurns: 1,
    agentConfig: { tools: ['team_status'], keywords: ['ANSWER_READY', 'REPORT_READY'] },
    onOrchestrate: () => { sent++; return { content: 'unexpected' }; } });
  assert.equal((await s.start().done).ok, false);
  assert.equal(sent, 0);
  assert.match(llm.calls[0].context.messages.at(-1).content, /\[REPORT_READY\]/);
  assert.doesNotMatch(llm.calls[0].context.messages.at(-1).content, /\[TASK_COMPLETE\]/);
});

test('existing workflow inputs retain their final-turn dispatch order', async t => {
  const llm = createScriptedProvider([{ toolCalls: [write] }]);
  const s = await fixture(t, { llm, maxTurns: 1 });
  const register = s.runtime.registerWorkflow.bind(s.runtime);
  s.runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
    const legacy = { ...input };
    delete legacy.loopPolicyVersion;
    return body(wf, legacy);
  });
  const result = await s.start().done;
  assert.match(result.failure.message, /max-turns/);
  assert.equal(await fs.readFile(path.join(s.dir, 'example'), 'utf8'), 'first');
});

for (const recover of [false, true]) test('hard overflow can recover from a tool-using summary once, recover=' + recover, async t => {
  const wrong = { text: 'I will write', toolCalls: [write], usage: { input: 20 } };
  const llm = createScriptedProvider([{ toolCalls: [read], usage: { input: 10 } }, overflow, wrong,
    recover ? { text: 'Reported missing file.', usage: { input: 30 } } : wrong, done]);
  const tools = [], warnings = [];
  const s = await fixture(t, { llm, onTool: data => tools.push(data.tool), onLog: d => warnings.push(d.level) });
  const r = s.start(), result = await r.done;
  assert.equal(result.ok, recover, result.failure?.message);
  assert.equal(llm.calls.length, recover ? 5 : 4);
  assert.deepEqual(tools, ['read']);
  assert.deepEqual(warnings, recover ? [] : ['warn']);
  assert.match(llm.calls[2].context.messages.at(-1).content, /plain text only/i);
  assert.match(llm.calls[3].context.messages.at(-1).content, /no tools/i);
  assert.equal(result.usage.input, recover ? 60 : 50);
  await assert.rejects(fs.stat(path.join(s.dir, 'example')), { code: 'ENOENT' });
  assert.doesNotMatch(JSON.stringify(await readAgentHistory(s.runtime, r.workflowId)), /I will write/);
});

function clocked() {
  let time = 1700000000000;
  const wf = { workflowId: 'run', now: async () => time, runStep: async fn => fn() };
  const events = [], messages = [];
  const state = async (phase, detail) => { if (phase === 'waiting_approval') events.push(detail); };
  return { wf, events, state, messages, now: () => time, advance: ms => { time += ms; },
    append: async message => { messages.push(message); } };
}

for (const elapsed of [19500, 20500]) test('checkpointed approval deadline limits a 60s prompt to 20s, delivery at ' + elapsed, async () => {
  const c = clocked(), deadline = c.now() + 20000;
  c.wf.recv = async (topic, settings) => {
    assert.equal(topic, 'tool_approval');
    assert.equal(settings.timeoutSeconds, 20);
    c.advance(elapsed);
    return { workflowId: 'run', step: 'tool:0:0', callId: 'w', approved: true };
  };
  const wait = createApprovalGate(c.wf, c.state, 60, deadline);
  const pending = wait('tool:0:0', write, write.arguments);
  if (elapsed < 20000) assert.equal((await pending).approved, true);
  else await assert.rejects(pending, { name: 'AgentTimeout' });
  const [detail] = c.events;
  assert.equal(detail.deadline, new Date(deadline).toISOString());
  assert.equal(detail.timeoutSeconds, 20);
  assert.equal(detail.limitedBy, 'agent_timeout');
});

test('a response processed after the approval deadline is never accepted on recovery', async () => {
  const c = clocked();
  c.wf.recv = async () => {
    c.advance(62000);
    return { workflowId: 'run', step: 'tool:0:0', callId: 'w', approved: true };
  };
  const wait = createApprovalGate(c.wf, c.state, 60, Infinity);
  assert.equal(await wait('tool:0:0', write, write.arguments), null);
});

test('an agent deadline reached in a mutation guard prevents disk changes even after approval', async t => {
  const s = await fixture(t), c = clocked();
  t.mock.method(Date, 'now', c.now);
  c.wf.recv = async () => {
    c.advance(19000);
    return { workflowId: 'run', step: 'tool:0:0', callId: 'w', approved: true };
  };
  const dispatch = createToolDispatcher({ ...c, errorEnv: {}, agentDeadline: c.now() + 20000,
    input: { cwd: s.dir, allow: ['write'], approvals: { tools: ['write'], timeoutSeconds: 60 }, loopPolicyVersion: 1 },
    deps: { controller: new AbortController(), beforeMutation: async () => c.advance(2000) } });
  await assert.rejects(dispatch([write], 0), { agentFailure: 'timeout' });
  await assert.rejects(fs.stat(path.join(s.dir, 'example')), { code: 'ENOENT' });
  assert.equal(c.messages.length, 1);
  assert.match(c.messages[0].content, /^Not executed/);
});

for (const repaired of [false, true]) test('shell results describe an earlier failed edit until the file is corrected, repaired=' + repaired, async t => {
  const edit = (id, oldText) => ({ id, name: 'edit', arguments: { path: 'example', oldText, newText: 'fixed' } });
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  const inspect = id => ({ id, name: shell, arguments: { command: 'echo PASS' } });
  const llm = createScriptedProvider([{ toolCalls: [edit('wrong', 'not found'),
    ...(repaired ? [edit('repair', 'start')] : []), inspect('inspect')] }, { toolCalls: [inspect('next')] }, done]);
  const ends = [];
  const s = await fixture(t, { llm, agentConfig: { tools: ['edit', shell] },
    numberShellRequests: true, onToolEnd: data => ends.push(data) });
  const file = path.join(s.dir, 'example');
  await fs.writeFile(file, 'start');
  assert.equal((await s.start().done).ok, true);
  const first = llm.calls[1].context.messages.at(-1), second = llm.calls[2].context.messages.at(-1);
  assert.match(first.content, /^\[shell #1\]\n/);
  assert.match(first.content, /PASS/);
  assert.equal(first.isError, false);
  assert.equal(/earlier.*failed/i.test(first.content), !repaired);
  assert.doesNotMatch(second.content, /earlier.*failed/i);
  assert.equal(ends.filter(e => e.tool === shell)[0].staleAfter, repaired ? undefined : 1);
  assert.equal(await fs.readFile(file, 'utf8'), repaired ? 'fixed' : 'start');
});

test('a command may exit successfully after an omitted change, but cannot verify that change', () => {
  const id = 'a'.repeat(24);
  const event = { agent: 'dwight', instanceId: 'dwight-m1' };
  const call = { ...event, tool: 'bash', toolCallId: id };
  const toolResult = { tool: 'bash', toolCallId: id, exitCode: 0, outcome: 'ok', staleAfter: 2 };
  const result = matchResult(call, { ...event, toolResult });
  assert.equal(result.staleAfter, 2);
  assert.match(resultLabel(result), /Exit 0.*earlier.*failed/i);
  assert.equal(resultTone(result), 'warn');
  const trace = goalShellTrace(false, 'sample');
  trace.start({ tool: 'bash', seq: 1 });
  trace.finish(toolResult);
  assert.equal(trace.request(1).status, 'unknown');
  assert.equal(trace.data.ok, 0);
});
