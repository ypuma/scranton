import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function canonicalHive(hiveDir) {
  const absolute = path.resolve(hiveDir);
  try { return fs.realpathSync.native(absolute); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(canonicalHive(parent), path.basename(absolute));
  }
}

export function agentHiveScopePrefix(hiveDir) {
  let canonical = canonicalHive(hiveDir);
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  const hash = createHash('sha256').update(canonical).digest('hex');
  return `scr:single/hive-${hash}/`;
}

export function registryAgentPrefix(projectId, chatId) {
  return `scr:${[projectId ?? 'single', chatId ?? 'hive'].map(v => encodeURIComponent(String(v))).join('/')}/`;
}

export function agentWorkflowId({ projectId, chatId, hiveDir, hive, runId = 'single', instanceId = 'agent', invocationKey = 'default' } = {}) {
  const directory = hive?.dir ?? hiveDir;
  const prefix = projectId !== undefined && chatId !== undefined || !directory
    ? registryAgentPrefix(projectId, chatId)
    : agentHiveScopePrefix(directory);
  return prefix + [runId, instanceId, invocationKey].map(v => encodeURIComponent(String(v))).join('/');
}

export function parseAgentIdentity(record) {
  if (record.name !== 'scranton.agent.v1' || !record.workflowId.startsWith('scr:')) return null;
  try {
    const parts = record.workflowId.slice(4).split('/').map(decodeURIComponent);
    return parts.length === 5 ? { projectId: parts[0], chatId: parts[1], runId: parts[2], instanceId: parts[3] } : null;
  } catch { return null; }
}

export function inAgentScope(record, prefix, scope) {
  const ids = parseAgentIdentity(record);
  const local = record.workflowId.startsWith(prefix);
  const scoped = scope && ids?.projectId === scope.projectId && ids?.chatId === scope.chatId;
  return ids && (local || scoped) ? { ...record, ...ids } : null;
}
