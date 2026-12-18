#!/usr/bin/env node
import path from 'node:path';
import { createCompletionClient, completionUsage, completionError, visibleOutputGuard } from './completion-client.js';
export { validateCompletionPayload as validateDreamingPayload } from './completion-client.js';
import { pathToFileURL } from 'node:url';
import { validateDreamingRequest, validateDreamingResult } from '../src/core/dreaming-completion.js';
import { REFLECTION_SIZE } from '../src/core/dreaming/reflection.js';

export async function runDreamingCompletion(input, { env = process.env, clientFactory = createCompletionClient } = {}) {
  const controller = new AbortController();
  let client;
  try {
    const request = validateDreamingRequest(input);
    client = await clientFactory(request.model, request.maxOutputTokens);
    const maxTokens = Math.min(request.maxOutputTokens, client.model.maxTokens || Infinity);
    const guard = visibleOutputGuard(client, maxTokens);
    const stream = client.llm.stream(client.model, { systemPrompt: request.system,
      messages: [{ role: 'user', content: request.user }], tools: [] },
    { maxTokens, timeoutMs: request.timeoutMs, signal: controller.signal });
    let final, started = false, events = 0, bytes = 0;
    for await (const event of stream) {
      // partial and *_end.content repeat the accumulated answer. Charge the
      // incoming frame and check the complete message once, including metadata.
      const { partial, message: terminal, content, ...frame } = event;
      const size = Buffer.byteLength(JSON.stringify(frame));
      bytes += size;
      if (terminal) bytes += Buffer.byteLength(JSON.stringify(terminal));
      if (++events > 16384 || size > 32768 || bytes > 8 * 1024 * 1024 || guard(event) || final ||
          !['start', 'text_start', 'text_delta', 'text_end', 'thinking_start', 'thinking_delta', 'thinking_end', 'done'].includes(event.type)) throw Error();
      if (event.type === 'start') {
        if (started) throw Error();
        started = true;
      } else if (!started) throw Error();
      const message = terminal ?? partial;
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) throw Error();
      let chars = 0, lines = 0;
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          chars += block.text.length + (lines++ ? 1 : 0);
          if (chars > REFLECTION_SIZE.outputChars) throw Error();
        } else if (block?.type !== 'thinking' || typeof block.thinking !== 'string') throw Error();
      }
      if (event.type === 'done') {
        if (event.reason !== 'stop' || message.stopReason !== 'stop') throw Error();
        final = message;
      }
    }
    if (!final) throw Error();
    const text = final.content.filter((block) => block.type === 'text').map((block) => {
      if (typeof block.text !== 'string') throw Error();
      return block.text;
    }).join('\n');
    const usage = completionUsage(final.usage);
    if (usage && final.usage.cost?.totalFromProvider === true && Number.isFinite(final.usage.cost.total) && final.usage.cost.total >= 0) usage.costUsd = final.usage.cost.total;
    return validateDreamingResult({ text, usage }, maxTokens);
  } catch (error) { throw new Error(completionError(error, env)); }
  finally {
    controller.abort();
    try { await client?.close(); }
    catch (error) { process.stderr.write(completionError(error, env) + '\n'); }
  }
}

export async function main() {
  try {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 65536) throw Error();
      chunks.push(chunk);
    }
    const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const result = await runDreamingCompletion(request);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    if (error?.message) process.stderr.write(completionError(error) + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
