import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { SUMMARIZATION_PROMPT } from '../../../src/core/agent/compaction.js';
import { createScriptedProvider } from '../../../src/core/llm/index.js';
import { fileKey } from '../../../src/core/tools/file-observations.js';
import { fixture } from './helpers.js';

const done = { text: 'Ready [TASK_COMPLETE]' };
const summary = { text: 'Reviewed the earlier observations.' };
const overflow = { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413 } };
const call = (id, args) => ({ id, name: 'read', arguments: { path: 'example', ...args } });
const put = { id: 'apply', name: 'write', arguments: { path: 'example', content: 'new bytes' } };
const output = { toolCalls: [put] };
const original = 'first line\nmore words\nlast line';

async function run(t, calls, { extra = {}, earlier = [], replies = [output, done], text = original, steering, save, legacy, hard } = {}) {
  const prior = { toolCalls: [call('old', { path: 'archive' }), ...earlier], usage: { input: 20, output: 1 } };
  const last = { toolCalls: calls, usage: { input: hard ? 100 : 15000, output: 22 } };
  const llm = createScriptedProvider([prior, last, ...(hard ? [overflow] : []), summary, ...replies]);
  const s = await fixture(t, { llm, compactTokenLimit: 12000, agentConfig: { tools: ['read', 'write', 'edit'] } });
  if (legacy) {
    const register = s.runtime.registerWorkflow.bind(s.runtime);
    s.runtime.registerWorkflow = (name, body) => register(name, (wf, input) => {
      const old = { ...input };
      delete old.compactionPolicyVersion;
      return body(wf, old);
    });
  }
  const file = path.join(s.dir, 'example');
  for (const [name, content] of Object.entries(extra)) await fs.writeFile(path.join(s.dir, name), content);
  await fs.writeFile(file, text);
  await fs.writeFile(path.join(s.dir, 'archive'), 'prior '.repeat(3200));
  const runner = s.start({ async onToolEnd(_, step) {
    if (step === 'tool:1:0' && steering) assert.ok((await runner.sendMessage(steering)).ok);
    if (step === 'tool:1:0' && save) await fs.writeFile(file, 'editor');
  } });
  const result = await runner.done;
  assert.ok(result.ok, result.failure?.message);
  assert.equal(result.keyword, 'TASK_COMPLETE');
  const fileReads = new Map();
  const messages = await readAgentHistory(s.runtime, runner.workflowId, { forContinuation: true, fileReads });
  const exchange = llm.calls[hard ? 4 : 3].context.messages;
  const receipt = messages.find(m => m.toolCallId === 'apply');
  return { s, runner, llm, file, fileReads, messages, exchange, receipt, actual: await fs.readFile(file, 'utf8') };
}

test('the first request after a summary has the latest exact read and can edit it without a second read', async t => {
  const text = 'frame\n' + 'aλ'.repeat(1000);
  const x = await run(t, [call('fresh')], { text });
  assert.equal(x.exchange.at(-1).content, text);
  assert.equal(x.exchange.at(-1).toolCallId, 'fresh');
  assert.equal(x.exchange.at(-2).content[0].id, 'fresh');
  assert.equal(x.exchange.at(-2).usage, undefined);
  assert.doesNotMatch(JSON.stringify(x.exchange), /prior prior/);
  assert.equal(x.actual, 'new bytes');
  assert.equal(x.receipt.isError, false);
  assert.equal(x.llm.calls.length, 5);
});

test('one retained page cannot silently use pages from older receipts', async t => {
  const x = await run(t, [call('fresh', { offset: 2 })], { earlier: [call('first', { limit: 1 })] });
  assert.equal(x.exchange.at(-1).toolCallId, 'fresh');
  assert.match(x.receipt.content, /offset=1/);
  assert.deepEqual(x.fileReads.get(fileKey(x.file))?.pages, [[2, 3]]);
  assert.equal(x.actual, original);
});

test('partial byte spans survive continuation only while the matching page is visible', async t => {
  const x = await run(t, [call('fresh', { byteOffset: 0, byteLimit: 4 })], { replies: [done] });
  const continuation = createScriptedProvider([output, done]);
  const next = x.s.start({ messages: x.messages, fileReads: x.fileReads, llm: continuation });
  assert.ok((await next.done).ok);
  assert.ok(x.messages.some(m => m.toolCallId === 'fresh'));
  assert.match(continuation.calls[1].context.messages.at(-1).content, /byteOffset=4/);
  assert.equal(await fs.readFile(x.file, 'utf8'), original);
});

test('one retained batch preserves order through a follow-up and reconstructs just its read coverage', async t => {
  const steering = 'Keep the alternate spelling.';
  const x = await run(t, [call('first', { limit: 1 }), call('end', { offset: 2 })], { steering, replies: [done] });
  assert.deepEqual(x.exchange.slice(-3).map(m => m.toolCallId ?? m.content), ['first', 'end', steering]);
  assert.equal(x.exchange.filter(m => m.content === steering).length, 1);
  const continuation = createScriptedProvider([output, done]);
  assert.ok((await x.s.start({ messages: x.messages, fileReads: x.fileReads, llm: continuation }).done).ok);
  assert.equal(await fs.readFile(x.file, 'utf8'), 'new bytes');
});

test('a later editor save still blocks a replacement after a retained read', async t => {
  const x = await run(t, [call('fresh')], { save: true });
  assert.equal(x.exchange.at(-1).content, original);
  assert.equal(x.actual, 'editor');
  assert.match(x.receipt.content, /changed/i);
});

test('an edit in the same retained batch invalidates the earlier read', async t => {
  const edit = { id: 'fix', name: 'edit', arguments: { path: 'example', oldText: 'first', newText: 'changed' } };
  const x = await run(t, [call('fresh'), edit]);
  assert.deepEqual(x.exchange.slice(-2).map(m => m.toolCallId), ['fresh', 'fix']);
  assert.equal(x.exchange.at(-1).isError, false);
  assert.ok(x.receipt.isError);
  assert.equal(x.actual, original.replace('first', 'changed'));
});

for (const mode of ['legacy', 'hard', 'large']) test('no partial tail or implicit coverage with ' + mode, async t => {
  const x = await run(t, [call('small', { limit: 1 }), call('fresh', { offset: 2 })], { legacy: mode === 'legacy',
    hard: mode === 'hard', text: mode === 'large' ? 'first\n' + 'a'.repeat(40000) : original });
  assert.ok(!x.exchange.some(m => m.role !== 'user'));
  assert.match(x.receipt.content, /context/i);
});

test('overflow drops the extra exchange once, clears its coverage and only pays for one summary', async t => {
  const x = await run(t, [call('fresh')], { replies: [overflow, output, done] });
  assert.equal(x.exchange.at(-1).content, original);
  assert.equal(x.llm.calls[4].context.messages.at(-1).role, 'user');
  assert.equal(x.llm.calls.filter(c => c.context.messages.at(-1).content === SUMMARIZATION_PROMPT).length, 1);
  assert.match(x.receipt.content, /context/);
  assert.equal(x.actual, original);
});

test('a summary gives an unseen middle failure in the newest complete batch priority over old large logs', async t => {
  const llm = createScriptedProvider([summary, done]);
  const s = await fixture(t, { llm });
  const fresh = 'a'.repeat(3200) + 'CURRENT FAILURE' + 'b'.repeat(3200);
  const messages = [{ role: 'user', content: 'Investigate the failing checks.' }];
  for (let i = 0; i < 6; i++) {
    const id = 'log-' + i;
    messages.push({ role: 'assistant', content: [{ type: 'toolCall', ...call(id) }], usage: { input: 7500 } },
      { role: 'toolResult', toolCallId: id, toolName: 'read', content: i === 5 ? fresh : 'old '.repeat(4000) });
  }
  assert.ok((await s.start({ messages, model: { ...s.options.model, contextWindow: 8192 } }).done).ok);
  const request = llm.calls[0].context;
  assert.equal(request.messages.at(-1).content, SUMMARIZATION_PROMPT);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < 8192 * 3);
  assert.ok(request.messages.at(-2).content === fresh, 'the latest failure was clipped');
  assert.match(request.messages[2].content, /omitted/);
});

test('long steering cannot evict the current assignment and preserves its latest correction', async t => {
  const llm = createScriptedProvider([{ toolCalls: [call('request')] }, summary, done]);
  const message = 'Update only the parser in src/reader.';
  const s = await fixture(t, { llm, message, compactTokenLimit: 4000 });
  const correction = 'Actually use a fresh branch. ' + 'x'.repeat(15000) + ' Do not change the renderer.';
  const r = s.start({ model: { ...s.options.model, contextWindow: 8192 },
    async onToolEnd() { assert.ok((await r.sendMessage(correction)).ok); } });
  assert.equal((await r.done).keyword, 'TASK_COMPLETE');
  const users = llm.calls.at(-1).context.messages.filter(m => m.role === 'user');
  assert.equal(users.length, 3);
  assert.ok(users[0].content.includes(message));
  assert.match(users[1].content, /^Actually use a fresh branch.*truncated.*Do not change the renderer\.$/);
});

test('a later page can complete a partial observation retained by a summary', async t => {
  const x = await run(t, [call('first', { limit: 1 })], {
    replies: [{ toolCalls: [call('rest', { offset: 2 })] }, output, done],
  });
  const receipts = x.llm.calls[4].context.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(receipts.map(m => m.toolCallId), ['first', 'rest']);
  assert.equal(x.receipt.isError, false);
  assert.equal(x.actual, 'new bytes');
});

for (const wasPartial of [false, true]) test('unseen large results outrank a previously summarized exchange, partial=' + wasPartial, async t => {
  const first = 'a'.repeat(6000), second = 'b'.repeat(28000);
  const x = await run(t, [call('first', { limit: 1 })], {
    text: first + (wasPartial ? '\nnext' : ''), extra: { later: second, middle: 'move on' },
    replies: [{ toolCalls: [call('middle', { path: 'middle' })] },
      { toolCalls: [call('later', { path: 'later' })] }, { toolCalls: [put,
        { ...put, id: 'keep', arguments: { path: 'middle', content: 'passed' } }] }, done],
  });
  const seen = x.llm.calls[5].context.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(seen.map(m => m.toolCallId), ['middle', 'later']);
  assert.equal(seen.at(-1).content, second);
  assert.equal(x.llm.calls.filter(c => c.context.messages.at(-1).content === SUMMARIZATION_PROMPT).length, 1);
  assert.ok(x.receipt.isError);
  assert.ok(x.actual.startsWith(first));
  assert.equal(await fs.readFile(path.join(x.s.dir, 'middle'), 'utf8'), 'passed');
});

test('coverage for the previously summarized page expires when only the new one fits', async t => {
  const front = 'x'.repeat(6400);
  const x = await run(t, [call('first', { limit: 1 })], {
    text: front + '\nsecond', extra: { payload: 'b'.repeat(28000) },
    replies: [{ toolCalls: [call('second', { offset: 2 }), call('payload', { path: 'payload' })] }, output, done],
  });
  assert.match(x.receipt.content, /offset=1/);
  const receipts = x.llm.calls[4].context.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(receipts.map(m => m.toolCallId), ['second', 'payload']);
  assert.deepEqual(x.fileReads.get(fileKey(x.file)).pages, [[2, 2]]);
});

test('another file can be inspected before writing the retained one when both fit', async t => {
  const x = await run(t, [call('first')], { extra: { peer: 'related' },
    replies: [{ toolCalls: [call('peer', { path: 'peer' })] }, output, done] });
  const receipts = x.llm.calls[4].context.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(receipts.map(m => m.toolCallId), ['first', 'peer']);
  assert.equal(x.receipt.isError, false);
  assert.equal(x.actual, 'new bytes');
});

for (const edit of [false, true]) test('all observations after the retired exchange survive continuation, edit=' + edit, async t => {
  const middle = 'hello\nworld';
  const later = { toolCalls: [call('later', { path: 'payload' })] };
  const change = { toolCalls: [{ id: 'fix', name: 'edit', arguments: { path: 'middle', oldText: 'world', newText: 'reader' } }] };
  const x = await run(t, [call('source')], { text: 'y'.repeat(6500), extra: { middle, payload: 'z'.repeat(28000) },
    replies: [{ toolCalls: [call('top', { path: 'middle', limit: 1 })] },
      { toolCalls: [call('bottom', { path: 'middle', offset: 2 })] }, ...(edit ? [change] : []), later, done] });
  assert.equal(x.llm.calls.filter(c => c.context.messages.at(-1).content === SUMMARIZATION_PROMPT).length, 1);
  assert.deepEqual(x.messages.filter(m => m.role === 'toolResult').map(m => m.toolCallId),
    ['top', 'bottom', ...(edit ? ['fix'] : []), 'later']);
  assert.equal(x.fileReads.get(fileKey(x.file)).forgotten, true);
  const next = createScriptedProvider([{ toolCalls: [put, { ...put, id: 'keep', arguments: { path: 'middle', content: 'ok' } }] }, done]);
  assert.ok((await x.s.start({ messages: x.messages, fileReads: x.fileReads, llm: next, compactTokenLimit: 70000 }).done).ok);
  assert.equal(await fs.readFile(x.file, 'utf8'), 'y'.repeat(6500));
  assert.equal(await fs.readFile(path.join(x.s.dir, 'middle'), 'utf8'), 'ok');
});

for (const name of ['write', 'edit']) test('retiring a read keeps the effect of a subsequent ' + name + ' to that file', async t => {
  const prefix = 'x'.repeat(6500);
  const change = { id: 'change', name, arguments: { path: 'example',
    ...(name === 'write' ? { content: 'first' } : { oldText: 'hello', newText: 'world' }) } };
  const x = await run(t, [call('source')], { text: prefix + 'hello', extra: { payload: 'z'.repeat(28000) },
    replies: [{ toolCalls: [change] }, { toolCalls: [call('payload', { path: 'payload' })] }, output, done] });
  const retained = x.llm.calls[5].context.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(retained.map(m => m.toolCallId), ['change', 'payload']);
  assert.equal(retained[0].isError, false);
  if (name === 'write') {
    assert.equal(x.receipt.isError, false);
    assert.equal(x.actual, 'new bytes');
  } else {
    assert.equal(x.receipt.isError, true);
    assert.doesNotMatch(x.receipt.content, /changed since/i);
    assert.match(x.receipt.content, /unread content/i);
    assert.equal(x.actual, prefix + 'world');
    assert.equal(x.fileReads.get(fileKey(x.file)).digest, createHash('sha256').update(x.actual).digest('hex'));
  }
});

test('a summary can retain a complete large exchange within the prompt limit', async t => {
  const text = 'λ'.repeat(12500);
  const x = await run(t, [call('large')], { text });
  assert.equal(x.exchange.at(-1).content.length, text.length);
  assert.equal(x.receipt.isError, false);
});
