import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDurableClient } from '../core/durable/index.js';
import { terminal } from '../core/durable/shared.js';
import { agentHiveScopePrefix, agentWorkflowId, inAgentScope, registryAgentPrefix } from '../core/agent/identity.js';
import { validApprovalStep } from '../core/agent/approval.js';
import { errorRecord } from '../core/agent/redaction.js';
import { ApprovalConflict, approvalExpired, approvalReader, runInterrupted, runState, submitApproval } from '../core/agent-control.js';
import { json, readBody } from './control.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
export function createAgentRoutes({ createClient = createDurableClient } = {}) {
  const streams = new Set();
  let closing = false;
  async function open(hive) {
    if (createClient === createDurableClient && !process.env.DBOS_SYSTEM_DATABASE_URL && !process.env.DBOS_DATABASE_URL && !fs.existsSync(path.join(hive, 'dbos.sqlite'))) return null;
    return createClient({ hiveDir: hive });
  }
  async function workflows(client, prefix, scope, filter) {
    if (!client) return [];
    return (await client.listWorkflows(filter)).map(record => inAgentScope(record, prefix, scope)).filter(Boolean);
  }
  async function pending(client, record, openForDecision) {
    if (terminal(record.status)) return null;
    const state = await client.getEvent(record.workflowId, 'agent_state', { timeoutSeconds: 0 });
    if (state?.phase !== 'waiting_approval') return null;
    const detail = state.detail;
    if (!detail || detail.workflowId !== record.workflowId || typeof detail.callId !== 'string' || !validApprovalStep(detail.step)) return null;
    if (!openForDecision(record.runId, detail)) return null;
    const timeoutSeconds = detail.timeoutSeconds ?? 600;
    const deadline = detail.deadline ?? null;
    return { workflowId: record.workflowId, runId: record.runId, instanceId: record.instanceId,
      agent: record.instanceId.replace(/-m\d+$/, ''), callId: detail.callId, tool: detail.tool, args: detail.args,
      ...(detail.mcp && { mcp: detail.mcp }),
      ...(detail.approvalReceiptVersion === 1 && { approvalReceiptVersion: 1 }),
      timeoutSeconds, deadline, ...(detail.limitedBy === 'agent_timeout' && { limitedBy: detail.limitedBy }), step: detail.step, ...(detail.repeated && { repeated: true }),
      ...(detail.tool === 'request_access' ? { protected: detail.protected ?? null, warning: detail.warning ?? null } : {}) };
  }
  return {
    async approvals(req, res, hive, scope) {
      if (!['GET', 'POST'].includes(req.method)) throw fail(404, 'Not found');
      const body = req.method === 'POST' ? await readBody(req) : null;
      if (body && (Object.keys(body).some(key => !['workflowId', 'callId', 'approved', 'grant', 'step'].includes(key)) ||
          body.step !== undefined && !validApprovalStep(body.step) ||
          typeof body.workflowId !== 'string' || typeof body.callId !== 'string' || !body.callId || typeof body.approved !== 'boolean' || body.grant !== undefined && (!body.approved || !['read', 'write'].includes(body.grant)))) throw fail(400, 'Invalid approval');
      const prefix = agentHiveScopePrefix(hive);
      if (body && !inAgentScope({ workflowId: body.workflowId, name: 'scranton.agent.v1' }, prefix, scope)) throw fail(404, 'Approval is not pending');
      const client = await open(hive);
      try {
        const prefixes = scope ? [prefix, registryAgentPrefix(scope.projectId, scope.chatId)] : [prefix];
        const filter = body ? { workflowId: body.workflowId } : { status: 'PENDING', prefixes };
        const records = await workflows(client, prefix, scope, filter);
        const openForDecision = approvalReader(hive);
        if (!body) {
          const approvals = [];
          for (const record of records) {
            const item = await pending(client, record, openForDecision);
            if (item && !approvalExpired(item.deadline)) {
              const { approvalReceiptVersion, ...card } = item;
              approvals.push(card);
            }
          }
          return json(res, 200, { approvals });
        }
        const record = records.find(record => record.workflowId === body.workflowId);
        const item = record && await pending(client, record, openForDecision);
        if (!item || item.callId !== body.callId || body.step !== undefined && body.step !== item.step) throw fail(404, 'Approval is not pending');
        if (item.repeated && body.step === undefined) throw fail(400, 'This call ID was reused. Review the current request and include its step.');
        if (approvalExpired(item.deadline)) throw fail(409, 'Approval has expired');
        if (body.grant !== undefined && (item.tool !== 'request_access' || body.grant === 'write' && item.args?.mode !== 'write')) throw fail(400, 'Invalid access grant');
        try {
          const confirmed = await submitApproval(client, item.workflowId, { ...item, grant: body.grant }, body.approved, 'human-ui');
          return json(res, 202, { ok: true, ...(!confirmed && { confirmed }) });
        } catch (error) {
          if (error instanceof ApprovalConflict) return json(res, 409, { code: 'approval_conflict', recorded: error.recorded });
          throw error;
        }
      } finally { await client?.shutdown(); }
    },
    async stream(req, res, hive, runId, instanceId, scope) {
      try { runId = decodeURIComponent(runId); instanceId = decodeURIComponent(instanceId); }
      catch { throw fail(400, 'Invalid stream identity'); }
      const query = new URL(req.url, 'http://localhost').searchParams;
      const last = req.headers['last-event-id'];
      const raw = last ?? query.get('fromOffset') ?? '0';
      if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw)) || query.getAll('fromOffset').length > 1) throw fail(400, 'Invalid stream offset');
      // Durable offsets are inclusive; Last-Event-ID names the last delivered value.
      const fromOffset = Number(raw) + (last === undefined ? 0 : 1);
      if (!Number.isSafeInteger(fromOffset)) throw fail(400, 'Invalid stream offset');
      const client = await open(hive);
      let ping, shutdown;
      const closeClient = () => shutdown ??= client?.shutdown();
      const controller = new AbortController();
      const stop = () => { controller.abort(); void closeClient(); res.end(); };
      const signal = controller.signal;
      let interrupted = false;
      const write = async text => {
        if (signal.aborted || res.destroyed) return;
        if (!res.write(text)) await new Promise(resolve => {
          const done = () => { res.off('drain', done); signal.removeEventListener('abort', done); resolve(); };
          res.once('drain', done); signal.addEventListener('abort', done, { once: true });
        });
      };
      try {
        if (closing || res.destroyed) return;
        const prefix = agentHiveScopePrefix(hive);
        const match = { runId, instanceId, invocationKey: '' };
        const prefixes = [agentWorkflowId({ hiveDir: hive, ...match })];
        if (scope) prefixes.push(agentWorkflowId({ projectId: scope.projectId, chatId: scope.chatId, ...match }));
        const list = async () => (await workflows(client, prefix, scope, { prefixes }))
          .filter(record => record.runId === runId && record.instanceId === instanceId);
        let records = await list();
        if (closing || res.destroyed) return;
        if (!records.length) throw fail(404, 'Run or agent instance not found');
        streams.add(stop);
        res.once('close', stop);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        ping = setInterval(() => { if (!res.writableNeedDrain) res.write(': ping\n\n'); }, 15000);
        let base = 0, unreadableSince = 0, status = 'SUCCESS';
        const seen = new Set();
        while (!signal.aborted) {
          for (const record of records) {
            if (signal.aborted || seen.has(record.workflowId)) continue;
            const id = record.workflowId;
            seen.add(id);
            let nextCheck = 0;
            const onIdle = () => {
              if (signal.aborted) return false;
              if (Date.now() < nextCheck) return true;
              nextCheck = Date.now() + 100;
              return !runInterrupted(hive, runId);
            };
            // A cursor spans invocations. Seek only as far as the known tail:
            // a live stream can still finish before the requested offset.
            const skip = Math.max(0, fromOffset - base);
            let length = skip ? await client.seekStream(id, 'output', skip) : 0;
            let current = record;
            for await (const { offset, value } of client.readStream(id, 'output', { fromOffset: length, onIdle })) {
              if (signal.aborted) break;
              length = offset + 1;
              // Child-only env was masked at write time. Also mask the server environment.
              if (base + offset >= fromOffset) await write(`id: ${base + offset}\nevent: chunk\ndata: ${JSON.stringify(value.type === 'error' ? errorRecord(value, process.env) : value)}\n\n`);
            }
            if (signal.aborted) break;
            while (!terminal(current?.status)) {
              current = await client.retrieveWorkflow(id).getStatus();
              if (terminal(current?.status)) break;
              if (!current || !onIdle()) { interrupted = true; break; }
              await sleep(25, undefined, { signal });
            }
            base += length;
            if (current?.status !== 'SUCCESS') status = current?.status === 'CANCELLED' ? 'CANCELLED' : 'ERROR';
          }
          if (signal.aborted) break;
          // Sample completion before the final list. The owner can publish
          // another invocation while a previous list is still in flight.
          const state = runState(hive, runId);
          if (state === 'unknown') unreadableSince ||= Date.now();
          else unreadableSince = 0;
          // Retry transient partial reads. A permanently unreadable snapshot
          // cannot certify success or keep a reader open indefinitely.
          if (unreadableSince && Date.now() - unreadableSince > 2000) interrupted = true;
          const active = !interrupted && (state === 'active' || state === 'unknown');
          records = await list();
          if (records.some(row => !seen.has(row.workflowId))) continue;
          if (!active) {
            await write(`event: end\ndata: ${JSON.stringify({ status: interrupted ? 'interrupted' : status })}\n\n`);
            break;
          }
          await sleep(100, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) {
          if (!res.headersSent) throw error;
          res.destroy();
        }
      } finally {
        clearInterval(ping);
        streams.delete(stop);
        res.off('close', stop);
        controller.abort();
        await closeClient();
        if (res.headersSent && !res.destroyed) res.end();
      }
    },
    close() { closing = true; for (const stop of streams) stop(); }
  };
}
