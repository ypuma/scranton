#!/usr/bin/env node
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyError } from '../src/core/llm/index.js';
import { createCompletionClient, completionUsage, completionError, visibleOutputGuard } from './completion-client.js';

// Only an explicit refusal before any output can release the token reservation.
// Return a closed vocabulary to an opted-in caller, never provider diagnostics.
function rejectionHint(error) {
  if (error.streamError) return;
  if (error.code === 'PROVIDER_LIMIT_REACHED') return 'limit_reached';
  if (error.status === 429) return 'rate_limited';
  if (error.code === 'MODEL_NOT_AVAILABLE') return 'model_unavailable';
  if (error.code === 'CONTEXT_WINDOW_EXCEEDED') return 'context_exceeded';
  if ([401, 403].includes(error.status) ||
    ['SCRANTON_AUTH_MISSING', 'SCRANTON_OAUTH_REJECTED', 'SCRANTON_CREDENTIAL_INVALID'].includes(error.code)) return 'sign_in';
}

// Leave the parent time to receive a classified outcome and close its pipes.
function transportDeadline(env, startedAt) {
  const cap = Math.min(600000, Math.max(1, Number(env.SCRANTON_PIPELINE_COMPLETE_TIMEOUT_MS) || 600000));
  const parent = Number(env.SCRANTON_PIPELINE_PARENT_TIMEOUT_MS);
  if (!Number.isSafeInteger(parent) || parent < 1) return cap;
  const drain = Math.min(5000, Math.ceil(parent / 20));
  return Math.max(1, Math.min(cap, parent - drain - Math.ceil(performance.now() - startedAt)));
}

function hasAccounting(usage) {
  // Partial counters are insufficient for pricing, but preclude a free retry.
  return ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].some(key => (usage?.[key] ?? 0) !== 0);
}

// The Python adapter has a 4 MB JSON file bound, including escaping. An
// incomplete answer is a model outcome, not a failed transport to retry.
function writeResult(file, text, length, counters, stoppedAtBytes = 0) {
  const u = stoppedAtBytes ? null : completionUsage(counters);
  const cached = u && counters.cacheRead > 0 ? Math.min(counters.cacheRead, u.inputTokens) : 0;
  const usage = u ? { input_tokens: u.inputTokens, output_tokens: u.outputTokens, ...(cached ? { cached_input_tokens: cached } : {}) } : null;
  let json = JSON.stringify({ text, ...(length ? { finish_reason: 'length' } : {}), usage });
  if (stoppedAtBytes || Buffer.byteLength(json) > 4_000_000) {
    const valid = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const input = valid(counters?.input) + valid(counters?.cacheRead) + valid(counters?.cacheWrite);
    const estimated = Math.ceil((stoppedAtBytes || Buffer.byteLength(text)) / 4);
    const observed = { input_tokens: valid(input), output_tokens: Math.max(valid(counters?.output), estimated) };
    json = JSON.stringify({ text: '', finish_reason: 'length', usage, ...(!usage ? { observed } : {}) });
  }
  fs.writeFileSync(file, json, { mode: 0o600 });
  return 0;
}

export async function runPipelineCompletion(argv = process.argv.slice(2), { env = process.env, clientFactory = createCompletionClient } = {}) {
  const startedAt = performance.now();
  argv = [...argv];
  const options = {};
  while (argv[0]?.startsWith('--')) {
    const key = argv.shift().slice(2);
    if (!['provider', 'model', 'thinking', 'route'].includes(key) || options[key] || !argv[0] || /^[-@]|[\x00-\x20\x7f]/.test(argv[0]) || argv[0].length > 1024) return 1;
    options[key] = argv.shift();
  }
  if (options.route && !/^[a-f0-9]{64}$/.test(options.route)) return 1;
  if (options.thinking && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(options.thinking)) return 1;
  if (argv.length !== 2 || !options.provider || !options.model) return 1;
  const [requestPath, responsePath] = argv.map((p) => path.resolve(p));
  if (requestPath === responsePath) return 1;
  const controller = new AbortController();
  let client;
  try {
    fs.rmSync(responsePath, { force: true });
    if (env.SCRANTON_PIPELINE_PI_TIMEOUT_MS !== undefined || env.SCRANTON_PI_COMMAND !== undefined) {
      process.stderr.write('Pi completion settings are no longer supported; use SCRANTON_PIPELINE_COMPLETE_TIMEOUT_MS and Scranton credentials.\n');
      return 1;
    }
    const request = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
    if (request?.v !== 1 || typeof request.system !== 'string' || typeof request.user !== 'string' || !request.user.trim() ||
        request.tools !== undefined || !Number.isSafeInteger(request.max_output_tokens) || request.max_output_tokens < 1 ||
        !Number.isFinite(request.temperature)) return 1;
    client = await clientFactory({ provider: options.provider, model: options.model, ...(options.route ? { route: options.route } : {}) }, request.max_output_tokens);
    const maxTokens = Math.min(request.max_output_tokens, client.model.maxTokens || Infinity);
    const guard = visibleOutputGuard(client, maxTokens);
    const stream = client.llm.stream(client.model, { systemPrompt: request.system,
      messages: [{ role: 'user', content: request.user }], tools: [] },
    { maxTokens, temperature: request.temperature, reasoning: options.thinking,
      signal: controller.signal, timeoutMs: transportDeadline(env, startedAt),
      // calls of one role share their system prompt, so they share a cache
      cacheKey: `scranton-${createHash('sha256').update(`${request.role ?? ''}\0${request.system}`).digest('hex').slice(0, 32)}` });
    let final, started = false;
    for await (const event of stream) {
      const message = event.message ?? event.partial ?? event.error;
      if (final || event.type.startsWith('toolcall_') || message?.content?.some((b) => b.type === 'toolCall')) return 1;
      const exceeded = guard(event);
      if (exceeded) return writeResult(responsePath, '', true, message?.usage, exceeded);
      if (event.type === 'error') {
        const error = classifyError(message?.error ?? {});
        if (env.SCRANTON_PIPELINE_RESULT_HINTS === '1' && !started && !message?.content?.length && !hasAccounting(message?.usage)) {
          const rejection = rejectionHint(error);
          const hint = env.SCRANTON_PIPELINE_RETRY_HINTS === '1' && error.transient && error.retryAfterMs;
          if (rejection || hint) fs.writeFileSync(responsePath, JSON.stringify({
            ...(rejection && { rejection }), ...(hint && { retry_after_ms: hint }),
          }), { mode: 0o600 });
        }
        return error.transient ? 75 : 1;
      }
      if (event.type !== 'start' || message?.content?.length || hasAccounting(message?.usage)) started = true;
      if (event.type === 'done') final = event.message;
    }
    if (!final || !['stop', 'length'].includes(final.stopReason)
        || final.content.some(block => block.type === 'text' && typeof block.text !== 'string')) return 1;
    const text = final.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    return writeResult(responsePath, text, final.stopReason === 'length', final.usage);
  } catch (error) {
    process.stderr.write(completionError(error, env) + '\n');
    return classifyError(error).transient ? 75 : 1;
  } finally {
    controller.abort();
    // Closing a credential client cannot undo a written response or change
    // the retry classification of a completed provider request.
    try { await client?.close(); }
    catch (error) { process.stderr.write(completionError(error, env) + '\n'); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await runPipelineCompletion();
