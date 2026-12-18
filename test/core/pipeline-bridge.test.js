import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeFixture, invokeBridge } from './bridges-fixture.js';
import { createCompletionClient } from '../../tools/completion-client.js';
import { runPipelineCompletion } from '../../tools/pipeline-complete.js';
import { createScriptedProvider } from '../../src/core/llm/index.js';

for (const helper of ['tools/pipeline-complete.js']) {
  test(helper + ' preserves private file protocol and usage', async (t) => {
    const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
    fs.writeFileSync(request, JSON.stringify({ v: 1, role: 'planner', model: 'test', system: 'private system', user: 'private user', max_output_tokens: 256, temperature: 0 }));
    const result = await invokeBridge(helper, ['--provider', 'offline', '--model', 'test', '--thinking', 'off', request, response], f.env);
    assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
    assert.deepEqual(JSON.parse(fs.readFileSync(response)), { text: 'completion', usage: { input_tokens: 11, output_tokens: 4 } });
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].tools, undefined);
    assert.equal(f.calls[0].max_tokens, 256); assert.equal(f.calls[0].temperature, 0);
    assert.deepEqual(f.calls[0].messages, [{ role: 'system', content: 'private system' }, { role: 'user', content: 'private user' }]);
  });
}
for (const status of [400, 401, 403, 408, 429, 500, 503]) test('Pipeline HTTP exit mapping ' + status, async (t) => {
  const f = await bridgeFixture(t, (_body, res) => { res.writeHead(status); res.end('private diagnostic'); });
  const request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: 'secret', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  fs.writeFileSync(response, 'stale');
  const result = await invokeBridge('tools/pipeline-complete.js', ['--provider', 'offline', '--model', 'test', request, response], f.env);
  assert.deepEqual(result, { code: [408, 429, 500, 503].includes(status) ? 75 : 1, stdout: '', stderr: '' });
  assert.equal(fs.existsSync(response), false);
});
for (const code of ['SCRANTON_OAUTH_TEMPORARY', 'SCRANTON_CREDENTIAL_LOCKED', 'ECONNRESET', 'SCRANTON_AUTH_MISSING', 'SCRANTON_CREDENTIAL_INVALID']) test('Pipeline credential classification ' + code, async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  const result = await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response], { env: {}, clientFactory: async () => ({ model: {}, llm: createScriptedProvider([{ error: { code } }]), close() {} }) });
  assert.equal(result, ['SCRANTON_AUTH_MISSING', 'SCRANTON_CREDENTIAL_INVALID'].includes(code) ? 1 : 75);
});
for (const [error, hint, code] of [
  [{ status: 429 }, 'rate_limited', 75], [{ status: 401 }, 'sign_in', 1],
  [{ code: 'MODEL_NOT_AVAILABLE' }, 'model_unavailable', 1], [{ code: 'SCRANTON_OAUTH_REJECTED' }, 'sign_in', 1],
  [{ status: 500 }, null, 75], [{ status: 408 }, null, 75]
]) test('Pipeline identifies pre-generation rejections privately ' + JSON.stringify(error), async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  const llm = createScriptedProvider([{ error: { ...error, message: 'do not copy upstream messages' } }]);
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env: { SCRANTON_PIPELINE_RESULT_HINTS: '1' }, clientFactory: async () => ({ model: {}, llm, close() {} }) }), code);
  if (hint) assert.deepEqual(JSON.parse(fs.readFileSync(response)), { rejection: hint });
  else assert.equal(fs.existsSync(response), false);
});

for (const [label, error, enabled, hint] of [
  ['rate limit', { status: 429, retryAfterMs: 45678 }, true, { rejection: 'rate_limited', retry_after_ms: 45678 }],
  ['service failure', { status: 503, retryAfterMs: 900 }, true, { retry_after_ms: 900 }],
  ['permanent refusal', { status: 429, code: 'PROVIDER_LIMIT_REACHED' }, true, { rejection: 'limit_reached' }],
  ['older client', { status: 429, retryAfterMs: 45000 }, false, { rejection: 'rate_limited' }],
  ['older client transient', { status: 503, retryAfterMs: 45000 }, false, null],
  ['no hint', { status: 429 }, true, { rejection: 'rate_limited' }],
]) test('Pipeline retry metadata for ' + label, async t => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'private', max_output_tokens: 256, temperature: 0 }));
  const llm = createScriptedProvider([{ error: { ...error, message: 'do not copy upstream messages' } }]);
  const env = { SCRANTON_PIPELINE_RESULT_HINTS: '1', ...(enabled && { SCRANTON_PIPELINE_RETRY_HINTS: '1' }) };
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env, clientFactory: async () => ({ model: {}, llm, close() {} }) }), error.code ? 1 : 75);
  assert.equal(llm.calls.length, 1);
  if (hint) assert.deepEqual(JSON.parse(fs.readFileSync(response)), hint);
  else assert.equal(fs.existsSync(response), false);
});

test('Pipeline retains unknown charges for partial output before a failed stream', async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  const llm = createScriptedProvider([{ text: 'partial', error: { status: 429 } }]);
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env: { SCRANTON_PIPELINE_RESULT_HINTS: '1' }, clientFactory: async () => ({ model: {}, llm, close() {} }) }), 75);
  assert.equal(fs.existsSync(response), false);
});

test('Pipeline refuses tool attempts even alongside a transient failure', async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  const llm = createScriptedProvider([{ toolCalls: [{ name: 'bash', arguments: {} }], error: { status: 429 } }]);
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response], { env: {}, clientFactory: async () => ({ model: {}, llm, close() {} }) }), 1);
  assert.deepEqual(llm.calls[0].context.tools, []);
});

test('Pipeline calls of one role share a prompt cache key; another role or system prompt gets its own', async (t) => {
  const f = await bridgeFixture(t), keys = [];
  for (const [role, system] of [['planner', 'plan rules'], ['planner', 'plan rules'], ['implementer', 'plan rules'], ['planner', 'other rules']]) {
    const request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
    fs.writeFileSync(request, JSON.stringify({ v: 1, role, system, user: 'task', max_output_tokens: 256, temperature: 0 }));
    const llm = createScriptedProvider([{ text: 'ok' }]);
    const factory = async () => ({ model: {}, llm: { stream: (m, c, o) => { keys.push(o.cacheKey); return llm.stream(m, c, o); } }, close() {} });
    assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response], { env: {}, clientFactory: factory }), 0);
  }
  assert.match(keys[0], /^scranton-[0-9a-f]{32}$/);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys).size, 3);
});

for (const text of ['', '{"kind":"plan"}']) test('Pipeline reports a length stop even with ' + (text ? 'JSON' : 'no text'), async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, role: 'planner', system: 's', user: 'task', max_output_tokens: 12, temperature: 0 }));
  const llm = createScriptedProvider([{ text, stopReason: 'length', usage: { input: 23, output: 12 } }]);
  const result = await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env: {}, clientFactory: async () => ({ model: {}, llm, close() {} }) });
  assert.equal(result, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(response)), { text, finish_reason: 'length', usage: { input_tokens: 23, output_tokens: 12 } });
});

test('Pipeline clamps the output cap to the model limit', async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, role: 'planner', system: 's', user: 'task', max_output_tokens: 32768, temperature: 0 }));
  const llm = createScriptedProvider([{ text: 'ok' }]), caps = [];
  const factory = async () => ({ model: { maxTokens: 8192 }, llm: { stream: (m, c, o) => { caps.push(o.maxTokens); return llm.stream(m, c, o); } }, close() {} });
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response], { env: {}, clientFactory: factory }), 0);
  assert.deepEqual(caps, [8192]);
});

test('Pipeline usage counts cached input in the total and reports it separately', async (t) => {
  const f = await bridgeFixture(t), request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, role: 'planner', system: 's', user: 'task', max_output_tokens: 256, temperature: 0 }));
  const llm = createScriptedProvider([{ text: 'ok', usage: { input: 200, output: 4, cacheRead: 800 } }]);
  assert.equal(await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response], { env: {}, clientFactory: async () => ({ model: {}, llm, close() {} }) }), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(response)).usage, { input_tokens: 1000, output_tokens: 4, cached_input_tokens: 800 });
});

// Status fixtures exercise the bridge without starting an engine or model.
test('Pipeline conversation list bounds replies and inspect preserves reply/event envelopes', async (t) => {
  const { createPipelineSupervisor } = await import('../../src/core/pipeline-supervisor.js');
  const base = path.resolve('.scratch/pipeline/chat-node/tests'); fs.mkdirSync(base, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(base, 'list-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const supervisor = createPipelineSupervisor({ dataDir, env: {} });
  const chat = { projectId: 'project1', id: 'chat0001' };
  const runs = path.join(dataDir, 'projects/project1/chats/chat0001/pipeline/runs');
  const reply = { from: 'pipeline', kind: 'answer', text: 'A'.repeat(4001), truncated: false, citations: ['E-1234567890'] };
  const status = (id, reply) => ({ schema: 1, run_id: id, status: 'succeeded', phase: 'done', task: 'Question', created_at: '2026-11-11T00:00:00Z', updated_at: '2026-11-11T00:01:00Z', ...(reply ? { reply } : {}) });
  for (const [id, value] of [['answer01', status('answer01', reply)], ['normal01', status('normal01')]]) {
    fs.mkdirSync(path.join(runs, id), { recursive: true });
    fs.writeFileSync(path.join(runs, id, 'status.json'), JSON.stringify(value));
  }
  const events = [
    { seq: 1, ts: '2026-11-11T00:00:30Z', run_id: 'answer01', type: 'agent_message', node: null, data: { role: 'planner', text: 'A valid turn', context: 'Revision 0', final: true, truncated: false } },
    { seq: 2, ts: '2026-11-11T00:00:31Z', run_id: 'answer01', type: 'run_reply', node: null, data: reply }
  ];
  fs.writeFileSync(path.join(runs, 'answer01/events.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
  const list = supervisor.list(chat);
  assert.deepEqual(list, { active: null, runs: [
    { runId: 'answer01', status: 'succeeded', phase: 'done', task: 'Question', createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T00:01:00Z', usage: null, reply: { kind: 'answer', text: 'A'.repeat(4000), truncated: true, citations: ['E-1234567890'] } },
    { usage: null, runId: 'normal01', status: 'succeeded', phase: 'done', task: 'Question', createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T00:01:00Z' }
  ] });
  assert.equal(Object.hasOwn(list.runs[1], 'reply'), false);
  const inspected = await supervisor.inspect(chat, 'answer01');
  assert.deepEqual(inspected.status.reply, reply);
  assert.deepEqual(inspected.events, events);
  assert.deepEqual((await supervisor.inspect(chat, 'answer01', 1)).events, [events[1]]);
  for (const truncated of [false, true]) {
    const short = { ...reply, kind: 'result', text: 'Done', truncated, citations: [] };
    fs.writeFileSync(path.join(runs, 'answer01/status.json'), JSON.stringify(status('answer01', short)));
    assert.deepEqual(supervisor.list(chat).runs[0].reply, { kind: 'result', text: 'Done', truncated, citations: [] });
  }
});

for (const mode of ['timeout', 'network', 'tool', 'legacy-timeout', 'legacy-command']) test('own completion transport lifecycle: ' + mode, async (t) => {
  const f = await bridgeFixture(t, (_body, res) => {
    if (mode === 'timeout') return;
    if (mode === 'network') return res.destroy();
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', function: { name: 'bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const request = path.join(f.dir, 'request.json'), response = path.join(f.dir, 'response.json');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: 'secret', user: 'secret', max_output_tokens: 256, temperature: 0 }));
  fs.writeFileSync(response, 'stale');
  f.env.SCRANTON_PIPELINE_COMPLETE_TIMEOUT_MS = '300';
  if (mode === 'legacy-timeout') f.env.SCRANTON_PIPELINE_PI_TIMEOUT_MS = '300';
  if (mode === 'legacy-command') f.env.SCRANTON_PI_COMMAND = 'pi';
  const started = Date.now();
  const result = await invokeBridge('tools/pipeline-complete.js', ['--provider', 'offline', '--model', 'test', request, response], f.env);
  assert.equal(result.code, ['timeout', 'network'].includes(mode) ? 75 : 1);
  assert.equal(result.stdout, '');
  if (mode.startsWith('legacy-')) assert.match(result.stderr, /no longer supported/);
  else assert.equal(result.stderr, '');
  assert.equal(fs.existsSync(response), false);
  assert.ok(Date.now() - started < 10000);
});

test('Pipeline capability emits bridge for host completions and direct for compatible API keys', async t => {
  const { createPipelineSupervisor } = await import('../../src/core/pipeline-supervisor.js');
  const f = await bridgeFixture(t);
  const supervisor = createPipelineSupervisor({ dataDir: f.dir, env: {
    SCRANTON_PIPELINE_COMMAND: JSON.stringify([process.execPath, path.resolve('tools/fake-pipeline.js')]),
  }, auth: { store: { read: () => ({ providers: {} }) }, listAccounts: () => [
    { id: 'anthropic', label: 'Subscription', kind: 'oauth', status: 'signed_in' },
    { id: 'openai', label: 'API', kind: 'api_key', status: 'signed_in' },
  ] } });
  t.after(() => supervisor.close());
  const result = await supervisor.capability();
  assert.equal(result.models.find(p => p.provider === 'anthropic').via, 'bridge');
  assert.equal(result.models.find(p => p.provider === 'openai').via, 'direct');
});

async function scriptedBridge(t, events, { close = () => {}, env = {}, uncapped = false } = {}) {
  const { dir } = await bridgeFixture(t);
  const request = path.join(dir, 'request'), response = path.join(dir, 'response');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'private', max_output_tokens: 256, temperature: 0 }));
  let supplied, limit, stderr = '';
  t.mock.method(process.stderr, 'write', text => { stderr += text; return true; });
  const clientFactory = async (_, cap) => {
    limit = cap;
    return { model: {}, close, get uncapped() { return Boolean(supplied && uncapped); }, llm: { stream(model, context, options) {
      supplied = { context, options };
      return { async *[Symbol.asyncIterator]() { yield* events; } };
    } } };
  };
  const code = await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env: { SCRANTON_PIPELINE_RESULT_HINTS: '1', ...env }, clientFactory });
  return { code, supplied, stderr, limit, body: fs.existsSync(response) ? JSON.parse(fs.readFileSync(response)) : null };
}
const finalMessage = (usage = { input: 5, output: 9 }) => ({ type: 'done', reason: 'stop', message: { content: [{ type: 'text', text: 'resolved' }], stopReason: 'stop', usage } });
for (const state of ['success', 'transient', 'rejected']) test('completion cleanup cannot change a ' + state + ' outcome', async t => {
  const events = state === 'success' ? [finalMessage()] : [{ type: 'error', error: { content: [], error: { status: state === 'transient' ? 429 : 401 } } }];
  const { code, body, stderr } = await scriptedBridge(t, events, { close() { throw Error('Fixture cleanup failed'); } });
  assert.equal(code, state === 'success' ? 0 : state === 'transient' ? 75 : 1);
  assert.deepEqual(body, state === 'success' ? { text: 'resolved', usage: { input_tokens: 5, output_tokens: 9 } }
    : { rejection: state === 'transient' ? 'rate_limited' : 'sign_in' });
  assert.match(stderr, /cleanup failed/i);
});

for (const [mode, usage] of [
  ['missing output', { input: 5 }], ['missing input', { output: 5 }],
  ['overflow', { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 1 }],
]) test('unusable completion accounting is explicit for ' + mode, async t => {
  const { code, body } = await scriptedBridge(t, [finalMessage(usage)]);
  assert.equal(code, 0);
  assert.deepEqual(body, { text: 'resolved', usage: null });
});

test('a provider refusal with partial accounting cannot claim no tokens were used', async t => {
  const events = [{ type: 'error', error: { content: [], usage: { cacheRead: 10 }, error: { status: 429 } } }];
  const { code, body } = await scriptedBridge(t, events);
  assert.equal(code, 75);
  assert.equal(body, null);
});

test('a duplicate completion cannot replace the first response silently', async t => {
  const { code, body } = await scriptedBridge(t, [finalMessage(), finalMessage()]);
  assert.equal(code, 1);
  assert.equal(body, null);
});

test('a forbidden tool attempt ends the underlying provider stream', async t => {
  const { code, body, supplied } = await scriptedBridge(t, [{ type: 'toolcall_start' }, finalMessage()]);
  assert.equal(code, 1);
  assert.equal(body, null);
  assert.deepEqual(supplied.context.tools, []);
  assert.equal(supplied.options.signal?.aborted, true);
});

test('the bridge enforces the requested wire cap and leaves room for Python to drain it', async t => {
  const { code, supplied, limit } = await scriptedBridge(t, [finalMessage()], { env: { SCRANTON_PIPELINE_PARENT_TIMEOUT_MS: '180000' } });
  assert.equal(code, 0);
  assert.ok(supplied.options.timeoutMs > 170000 && supplied.options.timeoutMs < 180000);
  assert.equal(limit, 256);
});

test('a late rejection cannot erase accounting or content present at stream start', async t => {
  const events = [
    { type: 'start', partial: { content: [], usage: { input: 5 } } },
    { type: 'error', error: { content: [], error: { status: 429 } } },
  ];
  const { code, body } = await scriptedBridge(t, events);
  assert.equal(code, 75);
  assert.equal(body, null);
});

test('the bridge allocates a separate deadline to each invocation', async t => {
  t.mock.method(performance, 'now', () => 480000);
  const { supplied } = await scriptedBridge(t, [finalMessage()], { env: { SCRANTON_PIPELINE_PARENT_TIMEOUT_MS: '10000' } });
  assert.equal(supplied.options.timeoutMs, 9500);
});

test('an empty stop preserves measured usage and leaves validation to the gateway', async t => {
  const end = finalMessage({ input: 100, output: 900 });
  end.message.content = [{ type: 'thinking', thinking: 'private' }];
  const { code, body } = await scriptedBridge(t, [end], { uncapped: true });
  assert.equal(code, 0);
  assert.deepEqual(body, { text: '', usage: { input_tokens: 100, output_tokens: 900 } });
});

for (const mode of ['exact', 'split surrogate pair', 'uncapped', 'thinking', 'capped']) {
  test('visible output guard handles ' + mode, async t => {
    const character = '🍏';
    const type = mode === 'thinking' ? 'thinking_delta' : 'text_delta';
    const parts = mode === 'split surrogate pair' ? [character.repeat(1023) + character[0], character[1]]
      : [character.repeat(1024), ...(mode === 'exact' ? [] : ['a'])];
    const deltas = parts.map(delta => ({ type, delta, contentIndex: 0, partial: { usage: { input: 111, output: 1 } } }));
    const end = finalMessage({ input: 103, output: 512 });
    end.message.content[0].text = parts.join('');
    const { code, body, supplied } = await scriptedBridge(t, [...deltas, end], { uncapped: mode !== 'capped' });
    assert.equal(supplied.options.signal.aborted, true);
    assert.equal(code, 0);
    if (['uncapped', 'thinking'].includes(mode)) {
      assert.deepEqual(body, { text: '', finish_reason: 'length', usage: null, observed: { input_tokens: 111, output_tokens: 1025 } });
    } else {
      assert.equal(body.text === end.message.content[0].text, true);
      assert.deepEqual(body.usage, { input_tokens: 103, output_tokens: 512 });
    }
  });
}

test('oversized serialized text returns the measured usage in a bounded length response', async t => {
  const end = finalMessage();
  end.message.content[0].text = '"'.repeat(2_000_000);
  const { code, body } = await scriptedBridge(t, [end]);
  assert.equal(code, 0);
  assert.ok(JSON.stringify(body).length < 512);
  assert.deepEqual(body, { text: '', finish_reason: 'length', usage: { input_tokens: 5, output_tokens: 9 } });
});

for (const uncapped of [false, true]) test('response stream measures the real wire cap after authentication ' + uncapped, async t => {
  const { dir } = await bridgeFixture(t);
  const request = path.join(dir, 'request'), response = path.join(dir, 'response');
  fs.writeFileSync(request, JSON.stringify({ v: 1, system: '', user: 'private', max_output_tokens: 256, temperature: 0 }));
  let actual, wire, signal;
  const credentialsFactory = () => ({
    store: { read: () => ({ providers: { offline: { id: 'offline', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1', models: [{ id: 'test' }] } } }) },
    resolveAuth: () => uncapped ? { type: 'oauth', access: 'fake', mode: 'chatgpt', accountId: 'offline' } : { type: 'api_key', key: 'fake' },
    close() {},
  });
  const fetcher = async (url, init) => {
    actual = url;
    wire = JSON.parse(init.body);
    signal = init.signal;
    return new Response([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'a'.repeat(4097) },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 7, output_tokens: 210 } } },
    ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  };
  const clientFactory = (ref, cap) => createCompletionClient(ref, cap, { credentialsFactory, fetcher });
  const code = await runPipelineCompletion(['--provider', 'offline', '--model', 'test', request, response],
    { env: {}, clientFactory });
  assert.equal(code, 0);
  assert.equal(wire.tools, undefined);
  assert.equal(wire.max_output_tokens, uncapped ? undefined : 256);
  assert.equal(actual, uncapped ? 'https://chatgpt.com/backend-api/codex/responses' : 'https://api.openai.com/v1/responses');
  assert.equal(signal.aborted, true);
  const body = JSON.parse(fs.readFileSync(response));
  assert.equal(body.finish_reason, uncapped ? 'length' : undefined);
  assert.equal(body.text.length, uncapped ? 0 : 4097);
  assert.equal(uncapped ? body.observed.output_tokens : body.usage.output_tokens, uncapped ? 1025 : 210);
});
