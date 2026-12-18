import { errorText } from '../redact.js';

// Project diagnostics only; assistant content and durable checkpoints stay intact.
export function errorMessage(message, env) {
  if (!message || typeof message !== 'object') return errorText(message, env);
  return { ...message,
    ...(message.errorMessage !== undefined ? { errorMessage: errorText(message.errorMessage, env) } : {}),
    ...(message.error ? { error: errorRecord(message.error, env) } : {}) };
}

export function errorRecord(value, env) {
  if (typeof value === 'string') return errorText(value, env);
  if (Array.isArray(value)) return value.map(item => errorRecord(item, env));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, errorRecord(item, env)]));
}

export function failureOf(error) {
  if (error?.name === 'AgentTimeout') return { kind: 'timeout', message: 'Agent timed out' };
  const kind = error?.agentFailure ?? /^ScriptedAgentFailure:(exit|stop_reason|no_message|agent)$/.exec(error?.name)?.[1];
  return { kind: typeof kind === 'string' ? kind : 'agent', message: String(error?.message ?? error) };
}
