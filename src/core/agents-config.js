import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AGENT_IDS, ASSISTANT_ID, BUILTIN_AGENT_IDS } from './state.js';
import { KEYWORDS } from './keywords.js';
import { THINKING_LEVELS } from './llm/reasoning.js';
import { writeFileAtomicSync } from './util.js';
import { ROLE_NAMES, ROLE_TITLES, roleInSentence } from './workflow.js';

const reports = `${roleInSentence('dwight', ROLE_NAMES.dwight, true)} reports the milestone as complete.`;
export const GATE_INSTRUCTIONS = {
  oscar: `${reports} Review the changes for correctness, edge cases, error handling, regressions, maintainability, and test coverage; do not create or modify files in the project.`,
  hank: `${reports} Audit the changes for security vulnerabilities, including input validation, authorization, secret exposure, injection, and unsafe file or process operations; do not create or modify files in the project.`,
  angela: `${reports} Verify every acceptance criterion independently; do not create or modify files in the project.`
};
export const BUILTIN_ROLES = [...AGENT_IDS.map((id, i) => ({ id, name: ROLE_NAMES[id], title: ROLE_TITLES[id], kind: i === 0 ? 'planner' : i === 1 ? 'developer' : 'gate', builtin: true, keywords: KEYWORDS[id], ...(i > 1 ? { passKeyword: KEYWORDS[id][0], failKeyword: KEYWORDS[id][1], instruction: GATE_INSTRUCTIONS[id] } : {}) })),
  { id: ASSISTANT_ID, name: ROLE_NAMES[ASSISTANT_ID], title: ROLE_TITLES[ASSISTANT_ID], kind: 'assistant', builtin: true, keywords: KEYWORDS[ASSISTANT_ID] }];
const reserved = new Set([...BUILTIN_AGENT_IDS, ...'human runs sessions prompts isolation control events state plan run orchestrator system default agents models auth providers hitl chat'.split(' ')]);
const device = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
export function validateAgentId(id, custom = false) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9]{1,19}$/.test(id) || device.test(id) || (custom && reserved.has(id))) fail(400, 'Invalid or reserved agent ID');
  return id;
}
function text(value, max, label) {
  if (typeof value !== 'string' || value.length > max) fail(400, `Invalid ${label}`);
  const clean = (label === 'instruction' ? value.replace(/\r\n/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, '') : value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '')).trim();
  if (!clean) fail(400, `Invalid ${label}`);
  return clean;
}
function validateEntry(id, input, entries) {
  validateAgentId(id, !BUILTIN_AGENT_IDS.includes(id));
  if (!object(input)) fail(400, 'Expected agent object');
  if (Object.hasOwn(input, 'extraArgs')) fail(400, `agents.${id}.extraArgs is no longer supported; remove Pi CLI arguments and configure tools/provider/model directly.`);
  const builtin = BUILTIN_AGENT_IDS.includes(id);
  const allowed = builtin ? ['model', 'thinking', ...(GATE_INSTRUCTIONS[id] ? ['instruction'] : [])] : ['id', 'name', 'title', 'passKeyword', 'failKeyword', 'tools', 'instruction', 'model', 'thinking'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) fail(400, 'Unexpected or immutable agent field');
  const out = {};
  if (!builtin) {
    if (input.id !== undefined && input.id !== id) fail(400, 'Agent ID mismatch');
    out.id = id;
    out.name = text(input.name, 40, 'name'); out.title = text(input.title, 60, 'title');
    const used = new Set(['BLOCKED', ...Object.values(KEYWORDS).flat(), ...Object.entries(entries).filter(([key]) => key !== id).flatMap(([, a]) => [a.passKeyword, a.failKeyword])]);
    for (const [field, suffix] of [['passKeyword', 'PASSED'], ['failKeyword', 'FAILED']]) {
      const keyword = input[field] ?? `${id.toUpperCase()}_${suffix}`;
      if (typeof keyword !== 'string' || !/^[A-Z][A-Z0-9_]{2,39}$/.test(keyword) || used.has(keyword)) fail(400, `Invalid or colliding ${field}`);
      out[field] = keyword; used.add(keyword);
    }
    const tools = input.tools === undefined ? ['read', 'grep', 'find', 'ls', 'bash'] : input.tools;
    if (!Array.isArray(tools) || !tools.length || tools.some((t) => !['read', 'grep', 'find', 'ls', 'bash'].includes(t))) fail(400, 'Invalid read-only tools');
    out.tools = [...new Set(tools)];
  }
  if (input.instruction != null) out.instruction = text(input.instruction, 1000, 'instruction');
  else if (!builtin) fail(400, 'Custom agents require an instruction');
  if (input.model != null) {
    if (!object(input.model) || Object.keys(input.model).some((k) => !['provider', 'model'].includes(k))) fail(400, 'Invalid model');
    out.model = { provider: text(input.model.provider, 256, 'provider'), model: text(input.model.model, 256, 'model') };
    if (/\s/.test(out.model.provider + out.model.model)) fail(400, 'Invalid model identifiers');
  } else out.model = null;
  if (input.thinking != null && !THINKING_LEVELS.includes(input.thinking)) fail(400, 'Invalid thinking level');
  out.thinking = input.thinking ?? null;
  return out;
}
function readDocument(settingsDir) {
  const file = path.join(settingsDir, 'agents.json');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT') return { data: { v: 1, agents: {} } };
    return { warning: 'agents.json could not be read or parsed; no settings loaded' };
  }
  if (!object(data) || data.v !== 1 || !object(data.agents)) return { warning: 'agents.json has an invalid schema; no settings loaded' };
  return { data };
}
function validated(data) {
  const agents = {}, warnings = [];
  let customCount = 0;
  for (const [id, value] of Object.entries(data.agents)) {
    try {
      if (!BUILTIN_AGENT_IDS.includes(id) && customCount >= 12) fail(409, 'At most 12 custom agents are allowed');
      const entry = validateEntry(id, value, agents);
      Object.defineProperty(agents, id, { value: entry, enumerable: true, configurable: true, writable: true });
      if (!BUILTIN_AGENT_IDS.includes(id)) customCount++;
    } catch (err) { warnings.push(`agents.json: skipped ${JSON.stringify(id)}: ${err.message}`); }
  }
  return { v: 1, agents, warnings };
}
export function loadAgentsConfig(settingsDir, preview) {
  const { data, warning } = preview === undefined ? readDocument(settingsDir) : { data: preview };
  return data ? validated(data) : { v: 1, agents: {}, warnings: [warning] };
}

// Preserve skipped definitions for repair. Replacing just the requested row must
// never silently activate a different one (e.g. by freeing a keyword or slot).
function editableStore(settingsDir) {
  const { data } = readDocument(settingsDir);
  if (!data) fail(409, 'Repair agents.json before saving. Existing settings have been preserved.');
  const { agents, warnings } = validated(data);
  function write(id, entry, preview) {
    if (entry) {
      if (!Object.hasOwn(agents, id)) delete data.agents[id];
      data.agents[id] = agents[id] = entry;
    } else {
      delete data.agents[id];
      delete agents[id];
    }
    if (warnings.length) {
      const next = Object.keys(validated(data).agents);
      if (next.length !== Object.keys(agents).length || next.some((key) => !Object.hasOwn(agents, key))) {
        fail(409, 'Repair skipped entries in agents.json first. This change would activate a different agent.');
      }
    }
    preview?.(data);
    writeFileAtomicSync(path.join(settingsDir, 'agents.json'), JSON.stringify(data, null, 2) + '\n');
  }
  return { agents, write, skipped: id => Object.hasOwn(data.agents, id) && !Object.hasOwn(agents, id) };
}

// An old prompt must not become the system instructions of a new definition.
// Quarantine it before publishing the settings and restore it if the write fails.
function detachPrompt(config, id, save, keepBackup) {
  const file = path.join(config.promptsDir, `${id}.md`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return save();
  if (!stat.isFile()) fail(409, `Repair prompts/${id}.md before changing this gate.`);
  const backup = `${file}.${randomUUID()}.bak`;
  fs.renameSync(file, backup);
  try { save(); }
  catch (err) {
    fs.renameSync(backup, file);
    throw err;
  }
  if (!keepBackup) fs.rmSync(backup, { force: true });
}

export function saveAgent(config, id, patch, { create = false, preview } = {}) {
  validateAgentId(id, create);
  const store = editableStore(config.settingsDir), builtin = BUILTIN_AGENT_IDS.includes(id);
  if (create && (builtin || Object.hasOwn(store.agents, id))) fail(409, 'Agent already exists');
  if (!create && !builtin && !Object.hasOwn(store.agents, id)) fail(404, 'Unknown agent');
  if (!object(patch)) fail(400, 'Expected agent object');
  if (!create && Object.hasOwn(patch, 'id')) fail(400, 'Agent ID is immutable');
  if (builtin && store.skipped(id)) fail(409, `Repair the skipped ${id} entry in agents.json before editing it.`);
  const candidate = { ...(Object.hasOwn(store.agents, id) ? store.agents[id] : {}), ...patch };
  const entry = validateEntry(id, candidate, store.agents);
  if (create && Object.keys(store.agents).filter((key) => !BUILTIN_AGENT_IDS.includes(key)).length >= 12) fail(409, 'At most 12 custom agents are allowed');
  for (const field of ['model', 'thinking']) if (Object.hasOwn(patch, field) && config.agents[id]?.[`${field}Setting`]?.pinned) fail(409, `${field} is pinned by configuration`);
  if (Object.hasOwn(patch, 'tools') && config.agents[id]?.toolsPinned) fail(409, 'Tools are pinned by configuration');
  const save = () => store.write(id, entry, preview);
  if (create) detachPrompt(config, id, save, true);
  else save();
  return entry;
}
export function deleteAgent(config, id) {
  validateAgentId(id);
  if (BUILTIN_AGENT_IDS.includes(id)) fail(400, 'Built-in agents cannot be deleted');
  const store = editableStore(config.settingsDir);
  if (!Object.hasOwn(store.agents, id)) fail(404, 'Unknown agent');
  detachPrompt(config, id, () => store.write(id), false);
}
export function roleDefinitions(store) {
  return [...BUILTIN_ROLES.map((r) => ({ ...r, ...(store.agents[r.id]?.instruction ? { instruction: store.agents[r.id].instruction } : {}) })), ...Object.entries(store.agents).filter(([id]) => !BUILTIN_AGENT_IDS.includes(id)).map(([id, a]) => ({ id, name: a.name, title: a.title, kind: 'gate', builtin: false, passKeyword: a.passKeyword, failKeyword: a.failKeyword, keywords: [a.passKeyword, a.failKeyword, 'BLOCKED'], instruction: a.instruction, tools: a.tools }))];
}
export function auditRole(role) {
  const canonical = (v) => Array.isArray(v) ? v.map(canonical) : object(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
  const { instruction, tools, ...publicRole } = role;
  return { ...publicRole, definitionHash: createHash('sha256').update(JSON.stringify(canonical(role))).digest('hex') };
}
