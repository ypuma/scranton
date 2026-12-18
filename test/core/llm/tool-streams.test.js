import '../isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLLM } from '../../../src/core/llm/index.js';
import { readAgentHistory } from '../../../src/core/agent/index.js';
import { fixture } from '../agent/helpers.js';
import { authFor, context, model, sse } from './helpers.js';

const complete = '{"path":"first","content":"one"}';
const partial = '{"path":"second","content":"never-commit';
const ready = 'Ready [TASK_COMPLETE]';
const provider = api => model(api, 'https://fixture.invalid');
const completions = (calls, finish_reason) => ({ choices: [{ delta: { tool_calls: calls }, finish_reason }] });
const chunk = (id, name, args, index) => ({ id, index, function: { name, arguments: args } });
const open = (id, i) => ({ type: 'response.output_item.added', output_index: i, item: { type: 'function_call', call_id: id, name: 'write', arguments: '' } });
const args = (delta, i) => ({ type: 'response.function_call_arguments.delta', output_index: i, delta });
const close = (value, i) => ({ type: 'response.output_item.done', output_index: i, item: { type: 'function_call', arguments: value } });
const end = { type: 'response.completed', response: { status: 'completed', usage: { output_tokens: 11 } } };
const sources = {
  'anthropic-messages': {
    call: (raw, i) => [
      { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: 'tool' + i, name: 'write', input: {} } },
      { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: raw } },
      { type: 'content_block_stop', index: i }
    ],
    done: limited => [{ type: 'message_delta', delta: { stop_reason: limited ? 'max_tokens' : 'tool_use' }, usage: { output_tokens: 11 } }, { type: 'message_stop' }],
    retry: [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: ready } }, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' }]
  },
  'openai-responses': {
    call: (raw, i) => [open('tool' + i, i), args(raw, i), close(raw, i)],
    done: limited => [limited ? { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { output_tokens: 11 } } } : end],
    retry: [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: ready },
      { type: 'response.completed', response: { status: 'completed', usage: { output_tokens: 2 } } }]
  },
  'openai-completions': {
    call: (raw, i) => [completions([chunk('tool' + i, 'write', raw, i)])],
    done: limited => [completions([], limited ? 'length' : 'tool_calls'), { usage: { completion_tokens: 11 }, choices: [] }, '[DONE]'],
    retry: [{ choices: [{ delta: { content: ready }, finish_reason: 'stop' }], usage: { completion_tokens: 2 } }, '[DONE]']
  },
  'google-generative': {
    call: (raw, i) => [{ candidates: [{ content: { parts: [{ functionCall: { id: 'tool' + i, name: 'write', args: raw === complete ? JSON.parse(raw) : raw } }] } }] }],
    done: limited => [{ candidates: [{ finishReason: limited ? 'MAX_TOKENS' : 'STOP' }], usageMetadata: { candidatesTokenCount: 11 } }],
    retry: [{ candidates: [{ content: { parts: [{ text: ready }] }, finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 2 } }]
  }
};
const offline = (api, events) => createLLM({ resolveAuth: () => authFor(api), fetcher: async () => new Response(sse(events)) });
const replay = (api, events) => offline(api, events).complete(provider(api), context);

for (const [api, adapter] of Object.entries(sources)) {
  const { call, done, retry } = adapter;
  const cut = [...call(complete, 0), ...call(partial, 1)];
  const limited = [...cut, ...done(true)];
  test(api + ' drops a truncated batch, keeps usage and emits no invalid tool end', async () => {
    for (const raw of [complete, partial]) {
      const events = [...call(complete, 0), ...call(raw, 1), ...done(true)];
      const stream = offline(api, events).stream(provider(api), context);
      const updates = await Array.fromAsync(stream);
      const result = await stream.result();
      assert.equal(result.stopReason, 'length');
      assert.deepEqual(result.content, []);
      assert.equal(result.usage.output, 11);
      assert.equal(updates.at(-1).type, 'done');
      assert.deepEqual(updates.at(-1).message, result);
      if (raw === partial) assert.ok(!updates.some(u => u.type === 'toolcall_end' && u.contentIndex === 1));
      assert.deepEqual(await replay(api, events), result);
    }
  });
  test(api + ' distinguishes broken transport, invalid arguments and complete calls', async () => {
    const interrupted = await replay(api, cut);
    assert.equal(interrupted.error?.code, 'INCOMPLETE_STREAM');
    for (const raw of [partial, '[]', 'null']) {
      const failed = await replay(api, [...call(raw, 0), ...done(false)]);
      assert.equal(failed.error?.code, 'PROTOCOL_ERROR');
      assert.equal(failed.error.transient, false);
      assert.doesNotMatch(failed.errorMessage, /never-commit/);
      assert.equal(failed.usage.output, 11);
      assert.deepEqual(failed.content, []);
    }
    const good = await replay(api, [...call(complete, 0), ...done(false)]);
    assert.equal(good.stopReason, 'toolUse');
    assert.deepEqual(good.content[0].arguments, JSON.parse(complete));
  });
  test(api + ' retries a cut-off write exactly once through the SQLite agent workflow', async t => {
    const requests = [];
    const llm = createLLM({ resolveAuth: () => authFor(api), fetcher: async (_url, { body }) => {
      requests.push(body);
      return new Response(sse(requests.length === 1 ? limited : retry));
    } });
    const f = await fixture(t, { model: provider(api), llm });
    const run = f.start({ invocationKey: 'short' });
    const result = await run.done;
    assert.equal(result.ok, true, result.failure?.message);
    assert.equal(result.keyword, 'TASK_COMPLETE');
    assert.equal(result.usage.output, 13);
    assert.equal(requests.length, 2);
    assert.match(requests[1], /output limit/);
    assert.doesNotMatch(requests[1], /never-commit|"tool0"/);
    const history = await readAgentHistory(f.runtime, run.workflowId);
    assert.doesNotMatch(JSON.stringify(history), /output limit|never-commit|"tool0"/);
    assert.ok(!history.some(m => m.role === 'toolResult'));
    for (const target of ['first', 'second']) await assert.rejects(fs.stat(path.join(f.dir, target)), { code: 'ENOENT' });
    assert.deepEqual(await f.start({ invocationKey: 'short' }).done, result);
    assert.equal(requests.length, 2);
  });
}

test('Anthropic reports an exhausted context as truncation', async () => {
  const api = 'anthropic-messages';
  const events = [...sources[api].call(partial, 0), ...sources[api].done(true)];
  events.at(-2).delta.stop_reason = 'model_context_window_exceeded';
  assert.equal((await replay(api, events)).stopReason, 'length');
});

test('indexed Completions calls can interleave and distinct ID-only calls stay separate', async () => {
  const api = 'openai-completions';
  const result = await replay(api, [completions([chunk('a', 'read', '{"path":"', 0), chunk('b', 'write', '{"path":"', 1)]),
    completions([chunk(undefined, undefined, 'b"}', 1), chunk(undefined, undefined, 'a"}', 0)], 'tool_calls')]);
  assert.deepEqual(result.content.map(x => [x.id, x.name, x.arguments.path]), [['a', 'read', 'a'], ['b', 'write', 'b']]);
  const unindexed = await replay(api, [completions([chunk('a', 'ls', ''), chunk('b', 'read', '{"path":"file"}')], 'tool_calls')]);
  assert.deepEqual(unindexed.content.map(x => [x.id, x.name, x.arguments]), [['a', 'ls', {}], ['b', 'read', { path: 'file' }]]);
  const single = await replay(api, [completions([chunk('a', 'read', '{"path":')]),
    completions([chunk(undefined, undefined, '"file"}')], 'tool_calls')]);
  assert.deepEqual(single.content[0].arguments, { path: 'file' });
});

test('Completions rejects ambiguous continuations and inconsistent identities', async () => {
  for (const [first, second] of [
    [[chunk('a', 'ls', ''), chunk('b', 'read', '')], chunk(undefined, undefined, complete)],
    [[chunk('a', 'ls', '', 0)], chunk('b', 'read', complete, 0)],
    [[chunk('a', 'ls', '', 0)], chunk(undefined, 'read', complete, 0)],
    [[], chunk('a', 'read', complete, -1)], [[], chunk('a', 'read', complete, '')],
    [[], chunk(undefined, 'read', complete, 0)], [[], chunk('a', undefined, complete, 0)]
  ]) {
    const result = await replay('openai-completions', [completions(first), completions([second], 'tool_calls')]);
    assert.equal(result.error?.code, 'PROTOCOL_ERROR', JSON.stringify([first, second]));
    assert.deepEqual(result.content, []);
  }
});

test('Responses accepts final-only arguments but rejects switched or inconsistent calls', async () => {
  const api = 'openai-responses';
  const result = await replay(api, [open('c', 0), close(complete, 0), end]);
  assert.deepEqual(result.content[0].arguments, JSON.parse(complete));
  for (const fields of [{ arguments: '{}' }, { call_id: 'changed' }, { name: 'read' }, { type: 'message' }]) {
    const done = close(complete, 0);
    Object.assign(done.item, fields);
    const failed = await replay(api, [open('c', 0), args(complete, 0), done, end]);
    assert.equal(failed.error?.code, 'PROTOCOL_ERROR', JSON.stringify(fields));
    assert.deepEqual(failed.content, []);
  }
});

test('Responses reconciles authoritative terminal arguments and opaque item IDs', async () => {
  const api = 'openai-responses';
  const terminal = (fields = {}) => ({ type: 'response.completed', response: {
    status: 'completed', output: [{ id: 'item', type: 'function_call', call_id: 'c', name: 'write', arguments: complete, ...fields }]
  } });
  const first = open('c', 0);
  first.item.id = 'item';
  const good = await replay(api, [first, terminal()]);
  assert.deepEqual(good.content[0].arguments, JSON.parse(complete));
  const formatted = JSON.stringify(JSON.parse(complete), null, 2);
  const known = [first, args(complete, 0), close(formatted, 0)];
  assert.equal((await replay(api, [...known, terminal()])).stopReason, 'toolUse');
  for (const events of [[...known, terminal({ arguments: '{}' })], [...known, terminal({ id: 'other' })],
    [...known, terminal({ call_id: 'other' })], [...known, terminal({ name: 'read' })], [terminal()],
    [first, { ...args(complete, 0), item_id: 'other' }, end],
    [first, { ...args(complete, 0), type: 'response.output_text.delta' }, end],
    [first, { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{}' }, terminal()],
    [first, end], [first, close('', 0), end]]) {
    const failed = await replay(api, events);
    assert.equal(failed.error?.code, 'PROTOCOL_ERROR', JSON.stringify(events));
    assert.deepEqual(failed.content, []);
  }
});

test('Responses keeps legitimate repeated deltas and streamed refusal text', async () => {
  const api = 'openai-responses';
  const raw = '{"path":"x","content":"haha"}';
  const repeated = await replay(api, [open('r', 0), args(raw.slice(0, -6), 0), args('ha', 0), args('ha', 0),
    args('"}', 0), { type: 'response.function_call_arguments.done', output_index: 0, arguments: raw }, close(raw, 0), end]);
  assert.deepEqual(repeated.content[0].arguments, JSON.parse(raw));
  const refusal = await replay(api, [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
    { type: 'response.refusal.delta', output_index: 0, delta: 'Unable to comply' }, end]);
  assert.equal(refusal.content[0].text, 'Unable to comply');
});

test('successful tool stop and actual call count agree, even with compatible services', async () => {
  const api = 'openai-completions';
  assert.equal((await replay(api, [completions([chunk('c', 'write', complete, 0)], 'stop')])).stopReason, 'toolUse');
  for (const method of [api, 'anthropic-messages']) {
    assert.equal((await replay(method, sources[method].done(false))).error?.code, 'PROTOCOL_ERROR');
  }
  for (const method of [api, 'google-generative']) {
    const { call, done, retry } = sources[method];
    const late = [...retry.filter(e => typeof e !== 'string'), ...call(complete, 0), ...done(false)];
    assert.equal((await replay(method, late)).error?.code, 'PROTOCOL_ERROR');
  }
});

test('only an exact trailing Completions sentinel can omit its last blank line', async () => {
  const api = 'openai-completions';
  const finish = sse(sources[api].retry.slice(0, 1));
  const request = body => createLLM({ fetcher: async () => new Response(body) })
    .complete(provider(api), context, { auth: authFor(api) });
  for (const ending of ['', '\n', '\n\n', '\r\n', '\r\n\r\n']) {
    assert.equal((await request(finish + 'data: [DONE]' + ending)).stopReason, 'stop');
  }
  for (const body of ['data: [DONE]', finish + 'data: [DON', finish + 'data: {}', finish + 'data: other\ndata: [DONE]']) {
    assert.equal((await request(body)).error.code, 'INCOMPLETE_STREAM');
  }
});
