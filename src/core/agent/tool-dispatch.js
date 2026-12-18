import { createCodeMode } from '../code-mode/workflow.js';
import path from 'node:path';
import { checkDeadline, createApprovalGate } from './approval.js';
import { containsPath } from '../access.js';
import { runTool, ORCHESTRATION_TOOLS } from '../tools/index.js';
import { fileKey, planMutation, reviewTarget } from '../tools/files.js';
import { createReadIndex } from '../tools/read-index.js';
import { fileObservations } from '../tools/file-observations.js';
import { conflict } from '../tools/file-revision.js';
import { prepareTool, toolPolicy } from '../tools/schema.js';
import { clip, oneLine } from '../util.js';
import { nodeTestResults, qaAdvice, qaTestResults } from './suite-results.js';
import { skippedResult, unknownResult } from './history.js';
import { errorRecord, failureOf } from './redaction.js';

export function describeTool(tool, args, root) {
  if (tool === 'codemode') return { tool, activity: 'Running Code Mode', detail: 'MCP · JavaScript', targetFile: null, command: null };
  const raw = String(args?.path ?? args?.file_path ?? args?.filePath ?? args?.file ?? '');
  const relative = root && path.isAbsolute(raw) ? path.relative(root, raw) : raw;
  const file = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : raw;
  const command = oneLine(String(args?.command ?? args?.cmd ?? args?.script ?? ''));
  const pattern = oneLine(String(args?.pattern ?? args?.query ?? args?.glob ?? args?.regex ?? ''));
  if (ORCHESTRATION_TOOLS.includes(tool)) {
    const detail = tool === 'delegate' ? clip((Array.isArray(args?.tasks) ? args.tasks : []).map(t => [t?.agent, t?.milestone].filter(Boolean).join('-')).join(', '), 140)
      : tool === 'milestone_finish' ? clip(`${args?.milestone ?? ''} ${args?.status ?? ''}`, 140) : tool === 'ask_human' ? clip(String(args?.question ?? ''), 140) : '';
    const activity = { plan_set: 'Publishing the plan', delegate: `Delegating ${detail}`, milestone_finish: `Finishing ${detail}`, ask_human: 'Asking a human', team_status: 'Checking the team status' }[tool];
    return { tool, activity: clip(activity, 80), detail, targetFile: null, command: null };
  }
  const verbs = { read: 'Reading', write: 'Writing', edit: 'Editing', ls: 'Listing' };
  if (Object.hasOwn(verbs, tool)) return { tool, activity: `${verbs[tool]} ${file || (tool === 'ls' ? '.' : 'a file')}`, detail: file || (tool === 'ls' ? '.' : ''), targetFile: file || null, command: null };
  if (tool === 'agent_chat') return { tool, activity: 'Sending agent chat', detail: oneLine(args?.to), targetFile: null, command: null };
  if (['bash', 'powershell'].includes(tool)) return { tool, activity: `Running ${clip(command, 60) || 'a command'}`, detail: command, command: command || null, targetFile: null };
  return { tool, activity: tool === 'grep' ? (pattern ? `Searching for ${clip(pattern, 40)}` : 'Searching...') : tool === 'find' ? (pattern ? `Finding ${clip(pattern, 40)}` : 'Finding files...') : `Using ${tool}`, detail: pattern || file || command, targetFile: null, command: null };
}

async function authorize(wf, waitForApproval, input, deps, name, call, paths, files) {
  let args;
  try { args = prepareTool(call.name, call.arguments, input.allow); }
  catch (error) { return { error: error.message }; }
  const accessRequest = call.name === 'request_access' ? await wf.runStep(() => {
    try { return deps.access.prepare(args, { root: input.cwd, writable: input.writable, instanceId: input.instanceId, agent: input.agentId }); }
    catch (error) { return { error: error.message }; }
  }, { name: `${name}:access` }) : null;
  if (accessRequest?.error) return { args, error: accessRequest.error };
  const ask = accessRequest ? accessRequest.ask : (input.permissions ?? 'ask') === 'ask' && input.approvals?.tools.includes(call.name);
  // Older workflow inputs retain their original checkpoint order.
  let review;
  if (ask && [1, 2].includes(input.fileReviewVersion) && toolPolicy(call.name) === 'guarded') {
    const canRead = input.allow.includes('read') && !input.approvals.tools.includes('read');
    const target = await wf.runStep(() => reviewTarget(call.name, args, {
      ...paths(), ...files, canRead, signal: deps.controller.signal,
    }), { name: name + ':review' });
    if (target.error) return { args, error: target.error, reason: target.conflict ? 'conflict' : 'invalid' };
    review = target;
  }
  const reply = ask ? await waitForApproval(name, call, args, accessRequest) : null;
  if (ask && !accessRequest && !reply?.approved) {
    return { args, reason: reply ? 'denied' : 'expired', error: reply ? 'Tool approval denied by the human. Do not retry without permission.'
      : 'Tool approval denied (timed out). No action was taken.' };
  }
  return { args, accessRequest, reply, review };
}

export function createToolDispatcher({ wf, input, deps, state, append, errorEnv, agentDeadline, files = fileObservations(input) }) {
  const { signal } = deps.controller;
  const waitForApproval = createApprovalGate(wf, state, input.approvals?.timeoutSeconds ?? 600, agentDeadline, input);
  const codeMode = deps.mcpClient && createCodeMode({ wf, deps, waitForApproval, state });
  const paths = () => ({
    root: input.cwd, extraRoots: deps.access?.roots().map(g => input.writable ? g : { ...g, mode: 'read' }),
    protectedRoots: deps.access?.protectedRoots, home: deps.access?.home,
  });
  const readIndex = Array.isArray(input.allow) && input.allow.includes('read') && !input.allow.some(tool => tool === 'write' || tool === 'edit')
    ? createReadIndex() : null;
  let shellRequests = 0;
  async function dispatchOne(call, name, slot, failedFiles, batch) {
    // Record a veto inside the step. A replay must distinguish it from a
    // crash during the tool without relying on process-local flags.
    const veto = (cause, announced) => ({
      blocked: errorRecord(failureOf(cause), errorEnv), announced,
      isError: true, content: skippedResult(call, 'the run stopped before launch').content,
    });
    const check = async (gate, announced = false) => {
      try {
        signal.throwIfAborted();
        if (Number.isFinite(agentDeadline)) checkDeadline(agentDeadline, Date.now());
        if (gate) await gate.call(deps);
        if (gate && Number.isFinite(agentDeadline)) checkDeadline(agentDeadline, Date.now());
        signal.throwIfAborted();
        return null;
      } catch (cause) { return veto(cause, announced); }
    };
    const stop = ({ blocked }) => { throw Object.assign(new Error(blocked.message), { agentFailure: blocked.kind }); };
    if (deps.beforeTool) {
      const refusal = await wf.runStep(() => check(deps.beforeTool), { name: `${name}:budget` });
      if (refusal) stop(refusal);
    }
    const { error, args, accessRequest, reply, reason, review } = await authorize(wf, waitForApproval, input, deps, name, call, paths, batch);
    await state('tool_call', { tool: call.name, callId: call.id, step: name });
    const policy = toolPolicy(call.name);
    const context = () => ({
      ...paths(), allow: input.allow, readIndex, signal, env: deps.env, ...review, ...batch,
      requestAccess: () => deps.access.decide(accessRequest, reply),
      onWrite: file => { if (!containsPath(input.cwd, file)) return deps.onAccessEvent?.('outside_write', { instanceId: input.instanceId, path: file }); },
      spawn: deps.spawn, shells: deps.shells ?? deps.sandbox?.shells, chat: deps.chat, orchestrate: deps.orchestrate,
    });
    const start = async () => {
      const refusal = await check(deps.beforeTool);
      if (refusal) return refusal;
      return check(async () => {
        deps.onLive?.({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: args ?? {} });
        const description = describeTool(call.name, args, input.cwd);
        await deps.onTool?.(error ? { ...description, activity: 'Tool request rejected', rejected: true } : description, name);
      }, true);
    };
    const intent = !error && policy === 'guarded' ? await wf.runStep(async () => {
      const refusal = await start();
      return refusal ?? planMutation(call.name, args, context());
    }, { name: `${name}:prepare` }) : null;
    // At-most-once work without a committed outcome remains uncertain.
    slot.entered = !error && !intent?.error && !intent?.blocked;
    let result = !error && policy === 'composite' && codeMode
      ? await codeMode({ call, args, name, start, check })
      : intent?.blocked ? intent : await wf.runStep(async () => {
      if (!intent) {
        const refusal = await start();
        if (refusal) return refusal;
      }
      if (intent?.conflict || reason === 'conflict') return { ...conflict(error ?? intent.error), durationMs: 0 };
      if (error || intent?.error) return { content: error ?? intent.error, isError: true, durationMs: 0 };
      if (intent) {
        const refusal = await check(deps.beforeMutation, true);
        if (refusal) return refusal;
      }
      signal.throwIfAborted();
      // Store execution time with the result. Approval, queueing and downtime on replay do not count.
      const started = performance.now();
      const completed = await runTool(call.name, args, { ...context(), mutationIntent: intent });
      return { ...completed, durationMs: Math.round(performance.now() - started) };
    }, { name, atMostOnce: !error && policy === 'at-most-once' });
    const interrupted = result?.status === 'interrupted';
    if (interrupted) result = { content: 'Command interrupted; its outcome is unknown. Do not automatically repeat it.', isError: true };
    const observation = batch.observe(call.name, result);
    if (failedFiles && policy === 'guarded') {
      const file = typeof call.arguments?.path === 'string' ? fileKey(path.resolve(input.cwd, call.arguments.path)) : name;
      if (result.isError) failedFiles.add(file);
      else failedFiles.delete(file);
    }
    const shell = !result.blocked && (call.name === 'bash' || call.name === 'powershell');
    const staleAfter = shell && Number.isInteger(result.details?.exitCode) && failedFiles?.size;
    const exitCode = result.details?.exitCode;
    const summary = shell && !staleAfter && (input.numberShellRequests
      ? qaTestResults(result.content, result.details?.truncated, !Number.isInteger(exitCode) || result.details?.timedOut)
      : Number.isInteger(exitCode) && nodeTestResults(result.content));
    const guidance = input.qaAdviceVersion === 1 && summary ? qaAdvice(summary, result.details?.truncated) : '';
    const prefix = shell && input.numberShellRequests ? '[shell #' + (++shellRequests) + ']\n' : '';
    const note = staleAfter ? '[An earlier file change failed. This command ran without that change.]\n' : '';
    const bom = batch.coverage && result.details?.observed?.bom ? '[File starts with a UTF-8 byte order mark, omitted below.]\n' : '';
    const content = prefix || note || bom ? prefix + guidance + note + bom + result.content : result.content;
    // Commit the body result before notifying observers. An observer can fail or cancel the workflow.
    slot.submitted = true;
    await append({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError: !!result.isError }, undefined, observation);
    if (call.name === 'request_access' && result.details?.decision === 'granted') await deps.access.observe('access_decision', result.details);
    if (result.blocked && !result.announced) stop(result);
    const hold = await wf.runStep(async () => {
      deps.onLive?.({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, isError: !!result.isError, result: result.isError ? errorRecord(result, errorEnv) : result });
      const rejected = result.blocked ? 'skipped' : error ? reason ?? 'invalid'
        : result.details?.decision === 'denied' ? result.details.by === 'timeout' ? 'expired' : 'denied'
          : result.details?.conflict ? 'conflict' : result.details?.timedOut ? 'timeout' : null;
      const uncertain = interrupted || result.details?.conflict === true || result.details?.ack?.delivery === 'unknown'
        || result.details?.terminationUnknown === true || (signal.aborted && Boolean(result.isError) && !rejected);
      await deps.onToolEnd?.({ tool: call.name, isError: !!result.isError, uncertain,
        ...(rejected && { reason: rejected }), ...(staleAfter && { staleAfter }),
        ...(result.details?.truncated && { truncated: true }),
        ...(Number.isInteger(exitCode) ? { exitCode } : {}), ...summary }, name, result.durationMs);
      // Persist the decision. Replay must not branch on today's abort signal.
      return uncertain || rejected === 'timeout';
    }, { name: `${name}:end` });
    if (result.blocked) stop(result);
    return hold;
  }

  return async (calls, turn) => {
    let inspect = false;
    const batch = files.batch();
    const failedFiles = input.loopPolicyVersion === 1 ? new Set() : null;
    for (const [index, call] of calls.entries()) {
      if (inspect && toolPolicy(call.name) !== 'pure') {
        await append(skippedResult(call, 'an earlier call encountered a file conflict, timed out or has an uncertain outcome'));
        continue;
      }
      const slot = {};
      try {
        const hold = await dispatchOne(call, `tool:${turn}:${index}`, slot, failedFiles, batch);
        if (hold) inspect = true;
      } catch (error) {
        if (!slot.submitted) await append(slot.entered ? unknownResult(call) : skippedResult(call));
        for (const rest of calls.slice(index + 1)) await append(skippedResult(rest));
        throw error;
      }
    }
  };
}
