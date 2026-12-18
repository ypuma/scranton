import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawn as hostSpawn } from 'node:child_process';
import { createAgentScript, scriptedSettings } from './scripted.js';

// These callbacks control work or report its effects. Live and diagnostic
// listeners are optional on recovery. Functions and credentials stay local.
const callbacks = ['beforeRequest', 'beforeTool', 'beforeMutation', 'onUsage', 'onUsageMissing',
  'onTool', 'onToolEnd', 'onAccessEvent', 'onMessage', 'onOrchestrate', 'onAssistantMessage'];

export function resolveBindings(...layers) {
  const values = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) if (value != null) values[key] = value;
    if (layer.sandbox) {
      if (typeof layer.sandbox.spawn !== 'function') throw new Error('sandbox must expose spawn');
      if (layer.spawn == null) delete values.spawn;
    }
  }
  if (values.executorPolicy != null && typeof values.executorPolicy !== 'string') throw new Error('executorPolicy must be a string');
  if (values.spawn != null && typeof values.spawn !== 'function') throw new Error('spawn must be a function');
  for (const key of callbacks) if (values[key] != null && typeof values[key] !== 'function') throw new Error(key + ' must be a function');
  values.env = { ...(values.env ?? process.env), ...values.extraEnv };
  values.scripted = scriptedSettings(values.scripted, values.env);
  return values;
}

function scriptKey({ scripted, env, milestone, cycle, agentConfig }) {
  // A scripted provider must still be the same scenario after a restart.
  // Never save settings, log paths or environment values in the manifest.
  const settings = Object.entries(scripted).filter(([key]) => key !== 'log').sort(([a], [b]) => a.localeCompare(b));
  const keys = ['MILESTONE', 'CYCLE', 'CONVERSATION', 'ROLE_KIND', 'PASS_KEYWORD', 'FAIL_KEYWORD',
    'FAKE_NO_USAGE_ROLE', 'FAKE_ACCESS_PATH', 'FAKE_GOAL_VERIFICATION'];
  return createHash('sha256').update(JSON.stringify([settings, milestone, cycle, agentConfig?.kind,
    keys.map(key => env['SCRANTON_' + key])])).digest('hex');
}

export function bindingSpec(deps) {
  const llm = deps.scripted ? 'scripted' : deps.llm ? 'injected' : 'default';
  return {
    v: 1, llm, ...(deps.scripted ? { script: scriptKey(deps) } : {}),
    ...(deps.mcp && { mcp: deps.mcp.fingerprint }),
    credentials: llm === 'default' && !!deps.credentials,
    ...(deps.executorPolicy != null && { policy: createHash('sha256').update(deps.executorPolicy).digest('hex') }),
    spawn: deps.spawn ? 'injected' : deps.sandbox ? 'sandbox' : deps.scripted ? 'scripted' : 'host',
    shells: !!(deps.shells ?? deps.sandbox?.shells),
    access: !!deps.access,
    requires: callbacks.filter(key => typeof deps[key] === 'function'),
  };
}

export function compatible(input, deps) {
  const required = input?.binding?.requires;
  if (!Array.isArray(required)) return false;
  const offered = bindingSpec(deps);
  if (!isDeepStrictEqual(input.binding, { ...offered, requires: required })) return false;
  if (!required.every(key => offered.requires.includes(key))) return false;
  // Adding a budget checkpoint would shift every subsequent position. New
  // chat and delegation channels or missing-usage handling also change replay.
  for (const key of ['beforeTool', 'onUsageMissing', 'onMessage', 'onOrchestrate']) {
    if (offered.requires.includes(key) !== required.includes(key)) return false;
  }
  if (deps.cwd && path.resolve(deps.cwd) !== input.cwd) return false;
  if (deps.permissions && deps.permissions !== input.permissions) return false;
  if (!deps.access) return true;
  const { permissions, home, protectedRoots, isolationRoot } = deps.access.snapshot();
  const saved = input.accessContext;
  // Additional human messages may have arrived in the shared run since start.
  return saved && permissions === saved.permissions && home === saved.home && isolationRoot === saved.isolationRoot
    && isDeepStrictEqual(protectedRoots, saved.protectedRoots);
}

export function incompatible() {
  return Object.assign(new Error('Cannot resume agent without its original provider, tool executor, access policy and callbacks'),
    { code: 'binding_incompatible' });
}

export async function activateBindings(input, deps) {
  if (!compatible(input, deps)) throw incompatible();
  if (deps.scripted) {
    const script = deps.preparedScript ?? await createAgentScript({ ...deps.scripted, log: undefined }, {
      ...deps, cwd: input.cwd, agentId: input.agentId ?? 'dwight', message: input.scriptInbox,
      messages: input.messages, systemPrompt: input.systemPrompt, sessionId: input.sessionId,
      agentConfig: { ...deps.agentConfig, keywords: input.keywords, tools: input.allow },
    });
    deps.llm = script.llm;
    if (input.binding.spawn === 'scripted') deps.spawn = script.spawn;
  }
  if (input.binding.spawn === 'sandbox') deps.spawn = deps.sandbox.spawn.bind(deps.sandbox);
  if (input.binding.spawn === 'host') deps.spawn = hostSpawn;
}
