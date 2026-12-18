import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { removeOldest, SUMMARY_PREFIX, SUMMARIZATION_PROMPT } from '../../../src/core/agent/compaction.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const summary = { text: 'Read the large file and found an answer.' };
const overflow = { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 } };
const call = { id: 'one', name: 'read', arguments: { path: 'example' } };
const probe = { toolCalls: [call], usage: { input: 1000, output: 100 } };
const user = content => ({ role: 'user', content });
const assistant = { role: 'assistant', content: [{ type: 'toolCall', ...call }] };
const result = content => ({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content });

test('same id in successive turns cannot steal a later result during trimming', () => {
  const later = [assistant, result('two'), user('next')];
  assert.deepEqual(removeOldest([assistant, result('one'), ...later]), later);
  assert.deepEqual(removeOldest([result('orphan'), ...later]), later);
});

for (const reported of [true, false]) test('fresh results trigger compaction before overflow with usage ' + reported, async t => {
  const llm = createScriptedProvider([{ ...probe, usage: reported ? probe.usage : undefined }, summary, done]);
  const s = await fixture(t, { llm, compactTokenLimit: 2000 });
  await fs.writeFile(path.join(s.dir, 'example'), 'ä界'.repeat(2600));
  const result = await s.start().done;
  assert.ok(result.ok, result.failure?.message);
  assert.equal(result.keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls.length, 3);
  assert.equal(llm.calls[1].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.match(llm.calls[2].context.messages.at(-1).content, /found an answer/);
});

test('a provider overflow gets one recovery without duplicating a tool, its usage or its callbacks', async t => {
  const requests = [], tools = [], llm = createScriptedProvider([probe, overflow, { ...summary, usage: { input: 55 } }, done]);
  const s = await fixture(t, { llm, beforeRequest: () => { requests.push(1); }, onTool: data => tools.push(data.tool) });
  const result = await s.start().done;
  assert.ok(result.ok, result.failure?.message);
  assert.equal(result.usage.input, 1055);
  assert.equal(result.keyword, 'TASK_COMPLETE');
  assert.deepEqual(tools, ['read']);
  assert.equal(requests.length, 4);
  assert.equal(llm.calls[2].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.equal(new Set(llm.calls.map(c => c.cacheKey)).size, 1);
});

test('a second provider overflow stops, as does a single oversized user prompt', async t => {
  const llm = createScriptedProvider([probe, overflow, summary, overflow, summary, done]);
  const s = await fixture(t, { llm });
  const rejected = await s.start().done;
  assert.ok(!rejected.ok);
  assert.equal(llm.calls.length, 4);
  assert.match(rejected.failure.message, /context/i);
  const single = createScriptedProvider([overflow, done]);
  assert.ok(!(await s.start({ llm: single }).done).ok);
  assert.equal(single.calls.length, 1);
});

test('the last turn is free of speculative summaries until continuation', async t => {
  const llm = createScriptedProvider([{ ...done, usage: { input: 5000 } }]);
  const s = await fixture(t, { llm, compactTokenLimit: 3000 });
  const r = s.start();
  assert.ok((await r.done).ok);
  assert.equal(llm.calls.length, 1);
  const history = await readAgentHistory(s.runtime, r.workflowId);
  const next = createScriptedProvider([summary, done]);
  assert.ok((await s.start({ llm: next, messages: [...history, user('check once more')] }).done).ok);
  assert.equal(next.calls[0].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.ok(next.calls[1].context.messages.some(m => m.content === 'check once more'));
});

test('unsuccessful summaries cannot overwrite real evidence or run tools', async t => {
  for (const bad of [{ text: ' ', stopReason: 'stop' }, { ...summary, stopReason: 'length' }, { toolCalls: [call] }]) {
    const llm = createScriptedProvider([probe, bad, done]);
    const tools = [], warnings = [];
    const s = await fixture(t, { llm, compactTokenLimit: 1000, onTool: d => tools.push(d.tool), onLog: d => warnings.push(d.level) });
    assert.ok((await s.start().done).ok);
    assert.deepEqual(warnings, ['warn']);
    assert.deepEqual(tools, ['read']);
    assert.ok(llm.calls[2].context.messages.some(m => m.role === 'toolResult'));
  }
});

test('summarizer overflow has bounded work regardless of message count', async t => {
  const prior = Array.from({ length: 60 }, (_, i) => [user('request ' + i), assistant, result('value')]).flat();
  const llm = createScriptedProvider([probe, ...Array(20).fill(overflow)]);
  const s = await fixture(t, { llm, messages: [...prior, user('continue')], compactTokenLimit: 1000 });
  const r = s.start();
  assert.equal((await r.done).ok, false);
  assert.ok(llm.calls.length <= 6, 'bounded main request, summary attempts and retry, saw ' + llm.calls.length);
  assert.ok((await readAgentHistory(s.runtime, r.workflowId)).length >= prior.length);
});

test('overlarge tool batches keep paired, explicitly clipped evidence and the previous handoff', async t => {
  const calls = Array.from({ length: 10 }, (_, i) => ({ ...call, id: 'large-' + i }));
  const bytes = 'start ' + '😀世界'.repeat(4500) + ' end';
  const scripted = createScriptedProvider([{ toolCalls: calls }, overflow, summary, done]);
  const s = await fixture(t, { llm: scripted, messages: [user('keep the brief'), user(SUMMARY_PREFIX + '\npreserve-id-421'), user('next task')] });
  await fs.writeFile(path.join(s.dir, 'example'), bytes);
  const r = s.start({ model: { ...s.options.model, contextWindow: 8192 } });
  assert.equal((await r.done).keyword, 'TASK_COMPLETE');
  assert.equal(scripted.calls.length, 4);
  for (const { context } of scripted.calls.slice(1, 3)) {
    assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 8192 * 3);
    const messages = context.messages;
    assert.equal(messages.at(-1).content, SUMMARIZATION_PROMPT);
    assert.ok(messages.some(m => m.content.includes?.('preserve-id-421')));
    const outputs = messages.filter(m => m.role === 'toolResult');
    assert.deepEqual(outputs.map(m => m.toolCallId), calls.map(c => c.id));
    for (const output of outputs) {
      assert.match(output.content, /^start .*omitted.* end$/s);
      assert.doesNotMatch(output.content, /\ufffd/);
    }
  }
  let fullCount = 0;
  for await (const { value } of s.runtime.readStream(r.workflowId, 'history')) {
    if (value.message?.role === 'toolResult' && value.message.content === bytes) fullCount++;
  }
  assert.equal(fullCount, calls.length, 'only the summarizer projection can lose bytes');
});

test('failed compaction does not keep spending a request per small turn', async t => {
  const llm = createScriptedProvider([probe, { error: { status: 401 } }, ...Array(6).fill(probe), done]);
  const s = await fixture(t, { llm, compactTokenLimit: 1000 });
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  const summaries = llm.calls.filter(c => c.context.messages.at(-1).content === SUMMARIZATION_PROMPT);
  assert.equal(summaries.length, 1);
});

test('a provider rejection overrides the compaction cooldown', async t => {
  const llm = createScriptedProvider([probe, { error: { status: 401 } }, probe, overflow, summary, done]);
  const s = await fixture(t, { llm, compactTokenLimit: 1000 });
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls[3].context.messages.at(-1).role, 'toolResult');
  assert.equal(llm.calls[4].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
});

for (const measured of [true, false]) test('a cut-off turn handles context pressure on the shorter retry (measured ' + measured + ')', async t => {
  const cutoff = { toolCalls: [{ id: 'ignored', name: 'write', arguments: { path: 'never', content: 'partial' } }],
    stopReason: 'length', usage: { input: measured ? 7500 : 1600, output: 100 } };
  const llm = createScriptedProvider([probe, cutoff, ...(measured ? [] : [overflow]), summary, done]);
  const launched = [];
  const s = await fixture(t, { llm, onTool: data => launched.push(data.tool) });
  const runner = s.start({ model: { ...s.options.model, contextWindow: 8192 } });
  const outcome = await runner.done;
  assert.equal(outcome.ok, true, outcome.failure?.message);
  assert.equal(outcome.keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls.length, measured ? 4 : 5);
  assert.deepEqual(launched, ['read']);
  assert.equal(llm.calls.at(-2).context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.match(llm.calls.at(-1).context.messages.at(-1).content, /shorter/);
  assert.match(llm.calls.at(-1).context.messages.at(-2).content, /found an answer/);
  const history = await readAgentHistory(s.runtime, runner.workflowId);
  assert.doesNotMatch(JSON.stringify(history), /ignored|shorter/);
  await assert.rejects(fs.stat(path.join(s.dir, 'never')), { code: 'ENOENT' });
});

test('one compaction per turn including output-limit recovery', async t => {
  const llm = createScriptedProvider([probe, overflow, summary, { stopReason: 'length' }, overflow, summary, done]);
  const s = await fixture(t, { llm });
  const outcome = await s.start().done;
  assert.equal(outcome.ok, false);
  assert.equal(llm.calls.length, 5);
  assert.equal(llm.calls.filter(c => c.context.messages.at(-1).content === SUMMARIZATION_PROMPT).length, 1);
});

const unsafe = { ...probe, toolCalls: [{ id: 'forbidden', name: 'write', arguments: { path: 'never', content: 'forbidden' } }] };
const shorter = { ...unsafe, stopReason: 'length', usage: { input: 8000, output: 100 } };

for (const [label, invalid] of [['call', unsafe], ['blank', { text: ' ' }], ['cut off', shorter]]) {
  for (const cut of [false, true]) test('hard rejection after an unusable ' + label + ' summary, shorter=' + cut, async t => {
    const llm = createScriptedProvider([probe, ...(cut ? [shorter] : []), invalid, overflow, { ...summary, usage: { input: 75 } }, done]);
    const tools = [], charged = [];
    const s = await fixture(t, { llm, compactTokenLimit: cut ? 5000 : 1000, onTool: data => tools.push(data.tool),
      onUsage: ({ usage }) => charged.push(usage.input) });
    const runner = s.start(), outcome = await runner.done;
    assert.ok(outcome.ok, outcome.failure?.message);
    assert.deepEqual(tools, ['read']);
    assert.equal(outcome.usage.input, 1075 + (cut ? 8000 : 0) + (invalid.usage?.input ?? 0));
    assert.equal(charged.reduce((n, value) => n + value, 0), outcome.usage.input);
    assert.equal(llm.calls.length, cut ? 6 : 5);
    const [first, main, retry, last] = llm.calls.slice(-4).map(c => c.context.messages);
    assert.equal(first.at(-1).content, SUMMARIZATION_PROMPT);
    assert.ok(main.some(m => m.role === 'toolResult'));
    assert.deepEqual(retry.slice(0, -1), first.slice(0, -1));
    assert.match(retry.at(-1).content, /plain text only, no tools/i);
    assert.ok(last.some(m => String(m.content).includes('found an answer')));
    if (cut) assert.match(last.at(-1).content, /shorter/);
    const steps = [];
    for await (const { value } of s.runtime.readStream(runner.workflowId, 'output')) if (value.type === 'attempt_start') steps.push(value.step);
    assert.equal(new Set(steps).size, llm.calls.length);
    assert.doesNotMatch(JSON.stringify(await readAgentHistory(s.runtime, runner.workflowId)), /forbidden|shorter/);
    await assert.rejects(fs.stat(path.join(s.dir, 'never')), { code: 'ENOENT' });
  });
}

for (const [mode, first, textAttempt] of [
  ['another tool', unsafe, unsafe], ['rejection', unsafe, overflow], ['provider failure', { error: { status: 401 } }],
  ['legacy', unsafe],
]) test('bounded summary fallback after ' + mode, async t => {
  const llm = createScriptedProvider([probe, first, overflow, textAttempt ?? summary, done]);
  const s = await fixture(t, { llm, compactTokenLimit: 1000 });
  if (mode === 'legacy') {
    const register = s.runtime.registerWorkflow.bind(s.runtime);
    s.runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
      const legacy = { ...input };
      delete legacy.compactionPolicyVersion;
      return body(wf, legacy);
    });
  }
  const runner = s.start(), outcome = await runner.done;
  assert.equal(outcome.ok, false);
  assert.match(outcome.failure.message, /context/i);
  assert.equal(llm.calls.length, textAttempt ? 4 : 3);
  assert.deepEqual((await readAgentHistory(s.runtime, runner.workflowId)).map(m => m.role), ['user', 'assistant', 'toolResult']);
  await assert.rejects(fs.stat(path.join(s.dir, 'never')), { code: 'ENOENT' });
});

for (const measured of [true, false]) test('fixed prompt pressure alone does not trigger a summary each turn, usage=' + measured, async t => {
  const summaries = [];
  let turn = 0;
  const llm = { stream(model, context, options) {
    const checkpoint = context.messages.at(-1).content === SUMMARIZATION_PROMPT;
    if (checkpoint) summaries.push(turn);
    const response = checkpoint ? summary : ++turn > 10 ? done
      : { ...probe, usage: measured ? { input: turn < 6 ? 5000 : 6500, output: 20 } : undefined };
    return createScriptedProvider([response]).stream(model, context, options);
  } };
  const s = await fixture(t, { llm, systemPrompt: 'instructions '.repeat(1200), compactTokenLimit: 4000 });
  await fs.writeFile(path.join(s.dir, 'example'), 'x'.repeat(170));
  const result = await s.start().done;
  assert.equal(result.keyword, 'TASK_COMPLETE');
  assert.equal(turn, 11);
  assert.equal(summaries[0], 1);
  if (measured) assert.deepEqual(summaries, [1, 6]);
  else assert.ok(summaries.length <= 3 && summaries.length > 1, JSON.stringify(summaries));
});

test('a large new tool result can trigger compaction immediately after a successful summary', async t => {
  const llm = createScriptedProvider([probe, summary, probe, summary, done]);
  const s = await fixture(t, { llm, compactTokenLimit: 1000 });
  await fs.writeFile(path.join(s.dir, 'example'), 'x'.repeat(8000));
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls[3].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
});

for (const [label, invalid] of [['blank', { text: '' }], ['incomplete', { text: 'fragment', stopReason: 'length' }]]) {
  for (const recover of [false, true]) test(label + ' summary gets one text retry after real overflow, recover=' + recover, async t => {
    const llm = createScriptedProvider([probe, overflow, invalid, recover ? summary : invalid, done]);
    const s = await fixture(t, { llm });
    const result = await s.start().done;
    assert.equal(result.ok, recover);
    assert.equal(llm.calls.length, recover ? 5 : 4);
    assert.match(llm.calls[3].context.messages.at(-1).content, /plain text only, no tools/i);
  });
}

test('a full window includes generated output when deciding whether to shrink the shorter request', async t => {
  const full = { ...shorter, usage: { input: 7000, output: 1192 } };
  const llm = createScriptedProvider([probe, full, summary, done]);
  const s = await fixture(t, { llm });
  const result = await s.start({ model: { ...s.options.model, contextWindow: 8192 } }).done;
  assert.equal(result.keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls[2].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.match(llm.calls[3].context.messages.at(-1).content, /shorter/);
});

for (const over of [true, false]) test('the closing report keeps the original evidence unless the context rejects it, overflow=' + over, async t => {
  const llm = createScriptedProvider([probe, ...(over ? [overflow, summary] : []), done]);
  const s = await fixture(t, { llm, maxTurns: 2, compactTokenLimit: 1000 });
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls.length, over ? 4 : 2);
  assert.ok(llm.calls[1].context.messages.some(m => m.role === 'toolResult'));
  assert.match(llm.calls[1].context.messages.at(-1).content, /final turn/);
  assert.match(llm.calls.at(-1).context.messages.at(-1).content, /final turn/);
});

test('failed compaction backoff uses the measured size that triggered it', async t => {
  const measured = { input: 7500, output: 100 };
  const llm = createScriptedProvider([probe, { ...shorter, usage: measured }, { error: { status: 401 } },
    { ...probe, usage: measured }, done]);
  const s = await fixture(t, { llm, compactTokenLimit: 5000 });
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls.length, 5);
  assert.equal(llm.calls[4].context.messages.at(-1).role, 'toolResult');
});

test('an interrupted handoff can shrink on continuation even before another assistant reply', async t => {
  const messages = [user('original task'), user(SUMMARY_PREFIX + '\nprogress'), user('please continue')];
  const llm = createScriptedProvider([overflow, summary, done]);
  const s = await fixture(t, { llm, messages });
  assert.equal((await s.start().done).keyword, 'TASK_COMPLETE');
  assert.equal(llm.calls.length, 3);
  assert.equal(llm.calls[1].context.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.ok(llm.calls[2].context.messages.some(m => m.content === 'please continue'));
});
