export const validApprovalStep = value => typeof value === 'string' && /^tool:\d+:\d+(?::mcp:\d+)?$/.test(value);

export const approvalKey = (workflowId, { step, callId }) => JSON.stringify([workflowId, step, callId]);
export const approvalReceipt = step => 'tool_verdict:' + step;

export function checkDeadline(deadline, now) {
  if (deadline !== undefined && now >= deadline) throw Object.assign(new Error('Agent timed out'), { name: 'AgentTimeout', agentFailure: 'timeout' });
}

export function createApprovalGate(wf, state, timeoutSeconds, agentDeadline, { approvalOwner, approvalReceiptVersion } = {}) {
  // Rebuild in workflow order on replay, independent of message compaction.
  const asked = new Set();
  return async function waitForApproval(step, call, args, access) {
    const opened = await wf.now();
    const requested = opened + timeoutSeconds * 1000;
    const deadline = agentDeadline === undefined ? requested : Math.min(requested, agentDeadline);
    checkDeadline(agentDeadline, opened);
    const detail = { workflowId: wf.workflowId, ...(approvalOwner && { approvalOwner }),
      ...(approvalReceiptVersion === 1 && { approvalReceiptVersion }), step, tool: call.name, callId: call.id, args, ...(asked.has(call.id) && { repeated: true }),
      timeoutSeconds, deadline: new Date(deadline).toISOString(),
      ...(deadline < requested && { limitedBy: 'agent_timeout', timeoutSeconds: (deadline - opened) / 1000 }) };
    if (call.mcp) detail.mcp = call.mcp;
    asked.add(call.id);
    if (access) {
      detail.args = { path: access.path, mode: access.mode, reason: access.reason };
      detail.protected = access.protected;
      detail.warning = [access.protected && 'Protected path', access.mode === 'write' && 'Outside writes are not covered by undo'].filter(Boolean).join('. ') || null;
    }
    await state('waiting_approval', detail);
    for (;;) {
      const now = await wf.now();
      checkDeadline(agentDeadline, now);
      const remaining = (deadline - now) / 1000;
      if (remaining <= 0) return null;
      const received = await wf.recv('tool_approval', { timeoutSeconds: remaining });
      // A receiver can find a queued answer after a restart. Check the
      // checkpointed receipt time even if a message was already waiting.
      if (agentDeadline !== undefined) {
        const at = await wf.now();
        checkDeadline(agentDeadline, at);
        if (at >= deadline) return null;
      }
      if (!received) return null;
      if (received.workflowId !== wf.workflowId || received.step !== step || received.callId !== call.id || typeof received.approved !== 'boolean') continue;
      if (received.grant !== undefined && (!received.approved || !access || !['read', 'write'].includes(received.grant) || received.grant === 'write' && access.mode !== 'write')) continue;
      if (approvalReceiptVersion === 1) {
        const { callId, approved, grant } = received;
        await wf.setEvent(approvalReceipt(step), { callId, approved, ...(grant && { grant }) });
      }
      return received;
    }
  };
}

export function approveToolCall(runtimeOrClient, workflowId, { step, callId, grant, tool, args }, approved, by) {
  if (!validApprovalStep(step) || typeof callId !== 'string' || !callId || typeof approved !== 'boolean' || typeof by !== 'string') throw new Error('Invalid tool approval');
  if (grant !== undefined && (!approved || tool !== 'request_access' || !['read', 'write'].includes(grant) || grant === 'write' && args?.mode !== 'write')) throw new Error('Invalid access grant');
  return runtimeOrClient.send(workflowId, { workflowId, step, callId, approved, by, ...(grant === undefined ? {} : { grant }) }, 'tool_approval', approvalKey(workflowId, { step, callId }));
}
