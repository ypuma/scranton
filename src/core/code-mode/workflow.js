import { createHash } from 'node:crypto';
import { codeOptions, formatResult } from './options.js';
import { createScript } from './runner.js';

function unfinished(group, uncertain = false) {
  return group.filter(item => item.id).map(item => ({ step: item.step, tool: item.name, isError: true,
    ...(item.reason ? { reason: item.reason } : uncertain ? { uncertain: true } : { reason: 'skipped' }) }));
}

const continuationLost = () => ({ error: 'Script continuation lost. Pending calls were not sent. Check earlier results before retrying.' });
const ended = (error, signal) => signal.aborted
  ? { error: 'Code Mode cancelled or timed out', timedOut: signal.reason?.name === 'TimeoutError' }
  : { error: error.message || 'Code Mode failed' };

function validateFrame(frame, client) {
  if (!frame.calls) return frame;
  return { calls: frame.calls.map(({ name, args }) => {
    try {
      const { automatic, server, tool } = client.prepare(name, args);
      return { name, args, automatic, server, tool };
    } catch (error) {
      return { error: error.message.slice(0, 512) };
    }
  }) };
}

// Each step commits just the next requests or the final output. The live interpreter and
// raw server responses never enter the journal. Lost continuations stop instead of replaying JS.
export function createCodeMode({ wf, deps, waitForApproval, state }) {
  const { signal } = deps.controller;
  const client = deps.mcpClient;
  let values = [];
  // Rebuilt from step receipts on replay. A new model turn must not silently
  // repeat a tool whose previous remote outcome we could not establish.
  const unknownTools = new Set();

  return async function execute({ call, args, name, start, check }) {
    const options = codeOptions(args);
    let worker, ordinal = 0, durationMs = 0;
    async function step(key, body, effects = false) {
      const remaining = options.timeoutMs - durationMs;
      const frame = await wf.runStep(async () => {
        if (remaining <= 0) return { error: 'Code Mode timed out', timedOut: true };
        if (effects && remaining < 100) return { error: 'Too little time left to send an MCP request', timedOut: true };
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
        const started = performance.now();
        const data = await body(deadline);
        const elapsed = Math.ceil(performance.now() - started);
        if (typeof data.output === 'string') {
          const changed = data.values && JSON.stringify(data.values) !== JSON.stringify(values);
          return { result: formatResult(data, options), elapsed, ...(changed && { values: data.values }),
            ...(data.results && { results: data.results }) };
        }
        return { ...data, elapsed };
      }, { name: key, atMostOnce: effects });
      if (frame.status === 'interrupted') return { error: 'Execution interrupted. No calls were reissued.', uncertain: true };
      durationMs += frame.elapsed ?? 0;
      return frame;
    }
    const resume = async (replies, deadline) => {
      try { return validateFrame(await worker.advance(replies, deadline), client); }
      catch (error) { return ended(error, deadline); }
    };

    async function authorize(request) {
      const step = name + ':mcp:' + ordinal++;
      if (request.error) return { ...request, step };
      const { server, tool, args, automatic } = request;
      const id = 'mcp-' + createHash('sha256').update(JSON.stringify([step, call.id, server, tool, args])).digest('hex').slice(0, 24);
      const priorUnknown = unknownTools.has(request.name);
      const item = { id, name: request.name, mcp: { server, tool, parent: call.id, ...(priorUnknown && { priorUnknown }) } };
      if (!automatic || priorUnknown) {
        const reply = await waitForApproval(step, item, args);
        if (!reply?.approved) return { ...request, id, step, reason: reply ? 'denied' : 'expired',
          error: reply ? 'MCP approval denied. Do not retry without permission.' : 'MCP approval expired. Nothing was sent.' };
      }
      return { ...request, id, step };
    }

    async function announce(group) {
      if (!worker) return continuationLost();
      // Goal mode records each announcement as pending until its receipt. Check older effects first.
      const veto = await check(deps.beforeTool, true);
      if (veto) return veto;
      const announced = [];
      for (const item of group) {
        if (!item.id) continue;
        const label = item.server + ' · ' + item.tool;
        const blocked = await check(async () => {
          await deps.onTool?.({ tool: item.name, activity: 'MCP · ' + label, detail: label, rejected: !!item.error, parentStep: name }, item.step);
          announced.push(item);
        }, true);
        if (blocked) return { ...blocked, results: unfinished(announced) };
      }
      return null;
    }

    async function perform(group, deadline) {
      if (!worker) return { ...continuationLost(), results: unfinished(group) };
      const ready = group.map(item => {
        if (item.error) return item;
        try {
          const prepared = client.prepare(item.name, item.args);
          if (prepared.tool !== item.tool || prepared.server !== item.server || prepared.automatic !== item.automatic) throw new Error('MCP tool changed');
          return { ...item, invoke: prepared.invoke };
        } catch { return { ...item, error: 'MCP catalog changed before execution', reason: 'invalid' }; }
      });
      const blocked = await check(deps.beforeMutation, true);
      if (blocked || deadline.aborted) return { ...(blocked ?? ended(deadline.reason, deadline)), results: unfinished(ready) };
      const results = [];
      const replies = await Promise.all(ready.map(async item => {
        const record = { step: item.step, tool: item.name };
        if (item.id) results.push(record);
        if (item.error) {
          Object.assign(record, { reason: item.reason, isError: true, durationMs: 0 });
          return { error: item.error };
        }
        const start = performance.now();
        try {
          const result = await item.invoke(deadline);
          record.isError = !!result.isError;
          return { result };
        } catch (error) {
          if (error.notSent || error.rejected) {
            Object.assign(record, { isError: true, reason: error.notSent ? 'skipped' : 'denied' });
            return { error: error.notSent ? 'MCP request not sent. ' + error.message : 'MCP server rejected the request (HTTP ' + error.status + ').' };
          }
          if ([-32600, -32601, -32602].includes(error.rpcCode)) {
            Object.assign(record, { isError: true, reason: 'invalid' });
            return { error: 'MCP request rejected (' + error.rpcCode + '). Check the tool and arguments.' };
          }
          Object.assign(record, { isError: true, uncertain: true });
          return { error: 'MCP outcome unknown' };
        } finally { record.durationMs = Math.round(performance.now() - start); }
      }));
      if (results.some(r => r.uncertain)) return { results, error: 'Lost an MCP response. The operation may have completed.', uncertain: true };
      return { ...await resume(replies, deadline), results };
    }

    try {
      let frame = await step(name + ':script', async deadline => {
        const blocked = await start();
        if (blocked) return blocked;
        try {
          const catalog = await client.discover(deadline);
          if (!catalog.tools.length && catalog.errors.length) return { error: catalog.errors.join('\n') };
          worker = createScript({ code: options.code, values, catalog });
          return await resume([], deadline);
        } catch (error) { return ended(error, deadline); }
      });
      while (frame.calls) {
        if (ordinal + frame.calls.length > 32) return { ...formatResult({ error: 'MCP call limit exceeded' }, options), durationMs };
        const group = [];
        for (const request of frame.calls) group.push(await authorize(request));
        await state('tool_call', { tool: call.name, callId: call.id, step: name });
        const key = group[0].step;
        const refusal = await wf.runStep(() => announce(group), { name: key + ':announce' });
        frame = refusal ?? await step(key, deadline => perform(group, deadline), group.some(item => !item.error));
        if (!refusal && !frame.results) frame.results = unfinished(group, frame.uncertain);
        if (frame.results?.length) {
          for (const result of frame.results) if (result.uncertain) unknownTools.add(result.tool);
          await wf.runStep(async () => {
            for (const { step, durationMs, ...result } of frame.results) await deps.onToolEnd?.(result, step, durationMs);
            return null;
          }, { name: key + ':end' });
        }
      }
      if (frame.blocked) return frame;
      if (frame.values && !frame.error) values = frame.values;
      return { ...(frame.result ?? formatResult(frame, options)), durationMs };
    } finally { await worker?.close(); }
  };
}
