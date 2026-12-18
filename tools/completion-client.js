import { createCredentials, providerRoute } from '../src/core/credentials/index.js';
import { createLLM, getModel } from '../src/core/llm/index.js';
import { protocolError } from '../src/core/llm/errors.js';
import { errorTail } from '../src/core/redact.js';

export function completionError(error, env = process.env) {
  return errorTail(error?.message ?? error, env);
}

export function completionModel(credentials, ref, provider = credentials.store.read().providers[ref.provider]) {
  if (ref.route !== undefined && ref.route !== providerRoute(provider)) throw protocolError('Provider endpoint changed');
  if (!provider) {
    const model = getModel(ref.provider, ref.model);
    if (!model) throw protocolError('Unknown completion model');
    return model;
  }
  const model = provider.models.find((m) => m.id === ref.model);
  if (!model) throw protocolError('Unknown completion model');
  return { contextWindow: 128000, maxTokens: 8192, ...model, provider: provider.id, api: provider.api, baseUrl: provider.baseUrl };
}

// The ChatGPT subscription backend rejects max_output_tokens, so no server-side cap can be sent there;
// callers bound that path client-side (streamed text length and reported usage).
const chatgptBackend = (url) => { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'chatgpt.com' && u.pathname === '/backend-api/codex/responses'; } catch { return false; } };

export function validateCompletionPayload(api, payload, limit, url) {
  if (api === 'google-antigravity') payload = payload.request;
  const uncapped = api === 'openai-responses' && payload.max_output_tokens === undefined && chatgptBackend(url);
  if (uncapped) limit = undefined;
  const caps = api === 'anthropic-messages' ? [payload.max_tokens]
    : api === 'openai-completions' ? [payload.max_tokens, payload.max_completion_tokens].filter((v) => v !== undefined)
    : api === 'openai-responses' ? [payload.max_output_tokens]
    : ['google-generative', 'google-generative-ai', 'google-antigravity'].includes(api) ? [payload.generationConfig?.maxOutputTokens] : [];
  if (limit !== undefined && (!caps.length || caps.some((v) => !Number.isInteger(v) || v < 1 || v > limit)) ||
      [payload.tools, payload.config?.tools, payload.toolConfig?.tools].some((v) => v !== undefined && (!Array.isArray(v) || v.length))) throw protocolError();
  return { uncapped };
}

export async function createCompletionClient(ref, limit, { credentialsFactory = createCredentials, fetcher = (...args) => fetch(...args) } = {}) {
  const credentials = await credentialsFactory();
  try {
    const definition = credentials.store.read().providers[ref.provider] ?? null;
    const model = completionModel(credentials, ref, definition);
    const route = providerRoute(definition);
    let uncapped = false;
    const llm = createLLM({ resolveAuth: (id, opts) => credentials.resolveAuth(id, { ...opts, route }), fetcher: (url, init) => {
      ({ uncapped } = validateCompletionPayload(model.api, JSON.parse(init.body), limit, url));
      return fetcher(url, init);
    } });
    return { model, llm, get uncapped() { return uncapped; }, close: () => credentials.close() };
  } catch (error) { await credentials.close(); throw error; }
}

export function completionUsage(u) {
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  if (!u || ![u.input, u.output, u.cacheRead ?? 0, u.cacheWrite ?? 0].every(valid)) return null;
  const inputTokens = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  if (!valid(inputTokens + u.output)) return null;
  return inputTokens || u.output ? { inputTokens, outputTokens: u.output } : null;
}

// A runaway guard, not a tokenizer. The URL and wire cap are known only after
// streaming starts. Count deltas, never the repeated copies in partial messages.
export function visibleOutputGuard(client, maxTokens) {
  const dangling = new Set();
  let bytes = 0;
  return ({ type, delta, contentIndex }) => {
    if (type !== 'text_delta' && type !== 'thinking_delta' || !delta) return 0;
    bytes += Buffer.byteLength(delta);
    // Two UTF-16 halves split across chunks encode as four bytes together.
    if (dangling.delete(contentIndex) && /^[\uDC00-\uDFFF]/.test(delta)) bytes -= 2;
    if (/[\uD800-\uDBFF]$/.test(delta)) dangling.add(contentIndex);
    const limit = client.uncapped ? Math.min(4_000_000, 16 * maxTokens) : 4_000_000;
    return bytes > limit ? bytes : 0;
  };
}
