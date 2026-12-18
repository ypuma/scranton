import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDurableRuntime } from '../../../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../../../src/core/llm/index.js';
import { startAgent, approveToolCall, readAgentHistory, validApprovalStep } from '../../../src/core/agent/index.js';
import { bindingSpec, compatible } from '../../../src/core/agent/bindings.js';
import { scratch, canRunScripts } from './setup.js';

const supported = (title, fn) => test(title, { skip: !canRunScripts }, fn);
const code = (code, id = 'js', options = {}) => ({ name: 'codemode', id, arguments: { code, ...options } });
const method = 'tools.mcp__sales_db__get_item';
const call = id => 'await ' + method + '({ id: ' + id + ' })';

async function setup(t, calls, settings, extra = {}) {
  const { dir, env, requests, profile } = await scratch(t);
  const runtime = await createDurableRuntime({ databasePath: path.join(dir, 'db.sqlite'), markerDir: path.join(dir, 'markers'), executorId: 'mcp', appVersion: 'mcp', env: {} });
  t.after(() => runtime.shutdown());
  const llm = createScriptedProvider([...calls.map(toolCalls => ({ toolCalls })), { text: 'Finished [TASK_COMPLETE]' }]);
  const events = [];
  const options = { runtime, llm, model: getModel('openai', 'gpt-4o'), cwd: dir, hiveDir: dir, instanceId: 'dwight-m1', agentId: 'dwight',
    message: 'Use the ledger', agentConfig: { tools: ['read', 'write'], keywords: ['TASK_COMPLETE'] }, env, mcp: profile(settings),
    runId: 'run-1', invocationKey: 'm1/cycle-1/implement', approvals: { tools: [], timeoutSeconds: 4 },
    onTool: (item, step) => events.push({ ...item, step }), onToolEnd: (item, step) => events.push({ ...item, step }),
    ...extra };
  const start = () => startAgent(options);
  const agent = start();
  async function waiting(ordinal) {
    for (let i = 0; i < 250; i++) {
      const current = await runtime.getEvent(agent.workflowId, 'agent_state', { timeoutSeconds: 0 });
      if (current?.phase === 'waiting_approval' && current.detail.step.endsWith(':mcp:' + ordinal)) return current.detail;
      if (current?.phase === 'done') break;
      await sleep(10);
    }
    assert.fail('No MCP approval ' + ordinal);
  }
  async function finish() {
    const result = await agent.done;
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    const history = await readAgentHistory(runtime, agent.workflowId);
    return history.filter(m => m.role === 'toolResult');
  }
  return { dir, agent, start, runtime, events, waiting, llm, finish, requests, profile };
}

test('nested approval keys are narrow, and changed MCP bindings cannot resume', async t => {
  assert.equal(validApprovalStep('tool:2:1:mcp:3'), true);
  for (const step of ['tool:2:1:mcp', 'tool:1:0:mcp:-1', 'tool:1:0:mcp:2:3']) assert.equal(validApprovalStep(step), false);
  const { profile } = await scratch(t);
  const binding = bindingSpec({ mcp: profile() });
  assert.doesNotMatch(JSON.stringify(binding), /1629|fixture|sales-db/);
  assert.ok(compatible({ binding }, { mcp: profile() }));
  assert.equal(compatible({ binding }, { mcp: profile({ autoApprove: ['get-item'] }) }), false);
  assert.equal(compatible({ binding }, {}), false);
});

supported('one model-facing tool, parallel calls, cached discovery, filtered output and workflow-local state', async t => {
  const s = await setup(t, [[code(`
    const rows = await Promise.all([1, 2].map(id => ${method}({id})));
    const amounts = rows.map(r => r.structuredContent.amount);
    store("sum", amounts[0] + amounts[1]);
    return rows.map(r => r.structuredContent.overlap).sort();`)],
    [code('store("sum", 999);throw Error("oops")', 'bad')], [code('return load("sum")', 'last')]],
  { autoApprove: ['get-item'] });
  const result = await s.finish();
  assert.match(result[0].content, /\[1,2\]/);
  assert.equal(result[1].isError, true);
  assert.match(result[2].content, /completed\n30/);
  const tools = s.llm.calls[0].context.tools;
  assert.equal(tools.filter(t => t.name === 'codemode').length, 1);
  assert.doesNotMatch(JSON.stringify(tools), /ledger entry|mcp__sales_db__get_item/);
  assert.doesNotMatch(JSON.stringify([s.events, s.llm.calls, result]), /large-data-|demo-secret-1629/);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/list').length, 2);
  assert.equal((await s.start().done).ok, true);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 2);
});

supported('each MCP call asks for exact arguments, stale replies do nothing and denial skips only that call', async t => {
  const s = await setup(t, [[code(`
    const results=[];
    for(const id of [1,2,3]) {
      try { results.push((await ${method}({id})).structuredContent.amount); }
      catch (e) { results.push(e.message); }
    }
    return results;`)]], {}, { permissions: 'bypass' });
  for (let i = 0; i < 3; i++) {
    const item = await s.waiting(i);
    assert.equal(item.step, 'tool:0:0:mcp:' + i);
    assert.equal(item.tool, 'mcp__sales_db__get_item');
    assert.deepEqual(item.args, { id: i + 1 });
    assert.equal(item.mcp.server, 'sales-db');
    assert.equal(item.mcp.tool, 'get-item');
    assert.equal(item.mcp.parent, 'js');
    if (!i) await approveToolCall(s.runtime, s.agent.workflowId, { ...item, step: 'tool:0:0' }, false, 'stale');
    await approveToolCall(s.runtime, s.agent.workflowId, item, i !== 1, 'test');
  }
  const [result] = await s.finish();
  assert.match(result.content, /10,.*denied.*30/i);
  assert.deepEqual((await s.requests()).filter(p => p.method === 'tools/call').map(p => p.params.arguments.id), [1, 3]);
  assert.equal(s.events.filter(e => e.reason === 'denied').length, 1);
});

supported('an ambiguous transport failure is never retried, blocks further effects and still permits inspection', async t => {
  const s = await setup(t, [[code('try { await tools.mcp__sales_db__crash({}); } catch {} ' + call(2)), code(call(3), 'again'),
    { name: 'read', id: 'inspect', arguments: { path: 'stdio.jsonl' } }]], { autoApprove: ['crash', 'get-item'] });
  const results = await s.finish();
  assert.match(results[0].content, /outcome unknown/i);
  assert.match(results[1].content, /Not executed:.*uncertain outcome/i);
  assert.equal(results[2].isError, false);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 1);
  assert.ok(s.events.some(e => e.tool === 'mcp__sales_db__crash' && e.uncertain));
});

supported('invalid requests and approval expiry do not send a tools/call', async t => {
  const s = await setup(t, [[code(call(0))], [code(call(1), 'expire')]], {}, { approvals: { tools: [], timeoutSeconds: 0.05 } });
  const [bad, expired] = await s.finish();
  assert.match(bad.content, /range/);
  assert.match(expired.content, /expired|timed out/);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 0);
});

supported('a gate or a project declaring codemode cannot grant itself access', async t => {
  for (const role of [{ agentId: 'angela' }, { mcp: undefined }]) {
    const s = await setup(t, [[code(call(1))]], {}, { ...role, agentConfig: { tools: ['read', 'codemode'] } });
    const [result] = await s.finish();
    assert.match(result.content, /not allowed/);
    assert.equal(s.llm.calls[0].context.tools.some(t => t.name === 'codemode'), false);
    assert.deepEqual(await s.requests(), []);
  }
});

supported('workflow step storage omits raw responses and oversized script output', async t => {
  const s = await setup(t, [[code('const a=' + call(2) + ';return a.content[0].text', 'js', { max_output_tokens: 80 })]], { autoApprove: ['get-item'] });
  const [message] = await s.finish();
  assert.match(message.content, /omitted/);
  const db = new DatabaseSync(path.join(s.dir, 'db.sqlite'), { readOnly: true });
  try {
    const records = db.prepare('select name, length(output) as bytes from operations order by bytes desc').all();
    assert.ok(records[0].bytes < 10000, JSON.stringify(records[0]));
  } finally { db.close(); }
});

supported('goal checks see only earlier effects, and recheck budget before MCP dispatch', async t => {
  const unknown = new Set();
  let budgetChecks = 0;
  const s = await setup(t, [[code(call(1))]], { autoApprove: ['get-item'] }, {
    beforeTool() { if (unknown.size) throw new Error('Pending unknown effect'); },
    beforeMutation() { budgetChecks++; },
    onTool({ parentStep }, step) { if (parentStep) unknown.add(step); },
    onToolEnd({ uncertain }, step) { if (!uncertain) unknown.delete(step); },
  });
  const [message] = await s.finish();
  assert.equal(message.isError, false);
  assert.equal(unknown.size, 0);
  assert.equal(budgetChecks, 1);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 1);
});

supported('the final budget gate can veto a nested MCP call after approval', async t => {
  const s = await setup(t, [[code(call(1))]], { autoApprove: ['get-item'] }, {
    beforeMutation() { throw new Error('Budget used'); },
  });
  const result = await s.agent.done;
  assert.equal(result.ok, false);
  assert.match(result.failure.message, /Budget used/);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 0);
  assert.ok(s.events.some(e => e.tool.startsWith('mcp__') && e.reason === 'skipped'));
});

supported('a timed-out MCP request cancels stdio work and holds the rest of the batch', async t => {
  const s = await setup(t, [[code('await tools.mcp__sales_db__hang({})'), code(call(2), 'later')]], {
    autoApprove: ['hang', 'get-item'], timeout: 0.6,
  });
  const [first, second] = await s.finish();
  assert.match(first.content, /outcome unknown/i);
  assert.match(second.content, /Not executed/);
  const sent = await s.requests();
  assert.equal(sent.filter(p => p.method === 'tools/call').length, 1);
  assert.equal(sent.find(p => p.method === 'notifications/cancelled')?.params.requestId, sent.find(p => p.method === 'tools/call')?.id);
});

supported('an explicit RPC parameter rejection is catchable without freezing the workflow', async t => {
  const s = await setup(t, [[code('try { ' + call(404) + ' } catch (e) { text(e.message) } return (' + call(2) + ').structuredContent.amount')]],
    { autoApprove: ['get-item'] });
  const [message] = await s.finish();
  assert.match(message.content, /rejected.*32602.*\n20/i);
  assert.doesNotMatch(message.content, /private server|unknown/i);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 2);
  assert.ok(s.events.some(e => e.tool === 'mcp__sales_db__get_item' && e.isError && !e.uncertain));
});

supported('bad options are a correctable tool error and do not touch the server', async t => {
  const s = await setup(t, [[code('// @options: oops\n' + call(1))], [code('return 5', 'next')]]);
  const [bad, good] = await s.finish();
  assert.equal(bad.isError, true);
  assert.match(bad.content, /options/i);
  assert.match(good.content, /completed\n5/);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 0);
});

supported('calls launched with too little time left are skipped before transport', async t => {
  const s = await setup(t, [[code(call(1), 'late', { timeout_ms: 100 })], [code('return 6', 'next')]], { autoApprove: ['get-item'] });
  const [early, next] = await s.finish();
  assert.match(early.content, /timed out|time budget|time left/i);
  assert.doesNotMatch(early.content, /unknown/i);
  assert.match(next.content, /completed\n6/);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 0);
});

supported('a fresh model turn cannot silently repeat an auto-approved tool after losing its response', async t => {
  const script = 'await tools.mcp__sales_db__crash({})';
  const s = await setup(t, [[code(script)], [code(script, 'again')]], { autoApprove: ['crash'] });
  const pending = await s.waiting(0);
  assert.equal(pending.step, 'tool:1:0:mcp:0');
  assert.equal(pending.mcp.priorUnknown, true);
  await approveToolCall(s.runtime, s.agent.workflowId, pending, false, 'test');
  const [lost, refused] = await s.finish();
  assert.match(lost.content, /outcome unknown/i);
  assert.match(refused.content, /denied/i);
  assert.equal((await s.requests()).filter(p => p.method === 'tools/call').length, 1);
});
