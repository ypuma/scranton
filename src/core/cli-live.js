import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApprovalConflict, approvalExpired, approvalReader, submitApproval } from './agent-control.js';
import { parseAgentIdentity } from './agent/identity.js';
import { validApprovalStep } from './agent/approval.js';
import { quotePathArgument } from './run-summary.js';
import { terminal } from './durable/shared.js';
export const safeTerminal = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufe0e\ufe0f\u2028\u2029]/g, '');

const superseded = Symbol('approval superseded');
class InactiveApproval extends Error {}

export async function pendingApproval(client, workflowId, callId, step, hiveDir) {
  const status = await client.retrieveWorkflow(workflowId).getStatus();
  if (!status) throw new InactiveApproval('Unknown workflow');
  const state = await client.getEvent(workflowId, 'agent_state', { timeoutSeconds: 0 });
  if (state?.phase !== 'waiting_approval' || state.detail?.callId !== callId) throw new InactiveApproval('Tool call is not pending approval');
  const detail = state.detail;
  if (detail.workflowId !== workflowId || !validApprovalStep(detail.step) || step !== undefined && detail.step !== step) throw new InactiveApproval('Tool call is not pending at that step');
  if (detail.repeated && step === undefined) throw new InactiveApproval(`Reused call ID. Review the current approval prompt and include --step ${detail.step}.`);
  if (approvalExpired(detail.deadline)) throw new InactiveApproval(detail.limitedBy === 'agent_timeout' ? 'Agent time limit reached' : 'Approval expired; denied by timeout');
  if (terminal(status.status)) throw new InactiveApproval('Tool call is not pending approval (workflow ended)');
  if (hiveDir) {
    const id = parseAgentIdentity({ workflowId, name: 'scranton.agent.v1' });
    if (!id || !approvalReader(hiveDir)(id.runId, detail)) throw new InactiveApproval('Tool call is not pending approval for this run');
  }
  return detail;
}

const argumentsText = args => JSON.stringify(args ?? {}).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f\ufe00-\ufe0f]/gu,
  c => '\\u{' + c.codePointAt(0).toString(16) + '}');

const accessCanWrite = detail => detail.tool === 'request_access' && detail.args.mode === 'write' && detail.protected !== 'scranton-state';
function showApprovalContext(detail, stderr) {
  if (detail.mcp?.priorUnknown) stderr.write('An earlier call to this MCP tool may have completed. Check the server before approving.\n');
  if (detail.mcp) stderr.write(safeTerminal(`Code Mode · ${detail.mcp.server} · ${detail.mcp.tool}\nThe server receives these arguments. Scranton cannot undo its actions.\n`));
  if (detail.tool === 'write' && detail.args?.replaceUnread === true) stderr.write('This write can replace unread content.\n');
  if (detail.limitedBy === 'agent_timeout') stderr.write('The agent time limit shortens this approval window.\n');
  if (detail.tool === 'request_access') stderr.write(safeTerminal(`Access: ${detail.args.mode} ${detail.args.path}; reason: ${detail.args.reason}${detail.protected ? '; protected: ' + detail.protected : ''}${detail.warning ? '; ' + detail.warning : ''}\n`));
}

export async function promptApproval(detail, { agent, stdin, stderr, signal }) {
  showApprovalContext(detail, stderr);
  stderr.write(safeTerminal(`Approval required: ${agent}; tool: ${detail.tool}\nArguments: ${argumentsText(detail.args)}\nDeadline: ${detail.deadline ?? 'unknown'} (${detail.timeoutSeconds ?? 600}s) ${accessCanWrite(detail) ? '[y=write/r=read/N=deny]' : '[y/N]'} `));
  const rl = createInterface({ input: stdin, terminal: false });
  return new Promise(resolve => {
    let settled = false;
    const finish = (approved, reason) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); rl.close(); stdin.pause?.();
      if (reason) stderr.write(`${reason}\n`);
      resolve(approved);
    };
    const abort = () => finish(null, signal.reason === superseded ? 'Request no longer pending' : 'Run ended');
    const remaining = detail.deadline == null ? 600_000 : Date.parse(detail.deadline) - Date.now();
    const timer = setTimeout(() => finish(false, detail.limitedBy === 'agent_timeout' ? 'Agent time limit reached' : 'Denied (approval timed out)'), Number.isFinite(remaining) ? Math.max(0, Math.min(remaining, 86400 * 1000)) : 0);
    rl.once('line', line => {
      const read = accessCanWrite(detail) && /^r(?:ead)?$/i.test(line.trim());
      const yes = /^y(?:es)?$/i.test(line.trim());
      finish(read ? 'read' : yes);
    });
    rl.once('close', () => finish(false, 'Denied (input closed)'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

// Preserve the print buffer across reconnects. Only retry reads, never
// replay text that was already handed to the renderer.
async function* output(client, workflowId, signal) {
  let offset = 0, failures = 0;
  for (;;) {
    try {
      const options = { fromOffset: offset, pageSize: 128, ...(signal && { onIdle: () => !signal.aborted }) };
      for await (const row of client.readStream(workflowId, 'output', options)) {
        offset = (row.offset ?? offset) + 1;
        failures = 0;
        yield row.value;
      }
      return;
    } catch (error) {
      if (++failures > 3 || client.closed || signal?.aborted) throw error;
      await sleep(50 * failures, undefined, { signal });
    }
  }
}

// Batch replay bursts before displaying them: a marker replaces even the same attempt number.
export async function streamAnswer(client, workflowId, { stdout, agent = workflowId, quiet = false, signal }) {
  const steps = new Map();
  let timer, quietTimer;
  const flush = (remainder = false) => {
    clearTimeout(timer); timer = undefined;
    for (const state of steps.values()) {
      const end = remainder ? state.pending.length : state.pending.lastIndexOf('\n') + 1;
      const text = state.pending.slice(0, end);
      if (!quiet && text) {
        for (const line of safeTerminal(text).split('\n')) if (line) stdout.write(`[${safeTerminal(agent)}] ${line}\n`);
        state.shown = true;
      }
      state.pending = state.pending.slice(end);
    }
  };
  try {
    for await (const value of output(client, workflowId, signal)) {
      if (value.type === 'attempt_start') {
        if (!quiet && steps.get(value.step)?.shown) stdout.write(`[${safeTerminal(agent)}] [previous ${safeTerminal(value.step)} attempt superseded]\n`);
        if (!steps.has(value.step)) flush(true);
        steps.set(value.step, { attempt: value.attempt, pending: '', shown: false });
      } else if (value.type === 'retry_wait') {
        const state = steps.get(value.step);
        if (state && state.attempt === value.attempt) state.pending = '';
        const ms = Date.parse(value.retry?.until) - Date.now();
        if (!quiet && ms > 500) {
          const label = value.retry.reason === 'rate_limit' ? 'Rate limited' : 'Provider temporarily unavailable';
          stdout.write(`[${safeTerminal(agent)}] ${label}. Retrying in ${Math.ceil(ms / 1000)}s.\n`);
        }
      } else if (value.kind === 'text' && !String(value.step).startsWith('compact:')) {
        const state = steps.get(value.step);
        if (state && state.attempt === value.attempt) {
          state.pending += value.delta;
          if (state.pending.length >= 8192) flush(true);
          clearTimeout(quietTimer);
          quietTimer = setTimeout(() => flush(true), 1500);
        }
      }
      timer ??= setTimeout(() => flush(), 30);
    }
  } finally { clearTimeout(timer); clearTimeout(quietTimer); flush(true); }
}

export function startCliLive({ openClient, workflows, stdout, stderr, stdin, scope, hiveDir, quiet = false, pollMs = 100 }) {
  const controller = new AbortController(), jobs = new Map(), seen = new Set();
  let client, active, stopping = false, prompting = Promise.resolve();
  const keyOf = (id, detail) => JSON.stringify([id, detail.step, detail.callId]);
  const retryApproval = async (operation, retries = 2) => {
    for (let attempt = 0; ; attempt++) {
      if (stopping) return;
      try { return await operation(); }
      catch (error) {
        if (error instanceof InactiveApproval || error instanceof ApprovalConflict || attempt >= retries) throw error;
        await sleep(50 * (attempt + 1), undefined, { signal: controller.signal });
      }
    }
  };
  const command = (id, d, approved) => [
    'scranton approve', quotePathArgument(id), quotePathArgument(d.callId),
    '--step', d.step, approved === 'read' ? '--yes --grant read' : approved ? '--yes' : '--no', scope,
  ].map(v => safeTerminal(v ?? '').replace(/[\r\n\t]/g, '')).join(' ').trimEnd();
  const approval = (workflowId, agent, detail) => {
    const key = keyOf(workflowId, detail);
    if (seen.has(key)) return;
    seen.add(key);
    prompting = prompting.then(async () => {
      if (stopping) return;
      let presented = false, answer;
      const check = () => pendingApproval(client, workflowId, detail.callId, detail.step, hiveDir);
      try {
        const current = await retryApproval(check);
        if (stopping) return;
        if (!stdin?.isTTY || !stderr.isTTY) {
          showApprovalContext(current, stderr);
          stderr.write(safeTerminal(`Approval required: ${agent}; ${current.tool}; arguments: ${argumentsText(current.args)}; deadline: ${current.deadline ?? 'unknown'}\n`));
          stderr.write(command(workflowId, current, true) + '\n');
          return;
        }
        const prompt = new AbortController();
        active = { key, workflowId, prompt };
        presented = true;
        const signal = AbortSignal.any([controller.signal, prompt.signal]);
        const approved = await promptApproval(current, { agent, stdin, stderr, signal });
        active = null;
        if (stopping || signal.aborted) return;
        // A transport failure can mean a lost ACK. Recheck the exact step
        // before resending. The first accepted answer owns the durable key.
        answer = approved;
        const confirmed = await retryApproval(async () => {
          const pending = await check();
          if (!stopping) return submitApproval(client, workflowId, { ...pending, ...(approved === 'read' ? { grant: 'read' } : {}) }, Boolean(approved), 'human-cli');
        }, 5);
        if (!stopping && !confirmed) stderr.write('Answer submitted. The recorded decision is unconfirmed. Check the tool result.\n');
        else if (!stopping) stderr.write(approved === 'read' ? 'Read approval sent\n' : approved ? 'Approval sent\n' : 'Denial sent\n');
      } catch (error) {
        active = null;
        if (!presented && !(error instanceof InactiveApproval)) seen.delete(key);
        if (stopping) return;
        stderr.write(`Approval: ${safeTerminal(error.message)}\n`);
        if (answer !== undefined && !(error instanceof InactiveApproval || error instanceof ApprovalConflict) && !approvalExpired(detail.deadline)) {
          stderr.write('Could not confirm your answer. To retry this decision while pending, run\n' + command(workflowId, detail, answer) + '\n');
        }
      }
    });
  };
  const scan = async () => {
    client ??= await openClient();
    const rows = await workflows(client);
    if (active && !rows.some(row => row.workflowId === active.workflowId)) active.prompt.abort(superseded);
    let issue;
    for (const row of rows) {
      const id = row.workflowId, agent = row.agent ?? id;
      if (!jobs.has(id)) jobs.set(id, streamAnswer(client, id, { stdout, agent, quiet, signal: controller.signal }).catch(error => {
        if (!stopping) stderr.write(`Live output: ${safeTerminal(error.message)}\n`);
      }));
      if (stopping) continue;
      const current = active;
      try {
        const state = terminal(row.status) ? null : await client.getEvent(id, 'agent_state', { timeoutSeconds: 0 });
        const detail = state?.phase === 'waiting_approval' ? state.detail : null;
        if (current?.workflowId === id && (!detail || keyOf(id, detail) !== current.key)) current.prompt.abort(superseded);
        if (detail) approval(id, agent, detail);
      } catch (error) { issue ??= error; }
    }
    if (issue) throw issue;
  };
  const done = (async () => {
    let failures = 0;
    while (!stopping) {
      try { await scan(); failures = 0; }
      catch (error) {
        if (!stopping && !failures++) stderr.write(`Live output: ${safeTerminal(error.message)}. Retrying.\n`);
      }
      const delay = failures ? Math.min(2000, pollMs * 2 ** Math.min(failures, 6)) : pollMs;
      await sleep(delay, undefined, { signal: controller.signal }).catch(() => {});
    }
    if (client) await scan().catch(() => {});
  })();
  return { async stop() {
    stopping = true; controller.abort(); await done; await prompting;
    // A cancelled workflow may leave agent_state nonterminal; close the read-only connection too.
    let timer;
    await Promise.race([Promise.all(jobs.values()), new Promise(resolve => { timer = setTimeout(resolve, 250); })]);
    clearTimeout(timer);
    await client?.shutdown(); await Promise.all(jobs.values());
  } };
}
