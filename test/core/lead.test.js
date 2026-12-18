import './isolation-test-root.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { assertContract, ofType, readEvents, runFake, tempDir } from './helpers.js';
import { loadConfig } from '../../src/core/config.js';
import { createDurableClient } from '../../src/core/durable/index.js';
import { SQLiteRuntime } from '../../src/core/durable/sqlite.js';
import { agentWorkflowId, readAgentHistory } from '../../src/core/agent/index.js';
import { createCommandQueue, continuableHistory, runLead } from '../../src/core/lead.js';
import { initialState, reduce } from '../../src/core/state.js';
import { normalizeWorkflow, ROLE_NAMES } from '../../src/core/workflow.js';

const SCRATCH = '.scratch/lead/tmp';
const NO_TTY = { isTTY: false };
const lead = (cfg) => { cfg.execution.lead = true; };
const worktree = (maxParallel = 1) => (cfg) => { cfg.execution = { ...cfg.execution, lead: true, maxParallel, isolation: 'worktree', sandbox: { mode: 'host' } }; };
const runLeadFake = (t, options = {}) => runFake(t, { scratch: SCRATCH, configure: lead, stdin: NO_TTY, stdout: { ...NO_TTY, write() {} }, ...options });
const at = (events, predicate) => events.findIndex(predicate);

/** The lead's own durable conversation: tool calls with their results, as the model saw them. */
async function leadHistory(run, attempt = 1) {
  const client = await createDurableClient({ hiveDir: run.config.hiveDir });
  try {
    const messages = await readAgentHistory(client, agentWorkflowId({ hiveDir: run.config.hiveDir, runId: run.events[0].runId, instanceId: 'michael', invocationKey: `run/cycle-0/michael/lead/attempt-${attempt}` }));
    const calls = new Map();
    const results = [];
    for (const message of messages) {
      if (message.role === 'assistant') for (const block of message.content) if (block.type === 'toolCall') calls.set(block.id, block);
      if (message.role === 'toolResult') {
        const text = typeof message.content === 'string' ? message.content : message.content.map((b) => b.text ?? '').join('');
        let data = text;
        try { data = JSON.parse(text); } catch { /* plain-text tool output, e.g. ls */ }
        results.push({ name: calls.get(message.toolCallId)?.name, args: calls.get(message.toolCallId)?.arguments, isError: message.isError, data });
      }
    }
    return { messages, results };
  } finally { await client.shutdown(); }
}

test('lead happy path: one Planner session runs three milestones in the classic event order', async (t) => {
  const run = await runLeadFake(t);
  assert.equal(run.result.status, 'success', run.result.summary);
  assert.equal(run.result.summary, 'All 3 milestones passed');
  assertContract(run.events, run.state);
  assert.equal(run.events[0].execution.lead, true);
  assert.deepEqual(run.state.milestones.map((m) => m.status), ['passed', 'passed', 'passed']);
  assert.equal(run.state.status, 'finished');
  assert.equal(run.state.breaker, 'closed');

  // Every Developer and gate workflow was started from a lead tool call and ran to completion.
  assert.deepEqual(ofType(run.events, 'agent_finished').filter((e) => e.agent !== 'michael').map((e) => [e.instanceId, e.exitCode]), ['m1', 'm2', 'm3'].flatMap((id) => [[`dwight-${id}`, 0], [`angela-${id}`, 0]]));
  const leads = run.invocations.filter((i) => i.role === 'michael');
  assert.equal(leads.length, 1, 'exactly one Planner invocation leads the run');
  assert.equal(leads[0].invocationKey, 'run/cycle-0/michael/lead/attempt-1');
  for (const tool of ['read', 'grep', 'find', 'ls', 'plan_set', 'delegate', 'milestone_finish', 'ask_human', 'team_status']) assert.ok(leads[0].agentConfig.tools.includes(tool), tool);
  assert.deepEqual(leads[0].agentConfig.keywords, ['REPORT_READY', 'ANSWER_READY']);
  assert.match(leads[0].systemPrompt, /## Lead mode/);
  assert.match(leads[0].message, /## Team\n\n- `dwight` - Developer[\s\S]*- `angela` - QA Tester \(gate, stage 1\)[\s\S]*\[TEST_PASSED\][\s\S]*## Limits/);
  assert.equal(ofType(run.events, 'agent_finished').filter((e) => e.agent === 'michael').map((e) => e.keyword).join(), 'REPORT_READY');

  for (const [i, id] of ['m1', 'm2', 'm3'].entries()) {
    const started = at(run.events, (e) => e.type === 'milestone_started' && e.milestoneId === id);
    const task = at(run.events, (e) => e.type === 'hive_write' && e.to === 'dwight' && e.milestoneId === id && e.kind === 'task');
    const built = at(run.events, (e) => e.type === 'agent_finished' && e.instanceId === `dwight-${id}`);
    const handoff = at(run.events, (e) => e.type === 'hive_write' && e.from === 'dwight' && e.to === 'angela' && e.milestoneId === id);
    const checked = at(run.events, (e) => e.type === 'agent_finished' && e.instanceId === `angela-${id}`);
    const passed = at(run.events, (e) => e.type === 'cycle_result' && e.milestoneId === id && e.result === 'passed');
    const finished = at(run.events, (e) => e.type === 'milestone_finished' && e.milestoneId === id);
    assert.ok(started >= 0 && started < task && task < built && built < handoff && handoff < checked && checked < passed && passed === finished - 1, id);
    assert.equal(run.events[started].index, i);
    if (i) assert.ok(started > at(run.events, (e) => e.type === 'milestone_finished' && e.milestoneId === `m${i}`), `${id} waits for its prerequisite`);
  }
  assert.deepEqual(ofType(run.events, 'hive_write').slice(0, 3).map((e) => `${e.from}>${e.to}:${e.kind}`), ['human>michael:plan_request', 'michael>dwight:task', 'dwight>angela:handoff']);
  for (const f of ['todo.js', 'cli.js', 'README.md', path.join('test', 'todo.test.js')]) assert.ok(fs.existsSync(path.join(run.config.workspace, f)), f);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run.config.hiveDir, 'michael', 'plan.json'), 'utf8')).milestones.length, 3);
});

test('human chat to michael steers the running lead at its next turn', async (t) => {
  let orchestrator, sent;
  const run = await runLeadFake(t, {
    beforeRun: (o) => { orchestrator = o; },
    listener: (e) => { if (!sent && e.type === 'agent_tool' && e.instanceId === 'dwight-m1') sent = orchestrator.chat.send('human', { to: 'michael', text: 'Keep the CLI tiny.' }); }
  });
  assert.equal(run.result.status, 'success');
  assert.equal((await sent).delivery, 'delivered');
  const { messages } = await leadHistory(run);
  assert.ok(messages.some((m) => m.role === 'user' && /\[Message from human; id [^\]]+\]\nKeep the CLI tiny\./.test(m.content)));
});

test('lead mode records only when enabled and the prompt audit hashes the lead section', async (t) => {
  const classic = await runFake(t, { scratch: SCRATCH, noPlan: false });
  assert.equal(Object.hasOwn(classic.events[0].execution, 'lead'), false);
  const led = await runLeadFake(t);
  assert.equal(led.events[0].execution.lead, true);
  assert.notEqual(led.events[0].prompts.michael.sha256, classic.events[0].prompts.michael.sha256);
  assert.equal(led.events[0].prompts.dwight.sha256, classic.events[0].prompts.dwight.sha256);
  assert.match(fs.readFileSync(path.join(led.config.hiveDir, 'michael', 'system.md'), 'utf8'), /## Lead mode[\s\S]*`delegate`/);
});

test('a re-delegated Developer continues its session; fresh sessions and persistentSessions:false start over', async (t) => {
  const continued = await runLeadFake(t, { scenario: 'flaky' });
  assert.equal(continued.result.status, 'success', continued.result.summary);
  assert.deepEqual(ofType(continued.events, 'cycle_result').filter((e) => e.milestoneId === 'm2').map((e) => [e.cycle, e.result, e.failedCycles]), [[1, 'failed', 1], [2, 'passed', 0]]);
  const [first, second] = continued.invocations.filter((i) => i.instanceId === 'dwight-m2');
  assert.equal(first.messages.length, 1);
  assert.equal(second.sessionId, first.sessionId, 'the provider prompt cache keeps the same session');
  assert.ok(second.messages.length > 2);
  assert.deepEqual(second.messages[0], first.messages[0], 'the second invocation starts with the first conversation');
  assert.equal(second.messages.at(-1).role, 'user');
  assert.match(second.messages.at(-1).content, /kind: bug_report[\s\S]*# Follow-up: milestone m2[\s\S]*## Message from the orchestrator[\s\S]*The gates failed on your last delivery/);
  assert.equal(second.cwd, first.cwd);
  const history = await leadHistory(continued);
  const redo = history.results.find((r) => r.name === 'delegate' && r.args.tasks[0].milestone === 'm2' && r.data.results[0].cycle === 2);
  assert.equal(redo.data.results[0].session.mode, 'continued');
  assert.equal(redo.data.results[0].session.id, first.sessionId);
  assert.equal(redo.data.results[0].session.contextTokens, 920);
  assert.equal(redo.data.results[0].session.contextPercent, 1);

  // Gates verify each delivery without the earlier conversation unless the orchestrator asks to continue.
  const [check, recheck] = continued.invocations.filter((i) => i.instanceId === 'angela-m2');
  assert.notEqual(recheck.sessionId, check.sessionId);
  assert.equal(recheck.messages.length, 1);
  const gate = history.results.find((r) => r.name === 'delegate' && r.args.tasks[0].agent === 'angela' && r.args.tasks[0].milestone === 'm2' && r.data.results[0].cycle === 2);
  assert.equal(gate.data.results[0].session.mode, 'fresh');

  for (const [label, options] of [['fresh', { env: { SCRANTON_FAKE_LEAD_SESSION: 'fresh' } }], ['persistentSessions:false', { configure: (cfg) => { cfg.execution.lead = true; cfg.execution.persistentSessions = false; } }]]) {
    const run = await runLeadFake(t, { scenario: 'flaky', ...options });
    assert.equal(run.result.status, 'success', label);
    const [a, b] = run.invocations.filter((i) => i.instanceId === 'dwight-m2');
    assert.notEqual(b.sessionId, a.sessionId, label);
    assert.equal(b.messages.length, 1, label);
    const results = (await leadHistory(run)).results.filter((r) => r.name === 'delegate' && r.args.tasks[0].agent === 'dwight' && r.args.tasks[0].milestone === 'm2');
    assert.equal(results.at(-1).data.results[0].session.mode, 'fresh', label);
  }
});

test('milestone_finish passed is refused until the gates pass on the latest delivery (shared mode)', async (t) => {
  const run = await runLeadFake(t, { env: { SCRANTON_FAKE_LEAD_FINISH_EARLY: '1' } });
  assert.equal(run.result.status, 'success', run.result.summary);
  const finishes = (await leadHistory(run)).results.filter((r) => r.name === 'milestone_finish' && r.args.milestone === 'm1');
  assert.deepEqual(finishes.map((r) => r.isError), [true, true, false]);
  assert.match(finishes[0].data.error, /m1 cannot pass yet: QA Tester \(angela\) has not passed on the Developer's latest delivery \(delivery 1\)/);
  assert.match(finishes[1].data.error, /delivery 2/, 'a newer delivery invalidates the earlier pass');
  const m1 = run.events.filter((e) => e.milestoneId === 'm1' && ['gate_result', 'cycle_result', 'milestone_finished'].includes(e.type)).map((e) => `${e.type}:${e.result ?? e.status}`);
  assert.deepEqual(m1, ['gate_result:passed', 'gate_result:passed', 'cycle_result:passed', 'milestone_finished:passed']);
  assert.equal(ofType(run.events, 'agent_finished').filter((e) => e.instanceId === 'dwight-m1').length, 2);
});

test('worktree isolation: the workspace gets a milestone only when milestone_finish passes', async (t) => {
  const seen = [];
  let workspace;
  const run = await runLeadFake(t, {
    env: { SCRANTON_FAKE_LEAD_FINISH_EARLY: '1' }, configure: worktree(1),
    beforeRun: (o) => { workspace = o.config.workspace; },
    listener: (e) => {
      if (e.type === 'gate_result' && e.milestoneId === 'm1' || e.type === 'agent_tool' && e.agent === 'michael' && e.tool === 'milestone_finish' && /^m1 /.test(e.detail) || e.type === 'milestone_integrated' && e.milestoneId === 'm1') {
        seen.push([e.type, fs.existsSync(path.join(workspace, 'todo.js'))]);
      }
    }
  });
  assert.equal(run.result.status, 'success', run.result.summary);
  assert.deepEqual(seen, [
    ['agent_tool', false], ['gate_result', false], ['agent_tool', false], ['gate_result', false], ['agent_tool', false], ['milestone_integrated', true]
  ]);
  assert.ok(ofType(run.events, 'milestone_integrated').length === 3);
  assert.ok(run.events.at(-1).integrated?.paths.includes('todo.js'));
  assert.deepEqual(run.state.integrated, run.events.at(-1).integrated);
  const dwight = run.invocations.find((i) => i.instanceId === 'dwight-m1'), angela = run.invocations.find((i) => i.instanceId === 'angela-m1');
  assert.notEqual(dwight.cwd, run.config.workspace);
  assert.notEqual(dwight.cwd, angela.cwd);
  assert.match(angela.message, /## Changed files\n\n- todo\.js[\s\S]*## Orchestrator notes\n\nCheck m1/);
});

test('plan revisions keep started and finished milestones and reject changing them', async (t) => {
  const run = await runLeadFake(t, { env: { SCRANTON_FAKE_LEAD_REVISE: '1' } });
  assert.equal(run.result.status, 'success', run.result.summary);
  const plans = ofType(run.events, 'plan_ready');
  assert.equal(plans.length, 2);
  assert.equal(Object.hasOwn(plans[0], 'revision'), false);
  assert.equal(plans[1].revision, 1);
  assert.deepEqual(plans[1].milestones[0], plans[0].milestones[0]);
  assert.equal(plans[1].milestones[1].title, 'Command line interface (revised)');
  assert.equal(plans[1].milestones.length, 2);
  const sets = (await leadHistory(run)).results.filter((r) => r.name === 'plan_set');
  assert.deepEqual(sets.map((r) => r.isError), [false, true, false]);
  assert.match(sets[1].data.error, /m1 is passed: repeat it unchanged at position 1/);
  assert.equal(sets[2].data.revision, 1);
  assert.deepEqual(run.state.milestones.map((m) => [m.id, m.status, m.title]), [['m1', 'passed', 'Todo storage module'], ['m2', 'passed', 'Command line interface (revised)']]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run.config.hiveDir, 'michael', 'plan.json'), 'utf8')).milestones.length, 2);

  // The reducer keeps an existing milestone's progress across a revision.
  const events = run.events.slice(0, run.events.indexOf(plans[1]) + 1);
  const state = events.reduce(reduce, initialState());
  assert.deepEqual(state.milestones.map((m) => [m.id, m.status, m.cycle, m.title]), [['m1', 'passed', 1, 'Todo storage module'], ['m2', 'pending', 0, 'Command line interface (revised)']]);
  const before = events.slice(0, -1).reduce(reduce, initialState());
  assert.equal(before.milestones.length, 3);
  const fresh = reduce(before, { ...plans[1], revision: undefined });
  assert.equal(fresh.milestones[0].status, 'pending', 'a first plan_ready (no revision) still resets');
});

test('breaker: the cycle cap trips before the next Developer task; skip closes the milestone and the lead is told', async (t) => {
  const run = await runLeadFake(t, { scenario: 'breaker', onBreaker: 'skip', config: { maxFailedCycles: 3, maxStalledCycles: 10 } });
  assert.equal(run.result.status, 'partial');
  assert.equal(run.result.summary, '1 passed, 2 skipped');
  assertContract(run.events, run.state);
  assert.deepEqual(ofType(run.events, 'cycle_result').filter((e) => e.milestoneId === 'm2').map((e) => [e.cycle, e.result, e.failedCycles]), [[1, 'failed', 1], [2, 'failed', 2], [3, 'failed', 3]]);
  const seq = run.events.filter((e) => ['circuit_breaker', 'hitl_request', 'hitl_response', 'milestone_finished'].includes(e.type) && e.milestoneId === 'm2').map((e) => `${e.type}:${e.state ?? e.decision ?? e.status ?? ''}`);
  assert.deepEqual(seq, ['circuit_breaker:tripped', 'hitl_request:', 'hitl_response:skip', 'circuit_breaker:reset', 'milestone_finished:skipped']);
  const tripped = ofType(run.events, 'circuit_breaker')[0];
  assert.deepEqual([tripped.cause, tripped.failedCycles, tripped.maxFailedCycles], ['limit', 3, 3]);
  assert.match(ofType(run.events, 'hitl_request')[0].reason, /^m2 reached the cycle limit \(3\): QA report for m2/);
  assert.equal(ofType(run.events, 'agent_finished').filter((e) => e.instanceId === 'dwight-m2').length, 3, 'no fourth Developer task started');
  const told = (await leadHistory(run)).results.filter((r) => r.name === 'delegate').flatMap((r) => r.data.results ?? []).find((r) => r.skipped);
  assert.equal(told.milestone, 'm2');
  assert.equal(told.milestoneStatus, 'skipped');
  assert.match(told.error, /skipped m2 when the circuit breaker tripped \(limit\)/);
  assert.deepEqual(run.state.milestones.map((m) => m.status), ['passed', 'skipped', 'skipped']);
});

test('breaker feedback resets the window and reaches the Developer under Human feedback', async (t) => {
  const calls = [];
  const run = await runLeadFake(t, { scenario: 'breaker', config: { maxFailedCycles: 2, maxStalledCycles: 10 }, hitl: async (ctx) => { calls.push(ctx); return { decision: 'feedback', feedback: 'Store todos.json in the current directory.' }; } });
  assert.equal(run.result.status, 'success', run.result.summary);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].excerptLabel, 'Gate reports');
  const write = ofType(run.events, 'hive_write').find((e) => e.kind === 'feedback');
  assert.deepEqual([write.from, write.to, write.milestoneId, write.cycle], ['human', 'dwight', 'm2', 3]);
  assert.ok(at(run.events, (e) => e.type === 'circuit_breaker' && e.state === 'reset') < run.events.indexOf(write));
  const inbox = run.invocations.filter((i) => i.instanceId === 'dwight-m2').at(-1).message;
  assert.match(inbox, /## Human feedback\n\nStore todos\.json/);
  const result = (await leadHistory(run)).results.filter((r) => r.name === 'delegate').flatMap((r) => r.data.results).find((r) => r.humanFeedback);
  assert.equal(result.humanFeedback, 'Store todos.json in the current directory.');
});

test('ask_human round trip through the injected hitl', async (t) => {
  const calls = [];
  const run = await runLeadFake(t, { env: { SCRANTON_FAKE_LEAD_ASK: '1' }, hitl: async (ctx) => { calls.push(ctx); return { decision: 'feedback', feedback: 'No, keep it to add, list and done.' }; } });
  assert.equal(run.result.status, 'success', run.result.summary);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, 'The Planner asks');
  assert.equal(calls[0].milestoneId, null);
  assert.match(calls[0].reason, /remove" command\?$/);
  const response = ofType(run.events, 'hitl_response')[0];
  assert.deepEqual([response.decision, response.feedback], ['feedback', 'No, keep it to add, list and done.']);
  const answer = (await leadHistory(run)).results.find((r) => r.name === 'ask_human');
  assert.deepEqual(answer.data, { decision: 'feedback', feedback: 'No, keep it to add, list and done.' });
  assert.equal(ofType(run.events, 'circuit_breaker').length, 0);
});

test('a lead that ends early is nudged in the same session, then the leftovers are closed as skipped', async (t) => {
  const run = await runLeadFake(t, { env: { SCRANTON_FAKE_LEAD_END_AFTER: '1' } });
  assert.equal(run.result.status, 'partial');
  assert.equal(run.result.summary, '1 passed, 2 skipped');
  assertContract(run.events, run.state);
  const nudges = ofType(run.events, 'hive_write').filter((e) => e.to === 'michael' && e.kind === 'progress');
  assert.equal(nudges.length, 2);
  const leads = run.invocations.filter((i) => i.role === 'michael');
  assert.deepEqual(leads.map((i) => i.invocationKey), [1, 2, 3].map((n) => `run/cycle-0/michael/lead/attempt-${n}`));
  assert.equal(new Set(leads.map((i) => i.sessionId)).size, 1);
  assert.deepEqual(leads[1].messages.slice(0, leads[0].messages.length), leads[0].messages);
  assert.match(leads[1].messages.at(-1).content, /# The run is not finished[\s\S]*- m2 \(pending\): Command line interface/);
  const closed = ofType(run.events, 'milestone_finished').filter((e) => e.status === 'skipped');
  assert.deepEqual(closed.map((e) => [e.milestoneId, e.reason]), [['m2', 'The orchestrator ended the run without finishing it'], ['m3', 'The orchestrator ended the run without finishing it']]);
  assert.ok(at(run.events, (e) => e.type === 'agent_finished' && e.agent === 'michael' && e === ofType(run.events, 'agent_finished').filter((x) => x.agent === 'michael').at(-1)) < run.events.indexOf(closed[0]));
});

test('abort during a delegated agent ends the run aborted with no runner left', async (t) => {
  let orchestrator, fired = false;
  const run = await runLeadFake(t, {
    env: { SCRANTON_FAKE_DELAY_MS: '80' },
    beforeRun: (o) => { orchestrator = o; },
    listener: (e) => { if (!fired && e.type === 'agent_tool' && e.instanceId === 'dwight-m1') { fired = true; orchestrator.abort('Stop now'); } }
  });
  assert.equal(run.result.status, 'aborted');
  assert.equal(run.result.summary, 'Stop now');
  assertContract(run.events, run.state);
  assert.equal(orchestrator.active.size, 0);
  assert.equal(run.state.status, 'aborted');
  assert.deepEqual(run.state.milestones.map((m) => m.status), ['aborted', 'pending', 'pending']);
  assert.equal(ofType(run.events, 'run_finished').length, 1);
  assert.equal(run.events.at(-1).type, 'run_finished');
  assert.equal(ofType(run.events, 'hitl_request').length, 0);
});

test('one delegate call runs independent Developer tasks concurrently up to maxParallel', async (t) => {
  for (const maxParallel of [2, 1]) {
    const run = await runLeadFake(t, { env: { SCRANTON_FAKE_LEAD_PLAN: 'parallel', SCRANTON_FAKE_DELAY_MS: '40' }, configure: worktree(maxParallel) });
    assert.equal(run.result.status, 'success', `${maxParallel}: ${run.result.summary}`);
    const call = ofType(run.events, 'agent_tool').find((e) => e.agent === 'michael' && e.tool === 'delegate');
    assert.equal(call.detail, 'dwight-m1, dwight-m2', 'both milestones are in one call');
    const secondStarts = at(run.events, (e) => e.type === 'instance_started' && e.instanceId === 'dwight-m2');
    const firstEnds = at(run.events, (e) => e.type === 'agent_finished' && e.instanceId === 'dwight-m1');
    if (maxParallel === 2) assert.ok(secondStarts < firstEnds, 'the two Developer tasks overlap');
    else assert.ok(secondStarts > firstEnds, 'one slot runs them one after the other');
    const m3 = at(run.events, (e) => e.type === 'milestone_started' && e.milestoneId === 'm3');
    assert.ok(m3 > at(run.events, (e) => e.type === 'milestone_integrated' && e.milestoneId === 'm2'));
    assert.ok(m3 > at(run.events, (e) => e.type === 'milestone_integrated' && e.milestoneId === 'm1'));
    if (maxParallel === 2) assert.match(run.invocations.find((i) => i.instanceId === 'dwight-m1').message, /## Parallel milestones[\s\S]*m2 runs in parallel/);
  }
});

test('question scenario: an answer without a plan succeeds; conversation mode publishes it as the reply', async (t) => {
  const run = await runLeadFake(t, { scenario: 'question', configure: (cfg) => { cfg.execution.lead = true; cfg.execution.conversation = true; } });
  assert.equal(run.result.status, 'success');
  assert.equal(run.result.summary, 'Answered by the Planner');
  assert.equal(ofType(run.events, 'plan_ready').length, 0);
  const reply = ofType(run.events, 'run_reply');
  assert.equal(reply.length, 1);
  assert.deepEqual([reply[0].from, reply[0].kind], ['michael', 'answer']);
  assert.doesNotMatch(reply[0].text, /ANSWER_READY/);
  assert.equal(ofType(run.events, 'agent_message').filter((e) => e.agent === 'michael' && e.final).length, 0, 'the published answer is not repeated as a message');
});

test('conversation mode: the lead report ending in REPORT_READY is the reply; no separate report invocation', async (t) => {
  const run = await runLeadFake(t, { configure: (cfg) => { cfg.execution.lead = true; cfg.execution.conversation = true; } });
  assert.equal(run.result.status, 'success');
  assert.equal(run.invocations.filter((i) => i.role === 'michael').length, 1);
  assert.equal(ofType(run.events, 'hive_write').filter((e) => e.kind === 'report_request').length, 0);
  const reply = run.events.at(-2);
  assert.deepEqual([reply.type, reply.from, reply.kind], ['run_reply', 'michael', 'report']);
  assert.match(reply.text, /^Completed the run: 3 of 3 milestones passed/);
});

test('a lead without a plan or answer fails; lead mode rejects noPlan', async (t) => {
  const failed = await runLeadFake(t, { onBreaker: 'skip', env: { SCRANTON_FAKE_FAIL: 'exit1', SCRANTON_FAKE_FAIL_ROLE: 'michael' } });
  assert.equal(failed.result.status, 'failed');
  assert.match(failed.result.summary, /ended the run without a plan or an answer/);
  assert.match(ofType(failed.events, 'hitl_request')[0].reason, /could not continue leading the run: Scripted agent exited with code 1/);
  const rejected = await runLeadFake(t, { noPlan: true });
  assert.equal(rejected.result.status, 'failed');
  assert.match(rejected.result.summary, /Lead mode needs the Planner/);
  assert.equal(rejected.invocations.length, 0);
});

test('config: execution.lead follows flags > env > file > default and validates its type', () => {
  const base = { cwd: path.resolve(SCRATCH), env: {}, fileConfig: {} };
  assert.equal(loadConfig(base).execution.lead, false);
  assert.equal(loadConfig({ ...base, fileConfig: { execution: { lead: true } } }).execution.lead, true);
  assert.equal(loadConfig({ ...base, env: { SCRANTON_LEAD: '1' } }).execution.lead, true);
  assert.equal(loadConfig({ ...base, env: { SCRANTON_LEAD: '0' }, fileConfig: { execution: { lead: true } } }).execution.lead, false);
  assert.equal(loadConfig({ ...base, env: { SCRANTON_LEAD: '1' }, flags: { lead: false } }).execution.lead, false);
  assert.equal(loadConfig({ ...base, flags: { lead: true } }).execution.lead, true);
  for (const value of ['yes', '1', 1, {}]) assert.throws(() => loadConfig({ ...base, fileConfig: { execution: { lead: value } } }), /execution\.lead must be boolean/);
  assert.throws(() => loadConfig({ ...base, env: { SCRANTON_LEAD: 'true' } }), /SCRANTON_LEAD: 1 or 0/);
});

test('reducer: a revision keeps existing entries, adds new ones and drops removed ones', () => {
  let s = reduce(initialState(), { seq: 1, ts: 't', runId: 'r', type: 'run_started', request: 'x', workspace: '/w', execution: { lead: true } });
  s = reduce(s, { seq: 2, ts: 't', type: 'plan_ready', milestones: [{ id: 'm1', title: 'A' }, { id: 'm2', title: 'B' }, { id: 'm3', title: 'C' }] });
  s = reduce(s, { seq: 3, ts: 't', type: 'milestone_started', milestoneId: 'm1' });
  s = reduce(s, { seq: 4, ts: 't', type: 'cycle_result', milestoneId: 'm1', cycle: 2, result: 'failed', failedCycles: 1 });
  s = reduce(s, { seq: 5, ts: 't', type: 'plan_ready', revision: 1, milestones: [{ id: 'm1', title: 'A' }, { id: 'm2', title: 'B2', dependsOn: [] }, { id: 'm3', title: 'D', dependsOn: ['m1'] }, { id: 'm4', title: 'E' }] });
  assert.deepEqual(s.milestones.map((m) => [m.id, m.status, m.cycle, m.failedCycles, m.title, m.dependsOn]), [
    ['m1', 'active', 2, 1, 'A', []], ['m2', 'pending', 0, 0, 'B2', []], ['m3', 'pending', 0, 0, 'D', ['m1']], ['m4', 'pending', 0, 0, 'E', []]
  ]);
  assert.deepEqual(s.activeMilestoneIds, ['m1']);
  s = reduce(s, { seq: 6, ts: 't', type: 'plan_ready', revision: 2, milestones: [{ id: 'm1', title: 'A' }] });
  assert.deepEqual(s.milestones.map((m) => m.id), ['m1']);
  assert.equal(s.status, 'running');
});

test('continuableHistory explicitly closes interrupted calls without implying success', () => {
  const user = { role: 'user', content: 'go' };
  const asked = { role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'ls', arguments: {} }] };
  const answered = { role: 'toolResult', toolCallId: 'a', toolName: 'ls', content: 'x' };
  const resumed = continuableHistory([user, asked]);
  assert.deepEqual(resumed.slice(0, 2), [user, asked]);
  assert.equal(resumed[2].toolCallId, 'a');
  assert.equal(resumed[2].isError, true);
  assert.match(resumed[2].content, /outcome is unknown/);
  assert.deepEqual(continuableHistory([user, asked, answered]), [user, asked, answered]);
  assert.deepEqual(continuableHistory([user, asked, answered, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }]).length, 4);
});

// ---- the durable-runtime trap ---------------------------------------------------------------

async function nestedRuntime(t) {
  const dir = tempDir(t, 'nested-', SCRATCH);
  const runtime = new SQLiteRuntime({ databasePath: path.join(dir, 'db.sqlite'), markerDir: path.join(dir, 'markers'), executorId: 'test', appVersion: '1' });
  t.after(() => runtime.shutdown());
  return runtime;
}

test('a child workflow started from a step through the command queue runs to completion', async (t) => {
  const runtime = await nestedRuntime(t);
  const queue = createCommandQueue();
  runtime.registerWorkflow('child', async (wf) => { const at = await wf.now(); await wf.setEvent('ran', at); return 'child done'; });
  runtime.registerWorkflow('parent', async (wf) => wf.runStep(async () => queue.submit('start', {}), { name: 'tool', atMostOnce: true }));
  await runtime.launch();
  const draining = queue.drain(async () => {
    const child = await runtime.startWorkflow('child', { workflowId: 'child-1' });
    return { content: await child.getResult(), isError: false };
  });
  const parent = await runtime.startWorkflow('parent', { workflowId: 'parent-1' });
  assert.deepEqual(await parent.getResult(), { content: 'child done', isError: false });
  queue.close({ content: 'closed', isError: true });
  await draining;
});

test('negative control: the same child started directly inside the step is refused by the engine', async (t) => {
  const runtime = await nestedRuntime(t);
  runtime.registerWorkflow('child', async (wf) => { await wf.now(); return 'child done'; });
  runtime.registerWorkflow('parent', async (wf) => wf.runStep(async () => {
    const child = await runtime.startWorkflow('child', { workflowId: 'child-2' });
    return child.getResult();
  }, { name: 'tool' }));
  await runtime.launch();
  const parent = await runtime.startWorkflow('parent', { workflowId: 'parent-2' });
  await assert.rejects(parent.getResult(), /Workflow operations cannot run inside a step/);
});

test('closing the queue answers waiting commands so the lead never waits on a stopped host', async () => {
  const queue = createCommandQueue();
  const draining = queue.drain(() => new Promise(() => {}));
  const waiting = queue.submit('delegate', {});
  queue.close({ content: 'aborted', isError: true });
  assert.deepEqual(await waiting, { content: 'aborted', isError: true });
  assert.deepEqual(await queue.submit('team_status', {}), { content: 'aborted', isError: true });
  await draining;
});

// ---- delegate validation through a stub host --------------------------------------------------

function stubHost(t, script) {
  const dir = tempDir(t, 'stub-', SCRATCH);
  const events = [], delivered = [];
  const roleMap = { michael: { id: 'michael', name: 'Planner' }, dwight: { id: 'dwight', name: 'Developer' }, angela: { id: 'angela', name: 'QA Tester', builtin: true, kind: 'gate', passKeyword: 'TEST_PASSED', failKeyword: 'TEST_FAILED' } };
  const host = {
    config: { workspace: dir, maxFailedCycles: 3, maxStalledCycles: 2, milestoneTokenBudget: 0, execution: { maxParallel: 1, isolation: 'shared' } },
    request: 'Build it', hive: { dir: path.join(dir, 'hive') }, worktrees: null, workflow: normalizeWorkflow({ gates: [['angela']] }),
    roleMap, names: ROLE_NAMES, passes: { angela: 'TEST_PASSED' }, developerContext: '', conversation: false,
    sessions: new Map(), instances: new Map(), milestoneTokens: new Map(), signal: new AbortController().signal, aborting: null,
    emit: (type, fields) => events.push({ type, ...fields }), log() {}, setStatus() {}, register() {}, finishChat() {},
    deliver: (options) => delivered.push(options), askHuman: async () => ({ decision: 'retry' }),
    publishPlan: (plan, revision) => events.push({ type: 'plan_ready', milestones: plan.milestones, ...(revision ? { revision } : {}) }),
    parallelTo: () => new Map(), reply: (from, kind, text) => ({ from, kind, text }), subject: (id) => `The ${ROLE_NAMES[id]}`, contextBlock: () => '',
    aborted: (message) => new Error(message), isAbort: () => false,
    runAgent: async (agent, options) => {
      if (agent === 'michael') { await script(options.onOrchestrate); return { ok: true, text: 'Done.\n[REPORT_READY]', keyword: 'REPORT_READY' }; }
      return agent === 'dwight' ? { ok: true, text: 'Built.\n[TASK_COMPLETE]', keyword: 'TASK_COMPLETE', usage: { input: 1, output: 2 } } : { ok: true, text: 'Verified.\n[TEST_PASSED]', keyword: 'TEST_PASSED' };
    }
  };
  fs.mkdirSync(host.hive.dir, { recursive: true });
  return { host, events, delivered };
}

test('delegate and milestone_finish reject invalid requests without starting anything', async (t) => {
  const answers = [];
  const call = async (orchestrate, name, args) => { const r = await orchestrate(name, args); answers.push({ name, isError: r.isError, data: JSON.parse(r.content) }); return answers.at(-1); };
  const { host, events } = stubHost(t, async (o) => {
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm1', message: 'x' }] });
    await call(o, 'plan_set', { milestones: [{ id: 'm2', title: 'A', description: 'a', acceptanceCriteria: [] }] });
    await call(o, 'plan_set', { milestones: [{ title: 'A', description: 'a', acceptanceCriteria: ['works'] }, { title: 'B', description: 'b', acceptanceCriteria: [], dependsOn: ['m1'] }] });
    await call(o, 'delegate', { tasks: [{ agent: 'oscar', milestone: 'm1', message: 'x' }] });
    await call(o, 'delegate', { tasks: [{ agent: 'angela', milestone: 'm1', message: 'x' }] });
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm2', message: 'x' }] });
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm9', message: 'x' }] });
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm1', message: 'x' }, { agent: 'dwight', milestone: 'm1', message: 'y' }] });
    await call(o, 'delegate', { tasks: [] });
    await call(o, 'milestone_finish', { milestone: 'm1', status: 'passed' });
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm1', message: 'Build A' }] });
    await call(o, 'delegate', { tasks: [{ agent: 'dwight', milestone: 'm1', message: 'again' }, { agent: 'angela', milestone: 'm1', message: 'check' }] });
    await call(o, 'milestone_finish', { milestone: 'm1', status: 'skipped' });
    await call(o, 'delegate', { tasks: [{ agent: 'angela', milestone: 'm1', message: 'check' }] });
    await call(o, 'milestone_finish', { milestone: 'm1', status: 'passed' });
    await call(o, 'delegate', { tasks: [{ agent: 'angela', message: 'Run the whole suite' }] });
    await call(o, 'milestone_finish', { milestone: 'm2', status: 'failed', reason: 'Not needed after all' });
    await call(o, 'team_status', {});
  });
  const { result } = await runLead(host);
  const errors = answers.map((a) => a.isError ? a.data.error : null);
  assert.match(errors[0], /no plan yet/);
  assert.match(errors[1], /milestones\[0\]\.id must be m1/);
  assert.equal(errors[2], null);
  assert.match(errors[3], /unknown agent "oscar"/);
  assert.match(errors[4], /m1 has no Developer delivery yet/);
  assert.match(errors[5], /prerequisites of m2 have not passed \(m1\)/);
  assert.match(errors[6], /unknown milestone "m9"/);
  assert.match(errors[7], /two tasks for dwight-m1/);
  assert.match(errors[8], /give 1 to 12 tasks/);
  assert.match(errors[9], /m1 has no Developer delivery yet/);
  assert.equal(errors[10], null);
  assert.match(errors[11], /m1 has a Developer task and a gate task in one call/);
  assert.match(errors[12], /needs a reason/);
  assert.equal(errors[13], null);
  assert.equal(errors[14], null);
  assert.deepEqual(answers[14].data, { milestone: 'm1', status: 'passed', integrated: false, open: ['m2'] });
  assert.equal(errors[15], null);
  assert.deepEqual(answers[15].data.results.map((r) => [r.agent, r.milestone, r.ok, r.keyword]), [['angela', null, true, 'TEST_PASSED']]);
  assert.equal(errors[16], null);
  const status = answers[17].data;
  assert.deepEqual(status.milestones.map((m) => [m.id, m.status, m.delivery, m.gatesPassedOnLatest]), [['m1', 'passed', 1, ['angela']], ['m2', 'failed', 0, []]]);
  const built = answers[10].data.results[0];
  assert.deepEqual([built.agent, built.milestone, built.cycle, built.ok, built.keyword, built.report, built.usage], ['dwight', 'm1', 1, true, 'TASK_COMPLETE', 'Built.\n[TASK_COMPLETE]', { input: 1, output: 2 }]);
  assert.equal(typeof built.changed, 'boolean');
  assert.deepEqual(result, { status: 'partial', summary: '1 passed, 1 failed' });
  assert.equal(events.filter((e) => e.type === 'milestone_started').length, 1, 'rejected calls started nothing');
  assert.deepEqual(events.filter((e) => e.type === 'milestone_finished').map((e) => [e.milestoneId, e.status, e.reason]), [['m1', 'passed', undefined], ['m2', 'failed', 'Not needed after all']]);
});

for (const [agent, outcome] of [
  ['dwight', { ok: false, text: '', failure: { message: 'lost connection' } }],
  ['dwight', { ok: true, text: 'blocked', keyword: 'BLOCKED' }],
  ['dwight', { ok: true, text: 'forgot the keyword', keyword: null }],
  ['angela', { ok: true, text: 'failed', keyword: 'TEST_FAILED' }],
  ['angela', { ok: false, text: '', failure: { message: 'unable to verify' } }],
]) test('a previous pass is stale after a new ' + agent + ' attempt with ' + (outcome.keyword || outcome.text || 'failure'), async t => {
  const { host, events } = stubHost(t, async submit => {
    const task = role => submit('delegate', { tasks: [{ agent: role, milestone: 'm1', message: 'work' }] });
    await submit('plan_set', { milestones: [{ title: 'A', description: 'a', acceptanceCriteria: ['works'] }] });
    await task('dwight');
    await task('angela');
    await task(agent);
    const close = await submit('milestone_finish', { milestone: 'm1', status: 'passed' });
    assert.ok(close.isError, 'old delivery accepted ' + close.content);
    const status = JSON.parse((await submit('team_status', {})).content);
    assert.deepEqual(status.milestones[0].gatesPassedOnLatest, []);
    if (agent === 'dwight') {
      assert.ok((await task('angela')).isError, 'an incomplete Developer attempt is not reviewable');
      await task('dwight');
    }
    await task('angela');
    assert.ok(!(await submit('milestone_finish', { milestone: 'm1', status: 'passed' })).isError);
  });
  const run = host.runAgent;
  let attempts = 0;
  host.runAgent = async (id, opts) => id === agent && ++attempts === 2 ? outcome : run(id, opts);
  assert.equal((await runLead(host)).result.status, 'success');
  assert.equal(events.filter(e => e.type === 'milestone_finished').length, 1);
});

test('simultaneous commands cannot run two copies of a Developer in the same milestone', async t => {
  const { host } = stubHost(t, async submit => {
    await submit('plan_set', { milestones: [{ title: 'A', description: 'a', acceptanceCriteria: [] }] });
    const develop = () => submit('delegate', { tasks: [{ agent: 'dwight', milestone: 'm1', message: 'work' }] });
    await develop(); // Start the milestone before racing its next two requests.
    await Promise.all([develop(), develop()]);
    await submit('milestone_finish', { milestone: 'm1', status: 'skipped', reason: 'example' });
  });
  const run = host.runAgent;
  let active = 0, peak = 0;
  host.runAgent = async (id, opts) => {
    if (id !== 'dwight') return run(id, opts);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return run(id, opts);
  };
  await runLead(host);
  assert.equal(peak, 1);
});
