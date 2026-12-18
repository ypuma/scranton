import { createMcpClient } from '../mcp/client.js';
import { codeModeRole } from '../mcp/config.js';
import { verifyIsolation } from '../code-mode/runner.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createDurableRuntime } from '../durable/index.js';
import { createLLM } from '../llm/index.js';
import { createCredentials } from '../credentials/index.js';
import { createAgentScript } from './scripted.js';
import { activateBindings, bindingSpec, compatible, incompatible, resolveBindings } from './bindings.js';
import { agentHiveScopePrefix, agentWorkflowId } from './identity.js';
export { agentHiveScopePrefix, agentWorkflowId } from './identity.js';
import { selectModel } from './model.js';
import { errorText } from '../redact.js';
import { canWriteOutside, createAccess } from '../access.js';
import { runAgentWorkflow, definitionsFor } from './workflow.js';
import { continuableHistory, completeTail } from './history.js';
import { createSteering } from './steering.js';
import { childEnv } from '../tools/environment.js';
import { restoreFileText } from '../tools/file-observations.js';
import { workspaceOverview } from './overview.js';

export { AUTOMATIC_MODELS, selectModel } from './model.js';
export { describeTool } from './workflow.js';
export { approveToolCall, validApprovalStep } from './approval.js';
const registrations = new WeakMap(), owned = new Map();
const AGENT_MESSAGE = 'Your Hive inbox message is attached. Do the work it describes and end your final message with exactly one status keyword on its own line, as your role instructions require.';
const directory = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = 'scranton.agent.v1';

export async function agentAppVersion() {
  const pkg = JSON.parse(await fs.readFile(path.join(directory, '../../../package.json'), 'utf8'));
  // Include execution policy and provider interpretation in the recovery
  // boundary. A completed workflow remains readable on newer versions.
  const hash = createHash('sha256');
  const core = path.dirname(directory);
  const folders = ['agent', 'tools', 'code-mode', 'mcp', 'durable', 'llm', 'credentials', 'antigravity', 'sandbox-native', 'sandbox-docker'];
  const files = await Promise.all(folders.map(async folder => (await fs.readdir(path.join(core, folder)))
    .filter(name => name.endsWith('.js') || folder === 'llm' && name.endsWith('.json'))
    .map(name => folder + '/' + name)));
  const paths = [...files.flat(), 'access.js', 'diagnostic-secrets.js', 'keywords.js', 'process-tree.js',
    'redact.js', 'sandbox.js', 'usage.js', 'util.js', 'workflow.js'].sort();
  const sources = await Promise.all(paths.map(file => fs.readFile(path.join(core, file))));
  paths.forEach((file, i) => hash.update(file).update('\0').update(sources[i]).update('\0'));
  return `${pkg.version}-${hash.digest('hex').slice(0, 16)}`;
}

export function registerAgentWorkflow(runtime, defaults = {}) {
  if (registrations.has(runtime)) return registrations.get(runtime);
  const claims = new Map(), active = new Map(), fallback = resolveBindings(defaults);
  let credentials;
  const getCredentials = () => credentials ??= createCredentials();
  const registration = { claims, active, defaults, getCredentials, jobs: new Map(), close: async () => { if (credentials) await (await credentials).close(); } };
  const lookup = id => claims.get(id)?.binding ?? fallback;
  const run = async (wf, input, deps) => {
    await activateBindings(input, deps);
    const { controller } = deps;
    deps.errorEnv = deps.env ?? process.env;
    deps.env = childEnv(deps.env, { reserved: deps.mcpPrivateEnv ?? deps.mcp?.privateEnv });
    if (input.binding.llm === 'default') deps.llm = createLLM({ resolveAuth: async provider => (deps.credentials ?? await getCredentials()).resolveAuth(provider, { signal: controller.signal }) });
    deps.chat = async message => {
      if (!deps.onMessage) return { ok: false, delivery: 'rejected', error: 'Agent chat is unavailable' };
      let timer;
      try {
        const ack = await Promise.race([
          Promise.resolve().then(() => deps.onMessage(message)),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 10000); }),
        ]);
        if (typeof ack?.ok === 'boolean') return ack;
      } catch { /* An attempted send cannot safely be repeated. */ }
      finally { clearTimeout(timer); }
      return { ok: false, delivery: 'unknown', error: 'No valid chat acknowledgement; delivery unknown. Do not resend automatically.' };
    };
    // Lead-mode run control; the host runs commands on its own async context, never inside this step.
    deps.orchestrate = async (name, args) => {
      if (typeof deps.onOrchestrate !== 'function') return { content: JSON.stringify({ error: 'Orchestration tools are unavailable' }), isError: true };
      return deps.onOrchestrate(name, args);
    };
    if (input.allow?.includes('codemode') && deps.mcp) deps.mcpClient = createMcpClient(deps.mcp);
    try { return await runAgentWorkflow(wf, input, deps); }
    finally { await deps.mcpClient?.close(); }
  };
  runtime.registerWorkflow(WORKFLOW, async (wf, input) => {
    const binding = lookup(wf.workflowId);
    const controller = binding.controller ?? new AbortController();
    const steering = binding.steering ?? createSteering(controller.signal);
    active.set(wf.workflowId, { controller, steering });
    const job = run(wf, input, { ...binding, controller, steering });
    registration.jobs.set(wf.workflowId, job);
    try { return await job; }
    finally {
      steering.seal();
      registration.jobs.delete(wf.workflowId);
      active.delete(wf.workflowId);
    }
  });
  runtime.registerRecoveryGuard?.(WORKFLOW, (id, input) => compatible(input, lookup(id)));
  registrations.set(runtime, registration);
  return registration;
}

async function defaultRuntime(options) {
  const hiveDir = path.resolve(options.hive?.dir ?? options.hiveDir ?? path.join(options.cwd, 'hive'));
  const executorId = `run:${options.runId ?? 'single'}`;
  const key = JSON.stringify([agentHiveScopePrefix(hiveDir), executorId]);
  let pending = owned.get(key);
  if (!pending) {
    pending = agentAppVersion().then(appVersion => createDurableRuntime({
      hiveDir, markerDir: path.join(hiveDir, 'agent-step-markers'), executorId, appVersion,
    }));
    owned.set(key, pending);
    pending.catch(() => owned.delete(key));
  }
  return pending;
}

async function prepareAgent(runtime, workflowId, registration, options, binding, sessionId) {
  if (registration.launchPromise) await registration.launchPromise;
  const existing = runtime.retrieveWorkflow(workflowId);
  const status = await existing.getStatus();
  if (status) {
    if (status.name && status.name !== WORKFLOW) throw new Error('Workflow ID belongs to another workflow');
    if (['PENDING', 'ENQUEUED'].includes(status.status)) {
      if (runtime.resumeWorkflow && !await runtime.resumeWorkflow(WORKFLOW, workflowId)) throw incompatible();
    } else binding.steering.seal();
    return existing;
  }
  const config = options.agentConfig ?? {};
  const access = binding.access ?? createAccess({ permissions: options.permissions ?? 'ask', home: options.home, hiveDir: options.hive?.dir ?? options.hiveDir, dataDir: options.dataDir, env: binding.env, humanTexts: options.humanTexts ?? [options.request ?? ''], emit: binding.onAccessEvent });
  if (options.maxTurns !== undefined && (!Number.isSafeInteger(options.maxTurns) || options.maxTurns < 1)) throw new Error('maxTurns must be a positive integer');
  if (options.retrySeconds !== undefined && (!Number.isFinite(options.retrySeconds) || options.retrySeconds < 0))
    throw new Error('retrySeconds must be non-negative and finite');
  const approvals = options.approvals ?? config.approvals;
  if (approvals && (!Array.isArray(approvals.tools) || !approvals.tools.every(t => typeof t === 'string') || !Number.isFinite(approvals.timeoutSeconds) || approvals.timeoutSeconds <= 0)) throw new Error('Invalid tool approvals configuration');
  const agentId = options.agentId ?? config.id ?? 'dwight';
  const instruct = text => text.includes(AGENT_MESSAGE) ? text : `${AGENT_MESSAGE}\n\n${text}`;
  const freshInbox = !options.messages && options.overview !== false;
  const inbox = options.message ?? (options.messages ? '' : await fs.readFile(options.hive.inboxPath(agentId), 'utf8'));
  const message = freshInbox && !inbox.includes(AGENT_MESSAGE) ? `${AGENT_MESSAGE}\n\n${workspaceOverview(path.resolve(options.cwd))}\n\n${inbox}` : instruct(inbox);
  const messages = options.messages ? continuableHistory(structuredClone(options.messages)) : [{ role: 'user', content: message }];
  const firstUser = messages.find(item => item.role === 'user');
  if (typeof firstUser?.content === 'string') firstUser.content = instruct(firstUser.content);
  else if (Array.isArray(firstUser?.content)) {
    if (!firstUser.content.some(block => block.type === 'text' && block.text.includes(AGENT_MESSAGE))) firstUser.content.unshift({ type: 'text', text: AGENT_MESSAGE });
  } else if (options.messages) messages.unshift({ role: 'user', content: AGENT_MESSAGE });
  const systemPrompt = options.systemPrompt ?? (options.systemPromptFile ? await fs.readFile(options.systemPromptFile, 'utf8') : '');
  // Scripted scenarios parse the inbox; the overview is model context, not part of their deterministic input.
  const script = binding.scripted && await createAgentScript(binding.scripted, { ...binding, systemPrompt, agentId, message: instruct(inbox), messages, sessionId });
  if (script) binding.preparedScript = script;
  const credentials = binding.credentials ?? (options.model || binding.llm || script ? null : await registration.getCredentials());
  const model = options.model ?? script?.model ?? selectModel(config, credentials);
  const allow = [...new Set([...(config.tools ?? []), 'request_access'])].filter(name => name !== 'codemode');
  const definitions = definitionsFor(allow);
  if (binding.mcp?.servers.length && !script && codeModeRole(agentId, config) && await verifyIsolation()) {
    allow.push('codemode');
    const [code] = definitionsFor(['codemode']);
    code.description += ' MCP servers: ' + binding.mcp.servers.map(s => s.description ? s.name + ' (' + s.description.slice(0, 100) + ')' : s.name).join(', ') + '.';
    definitions.push(code);
  }
  const input = { loopPolicyVersion: 1, fileReviewVersion: 2, retryPolicyVersion: 2, compactionPolicyVersion: 1,
    binding: bindingSpec(binding), ...(script ? { scriptInbox: instruct(inbox) } : {}),
    cwd: path.resolve(options.cwd), agentId: options.agentId ?? config.id, sessionId,
    model, thinking: config.thinking ?? 'off', allow, definitions,
    permissions: access.permissions, accessContext: access.snapshot(), writable: canWriteOutside({ ...config, kind: config.kind ?? (agentId === 'dwight' ? 'developer' : undefined) }), instanceId: options.instanceId ?? agentId,
    keywords: config.keywords, systemPrompt,
    ...(runtime.requiresDeliveryReceipt && { approvalReceiptVersion: 1 }),
    ...(options.approvalOwner && { approvalOwner: options.approvalOwner }),
    ...(options.numberShellRequests ? { numberShellRequests: true, qaAdviceVersion: 1 } : {}),
    ...(options.messages && options.fileReads?.size && { fileReads: [...options.fileReads] }),
    messages, drainOnFinish: true, maxTurns: options.maxTurns ?? 100, timeoutMs: options.timeoutMs,
    approvals, compactTokenLimit: options.compactTokenLimit ?? process.env.SCRANTON_AUTO_COMPACT_TOKEN_LIMIT,
    retrySeconds: options.retrySeconds ?? 2 };
  if (!compatible(input, binding)) throw incompatible();
  return runtime.startWorkflow(WORKFLOW, { workflowId }, input);
}

export function startAgent(options) {
  // Only an explicit key opts into reattachment. A process-local counter
  // would otherwise reuse the previous process's completed auto:1 result.
  const workflowId = options.workflowId ?? agentWorkflowId({ ...options, hiveDir: options.hive?.dir ?? options.hiveDir ?? path.join(options.cwd, 'hive'), instanceId: options.instanceId ?? options.agentId ?? 'agent', invocationKey: options.invocationKey ?? `auto:${randomUUID()}` });
  const digest = createHash('sha256').update(`scranton.agent.session:${workflowId}`).digest();
  digest[6] = (digest[6] & 15) | 128; digest[8] = (digest[8] & 63) | 128;
  const hex = digest.subarray(0, 16).toString('hex');
  const sessionId = options.sessionId ?? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const controller = new AbortController();
  const started = Date.now();
  let runtime, registration, claim, timer, reason, settled = false;
  let spent = null;
  const ready = (async () => {
    const config = options.agentConfig ?? {};
    if (options.pi || options.extraArgs?.length || config.extraArgs?.length || options.extraEnv?.SCRANTON_PI_COMMAND || process.env.SCRANTON_PI_COMMAND) throw new Error('Pi settings and extraArgs are not supported by the Scranton agent');
    if (options.execution) throw new Error('Pi execution overrides are not supported; inject spawn for Scranton tools');
    runtime = options.runtime ?? await defaultRuntime(options);
    const fresh = !registrations.has(runtime);
    registration = registerAgentWorkflow(runtime);
    // Publish a single owner synchronously, before launch or any mailbox I/O.
    const existing = registration.claims.get(workflowId);
    if (existing) {
      clearTimeout(timer);
      claim = existing;
      return existing.ready;
    }
    if (fresh) registration.launchPromise = Promise.resolve().then(() => runtime.launch());
    const binding = resolveBindings(registration.defaults, options.dependencies, options);
    binding.controller = controller;
    binding.steering = registration.active.get(workflowId)?.steering ?? createSteering(controller.signal);
    binding.onAccountUsage = usage => { spent = usage; };
    claim = { binding, cancel: why => cancel(why) };
    registration.claims.set(workflowId, claim);
    claim.ready = prepareAgent(runtime, workflowId, registration, options, binding, sessionId);
    return claim.ready;
  })();
  const cancel = async (why = 'user') => {
    if (settled) return;
    if (claim && claim.binding.controller !== controller) {
      reason ??= why;
      return claim.cancel(why);
    }
    if (!reason) {
      try { options.onLive?.({ type: 'agent_settled', aborted: true }); } catch { /* Display failures cannot prevent cancellation. */ }
    }
    reason ??= why;
    (registration?.active.get(workflowId)?.controller ?? controller).abort(new Error(why === 'timeout' ? 'Agent timed out' : 'Agent aborted'));
    try {
      await ready;
      if (claim.binding.controller !== controller) return claim.cancel(why);
      await runtime.cancelWorkflow(workflowId);
    } catch { /* Initialization may already have failed. */ }
  };
  if (options.timeoutMs && (!claim || claim.binding.controller === controller)) timer = setTimeout(() => void cancel('timeout'), options.timeoutMs);
  const done = (async () => {
    try {
      const handle = await ready;
      if (reason) await runtime.cancelWorkflow(workflowId);
      const result = await handle.getResult();
      if (reason) throw new Error('Agent cancelled');
      return result.failure ? { ...result, failure: { ...result.failure, message: errorText(result.failure.message, { ...process.env, ...options.extraEnv }) } } : result;
    } catch (error) {
      await registration?.jobs.get(workflowId)?.catch(() => {});
      return { ok: false, text: '', keyword: null, usage: spent, exitCode: -1, durationMs: Date.now() - started,
        failure: { kind: reason === 'timeout' ? 'timeout' : reason === 'user' ? 'interrupted' : reason ? 'aborted' : error.code === 'binding_incompatible' ? error.code : 'agent', message: reason ? (reason === 'timeout' ? 'Agent timed out' : 'Agent aborted') : errorText(error.message, { ...process.env, ...options.extraEnv }) }, sessionId, cleanupComplete: true };
    } finally {
      clearTimeout(timer);
      if (registration) {
        await registration.jobs.get(workflowId)?.catch(() => {});
        if (claim?.binding.controller === controller && registration.claims.get(workflowId) === claim) registration.claims.delete(workflowId);
      }
      settled = true;
    }
  })();
  return { sessionId, workflowId, done, abort: async () => { await cancel('abort'); return done; }, kill: async why => { await cancel(why); return done; },
    sendMessage: async text => {
      if (settled || reason || typeof text !== 'string' || !text.trim() || text.length > 16000) return { ok: false, delivery: 'rejected', error: 'Agent is finished or message is invalid' };
      try {
        await ready;
        return await claim.binding.steering.send(() => runtime.send(workflowId, { text }, 'steer', randomUUID()));
      } catch { return { ok: false, delivery: 'unknown', error: 'Steer delivery unknown; do not resend automatically' }; }
    } };
}

export async function readAgentHistory(runtimeOrClient, workflowId, { forContinuation = false, fileReads } = {}) {
  let messages = [], turn, reviewVersion;
  for await (const { value } of runtimeOrClient.readStream(workflowId, 'history')) {
    if (forContinuation && fileReads) {
      if (value.fileReviewVersion) reviewVersion = value.fileReviewVersion;
      restoreFileText(fileReads, value, reviewVersion);
    }
    if (value.type === 'replace') {
      messages = [...value.messages];
      turn = undefined;
    } else if (value.type === 'append') {
      messages.push(value.message);
      if (value.message.role === 'assistant') turn = value.turn;
    }
  }
  if (!forContinuation) return messages;
  return completeTail(messages, turn, () => runtimeOrClient.getEvent(workflowId, 'agent_state', { timeoutSeconds: 0 }));
}

export async function readAgentOutput(runtimeOrClient, workflowId) {
  const steps = new Map();
  for await (const { value } of runtimeOrClient.readStream(workflowId, 'output')) {
    if (value.type === 'attempt_start') steps.set(value.step, []);
    else if (value.v === 1) steps.get(value.step)?.push(value);
  }
  return [...steps.values()].flat();
}

export async function shutdownAgentRuntimes() {
  for (const pending of owned.values()) {
    const runtime = await pending;
    await runtime.shutdown();
    await registrations.get(runtime)?.close();
  }
  owned.clear();
}
