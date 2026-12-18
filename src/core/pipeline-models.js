import path from 'node:path';
import { PACKAGE_ROOT } from './config.js';
import { createCredentials, PROVIDER_ENV_NAMES, providerRoute } from './credentials/index.js';
import { models as llmModels } from './llm/index.js';
import { THINKING_LEVELS } from './llm/reasoning.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const roles = ['planner', 'implementer', 'reviewer'];
const modelValue = (v) => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/^[-@]|[\x00-\x20\x7f]/.test(v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function pipelineFields(value, allowed) {
  if (!object(value) || Object.keys(value).some((k) => !allowed.includes(k))) throw fail(400, 'Unexpected request field');
}
// Catalogue list prices, so the engine can estimate cost; unknown or ambiguous models stay unpriced (null cost).
export function pipelinePricing(choices, catalog = llmModels) {
  const pricing = {}, ambiguous = new Set();
  for (const choice of Object.values(choices ?? {})) {
    const cost = catalog.find((m) => m.provider === choice.provider && m.id === choice.model)?.cost;
    if (!cost || !Number.isFinite(cost.input) || !Number.isFinite(cost.output) || cost.input < 0 || cost.output < 0) { ambiguous.add(choice.model); continue; }
    const price = { input_per_mtok: cost.input, output_per_mtok: cost.output, ...(Number.isFinite(cost.cacheRead) && cost.cacheRead >= 0 ? { cached_input_per_mtok: cost.cacheRead } : {}) }, prior = pricing[choice.model];
    if (prior && JSON.stringify(prior) !== JSON.stringify(price)) ambiguous.add(choice.model);
    pricing[choice.model] = price;
  }
  for (const model of ambiguous) delete pricing[model];
  return pricing;
}
// Reasoning tokens count against the output cap, and the engine's 8192 default cut off long edits (measured:
// a truncated 8192-token implementer call was retried). Clamp the reservation as well as the wire cap.
export function bridgeModel(choice, modelLimit, route) {
  const thinks = choice.thinking !== 'off';
  const limit = Number.isSafeInteger(modelLimit) && modelLimit > 0 ? modelLimit : Infinity;
  return { provider: 'command', model: choice.model, command: [process.execPath, path.join(PACKAGE_ROOT, 'tools/pipeline-complete.js'), '--provider', choice.provider, '--model', choice.model, ...(route && route !== 'builtin' ? ['--route', route] : []), ...(choice.thinking ? ['--thinking', choice.thinking] : [])], structured_output: 'json_text',
    ...(thinks ? { max_output_tokens: Math.min(32768, limit), timeout_s: 600 } : limit < 8192 ? { max_output_tokens: limit } : {}) };
}

function endpointChanged(role) {
  return fail(400, `The ${role} provider or endpoint changed. Restore the original account or start a new run.`);
}

// Compare the command's semantic arguments. The installation's executable,
// helper path and provider token limits can legitimately change on upgrade.
function matchesSaved(saved, model) {
  if (saved?.provider !== model.provider || saved.model !== model.model) return false;
  if (model.provider === 'openai_compatible') {
    return model.base_url === saved.base_url && model.api_key_env === saved.api_key_env;
  }
  if (!Array.isArray(saved.command) || typeof saved.command[1] !== 'string' ||
      !['pipeline-complete.js', 'pipeline-pi-complete.js'].includes(path.win32.basename(saved.command[1]))) return false;
  const args = saved.command.slice(2);
  // Older custom bridge runs have no endpoint binding.
  const current = model.command.slice(2);
  if (!args.includes('--route') && current[4] === '--route') current.splice(4, 2);
  return current.length === args.length && current.every((value, i) => value === args[i]);
}

export function createPipelineModels({ env, auth, remember }) {
  let credentialService;
  const ownCredentials = () => credentialService ??= createCredentials({ env });
  const accountsService = () => auth ?? ownCredentials();
  async function modelCatalog({ includeLimits = false } = {}) {
    const service = await accountsService(), accounts = await service.listAccounts();
    const custom = service.store?.read().providers ?? (accounts.some((a) => a.custom) ? (await ownCredentials()).store.read().providers : {});
    return accounts.map((a) => {
      const definition = custom[a.id];
      const baseUrl = definition?.api === 'openai-completions' ? definition.baseUrl : a.id === 'openai' ? 'https://api.openai.com/v1' : null;
      const models = definition?.models ?? llmModels.filter((m) => m.provider === a.id);
      const via = a.kind === 'api_key' && a.status === 'signed_in' && baseUrl ? 'direct' : 'bridge';
      const reason = a.status !== 'signed_in' ? 'Provider credentials are not available' : models.length ? null : 'No available Scranton models';
      return { provider: a.id, label: a.label ?? a.id, supported: !reason, reason, via, ...(includeLimits ? { route: providerRoute(definition) } : {}), models: models.map((m) => ({ id: m.id, label: m.name ?? m.id,
        ...(includeLimits ? { maxTokens: m.maxTokens ?? (definition ? 8192 : undefined) } : {}) })), baseUrl };
    });
  }

  async function credentials(choices, options = {}) {
    const { signal } = options;
    if (!signal) return resolveChoices(choices, options);
    signal.throwIfAborted();
    // An injected account service may not support cancellation.
    const stopped = Promise.withResolvers();
    const cancel = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try { return await Promise.race([resolveChoices(choices, options), stopped.promise]); }
    finally { signal.removeEventListener('abort', cancel); }
  }

  async function resolveChoices(choices, { only = roles, pinned, signal }) {
    const catalog = await modelCatalog({ includeLimits: true }), models = {}, extra = {};
    signal?.throwIfAborted();
    pipelineFields(choices, roles);
    const lookups = [];
    // Validate the entire selection before asking for a single key.
    for (const role of only) {
      const choice = choices[role]; pipelineFields(choice, ['provider', 'model', 'thinking']);
      if (choice.thinking !== undefined && !THINKING_LEVELS.includes(choice.thinking)) throw fail(400, `models.${role}.thinking: Expected one of ${THINKING_LEVELS.join(', ')}`);
      const p = catalog.find((p) => p.provider === choice.provider && p.supported);
      if (!modelValue(choice.provider) || !modelValue(choice.model)) throw fail(400, `models.${role}: Invalid provider or model`);
      const selected = p?.models.find((m) => m.id === choice.model);
      if (!selected) throw fail(400, p
        ? `The ${role} model is no longer available. Check the selected model.`
        : `Sign in to the ${role} provider or check that it is still configured.`);
      const saved = pinned?.[role];
      const bridge = saved?.provider === 'command' || p.via === 'bridge';
      const name = `SCRANTON_PIPELINE_KEY_${role.toUpperCase()}`;
      const model = bridge ? bridgeModel(choice, selected.maxTokens, p.route)
        : { provider: 'openai_compatible', model: choice.model, base_url: p.baseUrl, api_key_env: name };
      if (pinned !== undefined && !matchesSaved(saved, model)) throw endpointChanged(role);
      if (!bridge && choice.thinking !== undefined) throw fail(400, `models.${role}.thinking: Only signed-in accounts (the bridge) support a thinking level`);
      models[role] = model;
      if (bridge) {
        for (const alias of PROVIDER_ENV_NAMES[p.provider] ?? []) {
          if (env[alias]) { extra[alias] = env[alias]; remember(env[alias]); }
        }
      } else lookups.push({ role, name, p });
    }
    const keys = new Map();
    for (const { role, name, p } of lookups) {
      if (!keys.has(p.provider)) {
        const service = auth?.resolveAuth ? auth : await ownCredentials();
        try {
          signal?.throwIfAborted();
          const { key } = await service.resolveAuth(p.provider, { route: p.route, ...(signal && { signal }) });
          signal?.throwIfAborted();
          if (typeof key !== 'string' || !key) throw Error();
          keys.set(p.provider, key);
          remember(key);
        } catch (error) {
          if (error?.code === 'SCRANTON_PROVIDER_CHANGED') throw endpointChanged(role);
          throw fail(400, `The ${role} API key is unavailable. Check the account and sign in again.`);
        }
      }
      extra[name] = keys.get(p.provider);
    }
    return { models, extra };
  }

  async function closeAccounts() { if (credentialService) await (await credentialService).close(); }
  return { modelCatalog, credentials, closeAccounts };
}
