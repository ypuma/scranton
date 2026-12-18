import { isDeepStrictEqual } from 'node:util';
import { portableHistory, toolOutput } from './history.js';
import { count, textContent } from './stream.js';
import { protocolError, streamError, incompleteStream } from './errors.js';
import { isChatGPT } from './catalogue.js';

export function responsesRequest(model, context, options, auth) {
  const legacy = isChatGPT(auth);
  const input = [];
  if (context.systemPrompt && !legacy) input.push({ role: model.reasoning ? 'developer' : 'system', content: context.systemPrompt });
  for (const message of portableHistory(context.messages, model)) {
    if (message.role === 'toolResult') input.push({ type: 'function_call_output', call_id: message.toolCallId, output: toolOutput(message) });
    else if (message.role === 'user') input.push({ role: 'user', content: [{ type: 'input_text', text: textContent(message.content) }] });
    else if (message.content.some(b => b.type === 'toolCall' || (b.type === 'text' && b.text))) for (const block of message.content) {
      if (block.type === 'thinking' && block.providerItem?.type === 'reasoning' && block.providerItem.encrypted_content &&
          message.provider === model.provider && message.model === model.id) input.push(block.providerItem);
      else if (block.type === 'text' && block.text) input.push({ role: 'assistant', content: [{ type: 'output_text', text: block.text, annotations: [] }] });
      else if (block.type === 'toolCall') input.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.arguments) });
    }
  }
  const body = { model: model.id, input, stream: true, store: false };
  if (context.tools?.length) body.tools = context.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }));
  // Only the ChatGPT backend rejects an output cap (verified: direct OAuth accepts it); subscription tokens never send temperature.
  if (!legacy) body.max_output_tokens = Math.max(16, options.maxTokens ?? model.maxTokens);
  if (auth.type !== 'oauth' && options.temperature !== undefined) body.temperature = options.temperature;
  // Routes repeat requests with a shared prefix to the same cache; without it a long conversation rarely hits it.
  if (typeof options.cacheKey === 'string' && options.cacheKey) body.prompt_cache_key = options.cacheKey.slice(0, 64);
  if (model.reasoning) {
    const level = options.reasoning ?? 'off';
    const effort = model.thinkingLevelMap?.[level] ?? (level === 'off' ? 'none' : level === 'max' ? 'xhigh' : level);
    if (model.thinkingLevelMap?.[level] !== null) body.reasoning = { effort, ...(level !== 'off' ? { summary: 'auto' } : {}) };
    body.include = ['reasoning.encrypted_content'];
  }
  const headers = { Authorization: `Bearer ${auth.type === 'oauth' ? auth.access : auth.key}` };
  // Measured on OAuth: the body key alone never hit the cache; with this header 22.9k of 23k input tokens were cached.
  if (body.prompt_cache_key) headers.session_id = body.prompt_cache_key;
  let url = `${model.baseUrl.replace(/\/$/, '')}/responses`;
  if (legacy) {
    if (!auth.accountId) throw Object.assign(protocolError(), { code: 'AUTH_REQUIRED' });
    url = `${model.baseUrl === 'https://api.openai.com/v1' ? 'https://chatgpt.com/backend-api' : model.baseUrl.replace(/\/$/, '')}/codex/responses`;
    Object.assign(headers, { 'chatgpt-account-id': auth.accountId, originator: 'scranton', 'OpenAI-Beta': 'responses=experimental' });
    Object.assign(body, { instructions: context.systemPrompt || 'You are a helpful assistant.', text: { verbosity: 'low' }, include: ['reasoning.encrypted_content'], tool_choice: 'auto', parallel_tool_calls: true });
  }
  return { url, headers, body };
}

// Three events can each report the same argument string. Accept a final-only
// payload or an equivalent serialization, never a conflicting second version.
function* confirmCall(blocks, key, call, item) {
  if (!call || item.type !== 'function_call' || (item.call_id !== undefined && item.call_id !== call.block.id) ||
      (item.name !== undefined && item.name !== call.block.name) || (item.id && call.id && item.id !== call.id)) {
    throw protocolError('Mismatched tool call');
  }
  if (item.status === 'incomplete') return blocks.reject('Incomplete tool call');
  const state = blocks.open.get(key), raw = item.arguments;
  if (raw === undefined) return;
  if (typeof raw !== 'string' || !raw) return blocks.reject('Missing tool arguments');
  if (state && !state.raw) yield blocks.delta(key, raw);
  else if (state?.raw !== raw) {
    try {
      const expected = state ? JSON.parse(state.raw) : call.block.arguments;
      if (!isDeepStrictEqual(expected, JSON.parse(raw))) blocks.reject('Inconsistent tool arguments');
    } catch { blocks.reject('Invalid tool JSON'); }
  }
}

export async function* responsesEvents(events, blocks, output, context, env) {
  let terminal = false;
  const calls = new Map();
  for await (const event of events) {
    const key = event.output_index;
    if (event.type === 'error' || event.type === 'response.failed') throw streamError(event.response?.error ?? event.error ?? (event.type === 'response.failed' ? {} : event), env);
    const call = calls.get(key);
    if (call?.id && event.item_id && call.id !== event.item_id) throw protocolError('Mismatched tool item');
    if (event.type === 'response.output_item.added') {
      const item = event.item;
      if (call) throw protocolError('Reused tool index');
      if (item.type === 'function_call') {
        if (!Number.isSafeInteger(key) || key < 0) throw protocolError('Invalid tool index');
        const block = { type: 'toolCall', id: item.call_id, name: item.name, arguments: {} };
        calls.set(key, { block, id: item.id });
        yield blocks.start(key, block);
        if (item.arguments) yield blocks.delta(key, item.arguments);
      } else if (item.type === 'reasoning') yield blocks.start(key, { type: 'thinking', thinking: '', providerItem: item });
      else if (item.type === 'message') yield blocks.start(key, { type: 'text', text: '' });
      else throw protocolError('Unsupported Responses item');
    } else if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') yield blocks.delta(key, event.delta, 'text');
    else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') yield blocks.delta(key, event.delta, 'thinking');
    else if (event.type === 'response.function_call_arguments.delta') yield blocks.delta(key, event.delta, 'toolCall');
    else if (event.type === 'response.function_call_arguments.done') yield* confirmCall(blocks, key, call, { type: 'function_call', arguments: event.arguments });
    else if (event.type === 'response.output_item.done') {
      const block = blocks.get(key), item = event.item;
      if (block.type === 'thinking') { block.providerItem = item; block.thinkingSignature = item.encrypted_content; }
      if (call || item.type === 'function_call') {
        yield* confirmCall(blocks, key, call, item);
        if (!blocks.open.get(key).raw) blocks.reject('Missing tool arguments');
      }
      yield* blocks.end(key);
    } else if (['response.completed', 'response.incomplete', 'response.done'].includes(event.type)) {
      const response = event.response;
      if (!response || !['completed', 'incomplete'].includes(response.status ?? (event.type === 'response.completed' ? 'completed' : ''))) throw protocolError('Invalid Responses terminal status');
      for (const item of response.output ?? []) {
        if (item.type === 'reasoning' && item.encrypted_content) {
          const block = output.content.find(b => b.type === 'thinking' && b.providerItem?.id === item.id);
          if (block) { block.providerItem = item; block.thinkingSignature = item.encrypted_content; }
        }
      }
      const u = response.usage;
      if (u) { output.usage.cacheRead = count(u.input_tokens_details?.cached_tokens); output.usage.input = Math.max(0, count(u.input_tokens) - output.usage.cacheRead); output.usage.output = count(u.output_tokens); }
      if (response.status === 'incomplete' && response.incomplete_details?.reason !== 'max_output_tokens') throw protocolError('Response blocked');
      output.stopReason = response.status === 'incomplete' ? 'length' : output.content.some(b => b.type === 'toolCall') ? 'toolUse' : 'stop';
      if (output.stopReason !== 'length') {
        for (const [index, item] of (response.output ?? []).entries()) {
          if (item.type === 'function_call' || calls.has(index)) yield* confirmCall(blocks, index, calls.get(index), item);
        }
        for (const index of calls.keys()) {
          if (blocks.open.get(index)?.raw === '') blocks.reject('Missing tool arguments');
          if (response.output && !response.output[index]) blocks.reject('Missing terminal tool call');
        }
      }
      yield* blocks.endAll(); terminal = true; break;
    }
  }
  if (!terminal) throw incompleteStream('Incomplete Responses stream');
}
