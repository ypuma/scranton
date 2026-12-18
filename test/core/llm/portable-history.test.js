import '../isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { anthropicRequest } from '../../../src/core/llm/anthropic-messages.js';
import { completionsRequest } from '../../../src/core/llm/openai-completions.js';
import { responsesRequest } from '../../../src/core/llm/openai-responses.js';
import { googleRequest } from '../../../src/core/llm/google-generative.js';
import { model, authFor, context } from './helpers.js';

const requests = {
  'anthropic-messages': anthropicRequest,
  'openai-completions': completionsRequest,
  'openai-responses': responsesRequest,
  'google-generative': googleRequest
};
function build(api, messages, overrides) {
  return requests[api]({ ...model(api, 'https://fixture.invalid'), ...overrides },
    { tools: context.tools, messages }, { reasoning: 'off' }, authFor(api));
}
const user = content => ({ role: 'user', content });
const assistant = (...content) => ({ role: 'assistant', provider: 'other', model: 'foreign', content });
const call = (id, path) => ({ type: 'toolCall', id, name: 'read', arguments: { path } });
const receipt = (toolCallId, content, isError = false) => ({ role: 'toolResult', toolCallId, toolName: 'read', content, isError });

function pairs(api, body) {
  if (api === 'openai-responses') return {
    calls: body.input.filter(b => b.type === 'function_call').map(b => [b.call_id, JSON.parse(b.arguments).path]),
    answers: body.input.filter(b => b.type === 'function_call_output').map(b => [b.call_id, b.output])
  };
  if (api === 'openai-completions') return {
    calls: body.messages.flatMap(m => m.tool_calls ?? []).map(b => [b.id, JSON.parse(b.function.arguments).path]),
    answers: body.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content])
  };
  const blocks = body.messages.flatMap(m => m.content);
  return {
    calls: blocks.filter(b => b.type === 'tool_use').map(b => [b.id, b.input.path]),
    answers: blocks.filter(b => b.type === 'tool_result').map(b => [b.tool_use_id, b.content])
  };
}

for (const api of Object.keys(requests)) {
  test(api + ' distinguishes tool failures from a success with identical output', () => {
    const prefix = [user('go'), assistant(call('normal', 'a'))];
    const ok = build(api, [...prefix, receipt('normal', 'missing')]).body;
    const failure = build(api, [...prefix, receipt('normal', 'missing', true)]).body;
    assert.notDeepEqual(ok, failure);
    if (api.startsWith('openai')) {
      assert.deepEqual(pairs(api, ok).answers, [['normal', 'missing']]);
      assert.deepEqual(pairs(api, failure).answers, [['normal', '[tool error] missing']]);
    }
  });

  if (api === 'google-generative') continue;
  test(api + ' pairs reused, legacy duplicate and foreign tool IDs without changing saved history', () => {
    const first = [user('go'), assistant(call('kept', 'a'), call('a.b', 'b'), call('a:b', 'c')),
      receipt('a.b', 'b'), receipt('kept', 'a'), receipt('a:b', 'c')];
    const history = [...first, user('continue'), assistant(call('kept', 'd'), call('kept', 'e'),
      call('x'.repeat(90), 'f'), call('call_scranton_1', 'g')), receipt('kept', 'd'), receipt('kept', 'e'),
      receipt('x'.repeat(90), 'f'), receipt('call_scranton_1', 'g')];
    const original = structuredClone(history);
    const body = build(api, history).body, { calls, answers } = pairs(api, body);
    assert.deepEqual(history, original);
    assert.equal(JSON.stringify(build(api, history).body), JSON.stringify(body));
    assert.deepEqual(pairs(api, build(api, first).body).calls, calls.slice(0, 3));
    assert.equal(calls[0][0], 'kept');
    assert.equal(calls.length, 7);
    assert.equal(new Set(calls.map(c => c[0])).size, 7);
    for (const [id] of calls) assert.match(id, /^[a-zA-Z0-9_-]{1,40}$/);
    assert.deepEqual(answers.sort(), calls.sort());
  });

  test(api + ' omits empty or foreign reasoning-only turns without losing text', () => {
    const hidden = { type: 'thinking', thinking: 'foreign-reason', thinkingSignature: 'sig',
      providerItem: { type: 'reasoning', id: 'foreign-reason', encrypted_content: 'sig' } };
    const empty = { type: 'text', text: '' };
    const { body } = build(api, [user('before'), assistant(empty, hidden), user('after'),
      assistant(hidden, { type: 'text', text: 'shown' }, empty)]);
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /foreign-reason|"content":\[\]|"text":""|"content":null/);
    assert.match(serialized, /before.*after.*shown/);
    if (api === 'anthropic-messages') assert.equal(body.messages.length, 2);
  });
}

test('stateless Responses skips unresolved reasoning items and keeps encrypted ones with their call', () => {
  const api = 'openai-responses';
  const base = model(api, 'https://fixture.invalid');
  const item = { type: 'reasoning', id: 'r1', summary: [] };
  const history = [user('go'), { ...assistant({ type: 'thinking', thinking: 'text', providerItem: item }, call('c', 'a')),
    provider: base.provider, model: base.id }, receipt('c', 'done')];
  const body = build(api, history, { thinkingLevelMap: { off: null } }).body;
  assert.equal(body.store, false);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.ok(!body.input.some(b => b.type === 'reasoning'));
  assert.deepEqual(pairs(api, body), { calls: [['c', 'a']], answers: [['c', 'done']] });
  item.encrypted_content = 'sealed';
  const followup = build(api, history).body;
  assert.deepEqual(followup.input.filter(b => b.type === 'reasoning'), [item]);
});

test('Anthropic requests buffered tool arguments with both credential modes', () => {
  const m = model('anthropic-messages', 'https://fixture.invalid');
  for (const type of ['api_key', 'oauth']) {
    const { headers, body } = anthropicRequest(m, context, { reasoning: 'low' }, { type, key: 'stub', access: 'stub' });
    assert.doesNotMatch(headers['anthropic-beta'] ?? '', /fine-grained-tool-streaming/);
    assert.ok(body.stream);
    if (type === 'oauth') assert.match(headers['anthropic-beta'], /oauth/);
  }
});
