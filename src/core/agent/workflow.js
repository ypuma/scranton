import { errorTail } from '../redact.js';
import { errorMessage, errorRecord, failureOf } from './redaction.js';
import { toolDefinitions } from '../tools/index.js';
import { createAccess } from '../access.js';
import { receiveSteering } from './steering.js';
import { checkDeadline } from './approval.js';
import { skippedResult } from './history.js';
import { fileObservations } from '../tools/file-observations.js';
import { createToolDispatcher } from './tool-dispatch.js';
import { messageUsage } from '../usage.js';
import { requestWithRetries } from './provider-retry.js';
import { extractKeyword, KEYWORDS } from '../keywords.js';
import { textOf, isOverflow, requestTokens } from './compaction.js';
import { createCompactionPolicy } from './context-policy.js';

export { describeTool } from './tool-dispatch.js';

function closingInstruction(input) {
  const keywords = input.keywords ?? KEYWORDS[input.agentId] ?? [];
  const ending = keywords.length ? ' End with the applicable status keyword on its own line. Allowed keywords are ' +
    keywords.map(word => '[' + word + ']').join(', ') + '.' : '';
  return '[Scranton runtime] This is your final turn. Reply with text only. No more tools can run. ' +
    'Report completed work and any unfinished or unverified steps. Claim success only when the results support it.' + ending;
}

export async function runAgentWorkflow(wf, input, deps) {
  const signal = deps.controller.signal;
  if (!deps.access && input.accessContext) deps.access = createAccess({ ...input.accessContext, emit: deps.onAccessEvent });
  const errorEnv = deps.errorEnv ?? deps.env ?? process.env;
  const started = await wf.now();
  const sessionId = input.sessionId ?? await wf.randomUUID();
  let history = [...input.messages], last = null, failure = null, turns = 0, contextTokens = null, reportedUsage = false;
  const usage = { input: 0, output: 0, cost: 0 };
  const state = async (phase, detail) => wf.setTimedEvent
    ? wf.setTimedEvent('agent_state', { phase, detail })
    : wf.setEvent('agent_state', { phase, detail, ts: new Date(await wf.now()).toISOString() });
  const append = async (message, turn, observation) => {
    await wf.writeStream('history', { v: 1, type: 'append', message, ...(turn !== undefined && { turn }), ...(observation && { observation }) });
    history.push(message);
  };
  const bounded = input.loopPolicyVersion === 1;
  const agentDeadline = bounded ? (input.timeoutMs ? started + input.timeoutMs : Infinity) : undefined;
  const files = fileObservations(input);
  const dispatch = createToolDispatcher({ wf, input, deps, state, append, errorEnv, agentDeadline, files });
  const account = u => {
    if (u && (!deps.onUsageMissing || u.input || u.output)) {
      reportedUsage = true;
      for (const key of ['input', 'output', 'cost']) usage[key] += u[key];
    }
    if (reportedUsage || !deps.onUsageMissing) deps.onAccountUsage?.({ ...usage });
  };
  const request = async (name, context) => {
    await state('thinking', { step: name });
    const run = async attempt => {
      signal.throwIfAborted();
      await wf.writeStream('output', { type: 'attempt_start', step: name, attempt });
      let seq = 0, pending = [], flushed = Date.now();
      const flush = async () => {
        for (const part of pending) await wf.writeStream('output', { v: 1, step: name, attempt, seq: seq++, ...part });
        pending = []; flushed = Date.now();
      };
      if (deps.beforeRequest) await deps.beforeRequest();
      signal.throwIfAborted();
      try {
        const stream = deps.llm.stream(input.model, context, { signal, reasoning: input.thinking, cacheKey: sessionId,
          ...(input.binding?.llm === 'scripted' && name.startsWith('llm:') && { scriptedTurn: Number(name.split(':')[1]) }) });
        for await (const event of stream) {
          if (event.type === 'start') deps.onLive?.({ type: 'message_start', message: event.partial });
          else if (event.type === 'done' || event.type === 'error') deps.onLive?.({ type: 'message_end',
            discard: event.reason === 'length' || event.type === 'error' && event.reason !== 'aborted' && !signal.aborted,
            message: errorMessage(event.message ?? event.error, errorEnv) });
          else deps.onLive?.({ type: 'message_update', message: event.partial, assistantMessageEvent: event });
          if (event.type === 'error') await wf.writeStream('output', { type: 'error', step: name, attempt,
            message: errorTail((event.message ?? event.error)?.errorMessage ?? (event.message ?? event.error)?.error?.message ?? 'LLM request failed', errorEnv) });
          if (event.type === 'text_delta' || event.type === 'thinking_delta') {
            const kind = event.type === 'text_delta' ? 'text' : 'thinking';
            if (pending.at(-1)?.kind === kind) pending.at(-1).delta += event.delta;
            else pending.push({ kind, delta: event.delta });
            if (Date.now() - flushed >= 100) await flush();
          }
        }
        await flush();
        const result = await stream.result();
        if (result.stopReason === 'error' || result.stopReason === 'aborted') {
          const delta = messageUsage(result);
          const reported = delta?.input || delta?.output || delta?.cost;
          const refused = result.error?.status === 429 && !result.error?.streamError && !result.content?.length;
          throw Object.assign(new Error(result.errorMessage ?? 'LLM request failed'), { transient: result.error?.transient === true,
            ...(input.retryPolicyVersion === 2 && { status: result.error?.status, retryAfterMs: result.error?.retryAfterMs,
              reportedUsage: reported ? delta : null, refused }),
            name: result.error?.code === 'CONTEXT_WINDOW_EXCEEDED' || result.error?.status === 413 ? 'AgentContextWindowExceeded' : 'Error' });
        }
        return result;
      } catch (error) {
        if (!error?.reportedUsage && !error?.refused) await deps.onUsageMissing?.();
        throw error;
      }
    };
    const response = await requestWithRetries({ wf, input, deps, started, state, name, run, account, errorEnv });
    account(messageUsage(response));
    await wf.runStep(async () => {
      if (!name.startsWith('compact:') && response.stopReason !== 'length') await deps.onAssistantMessage?.(textOf(response), response.content.some(b => b.type === 'toolCall'));
      const u = messageUsage(response);
      if (u && (!deps.onUsageMissing || u.input || u.output)) await deps.onUsage?.({ model: response.model ?? input.model.id, usage: u });
      else await deps.onUsageMissing?.();
    }, { name: `${name}:callbacks` });
    return response;
  };
  const startTurn = createCompactionPolicy(input, request, async (next, mode) => {
    history = next;
    const visible = files.compact(mode);
    await wf.writeStream('history', { v: 1, type: 'replace', messages: history,
      ...(visible?.length && { fileReads: visible }),
      ...(input.fileReviewVersion === 2 && mode !== 'retire' && { forgetFileText: true }) });
  }, async step => {
    const message = 'Compaction failed; continuing with original history';
    await state('compaction_failed', { step, message });
    await wf.runStep(async () => {
      try { await deps.onLog?.({ level: 'warn', message }); } catch { /* Diagnostics cannot fail the run. */ }
    }, { name: step + ':warning' });
  });
  const nextTurn = async (turn, closing) => {
    const { reduce, observe, shorter } = startTurn(turn, history);
    if (!closing || input.compactionPolicyVersion !== 1) await reduce();
    const ask = async (label, instruction) => {
      const context = () => ({ systemPrompt: input.systemPrompt, tools: input.definitions,
        messages: instruction ? [...history, { role: 'user', content: instruction }] : history });
      try { return await request(label, context()); }
      catch (error) {
        if (!isOverflow(error) || !await reduce(true)) throw error;
        return request(label + ':compacted', context());
      }
    };
    const report = closing && closingInstruction(input);
    let response = await ask(`llm:${turn}`, report);
    // A syntactically complete call may still be part of a cut-off batch.
    // Retry without that output. Input pressure can now be measured directly.
    if (response.stopReason === 'length') {
      await shorter(response);
      response = await ask(`llm:${turn}:shorter`,
        closing ? report + ' The previous response reached the output limit. Nothing from it was executed. Keep the report shorter.'
          : '[Scranton runtime] Your previous response reached the output limit. Nothing from it was executed. Return a shorter complete response or one smaller tool call.');
      if (response.stopReason === 'length') throw new Error('Model reached the output limit twice. Split the work into smaller steps.');
    }
    observe(response);
    return response;
  };
  try {
    await wf.writeStream('history', { v: 1, type: 'replace', messages: input.messages,
      ...(input.fileReviewVersion === 2 && { fileReviewVersion: 2 }), ...(input.fileReads && { fileReads: input.fileReads }) });
    for (let turn = 0; ; turn++) {
      if (turn >= input.maxTurns) throw new Error('Agent max-turns limit reached');
      if (input.timeoutMs) {
        const now = await wf.now();
        if (bounded) checkDeadline(agentDeadline, now);
        else if (now - started >= input.timeoutMs) throw new Error('Agent timeout exceeded');
      }
      // Check cancellation inside a step, never branch on an ephemeral signal during replay.
      await wf.runStep(() => signal.throwIfAborted(), { name: `check:${turn}` });
      const finalTurn = turn + 1 >= input.maxTurns;
      if (finalTurn) await deps.steering?.seal();
      await receiveSteering(wf, append);
      last = await nextTurn(turn, finalTurn && bounded);
      turns = turn + 1;
      await append(last, turn);
      const calls = last.content.filter(b => b.type === 'toolCall');
      contextTokens = requestTokens(last);
      if (!calls.length) {
        // Older inputs have no final receive position. Preserve replay order.
        if (finalTurn || !input.drainOnFinish) break;
        await deps.steering?.seal();
        if (!await receiveSteering(wf, append)) break;
        deps.steering?.reopen();
        continue;
      }
      if (bounded && finalTurn) {
        for (const call of calls) await append(skippedResult(call, 'the final turn was reserved for reporting'));
        throw new Error('Agent max-turns limit reached. No final-turn tools were executed.');
      }
      await dispatch(calls, turn);
    }
  } catch (error) {
    failure = failureOf(error);
    deps.onLive?.({ type: 'agent_settled', failure: errorRecord(failure, errorEnv) });
    await wf.writeStream('output', { type: 'error', message: errorTail(failure.message, errorEnv) });
  } finally {
    deps.steering?.seal();
    // A cancelled runtime currently refuses checkpoints; terminal status still ends readers.
    try { await state('done', errorRecord(failure, errorEnv)); await wf.closeStream('output'); await wf.closeStream('history'); } catch (error) { if (!failure) throw error; }
  }
  const text = textOf(last);
  return { ok: !failure, text, keyword: failure ? null : extractKeyword(text, input.keywords ?? KEYWORDS[input.agentId] ?? []), usage: reportedUsage || !deps.onUsageMissing ? usage : undefined,
    exitCode: failure ? 1 : 0, durationMs: await wf.now() - started, failure, sessionId, cleanupComplete: true,
    contextTokens, contextWindow: input.model?.contextWindow ?? null, turns };
}

export const definitionsFor = toolDefinitions;
