import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { dreamingCap, interruptReflection, pipelineDreamingCohort } from './dreaming-sources.js';
import { buildPipelineHistory, pipelineSample, readPipelineHistoryJson } from './pipeline-history.js';
import { createBriefCache } from './brief-cache.js';
import { pipelineRows, pipelinePending, completeRow, orderRuns, ownerStamp, startupRow, terminal } from './pipeline-listing.js';
import { readPipelineRecord } from './pipeline-metadata.js';
import { createPipelineJournal } from './pipeline-journal.js';
import path from 'node:path';
import { allocationTargets } from './pipeline-allocations.js';
import { pipelineArtifacts } from './pipeline-artifacts.js';
import { randomBytes } from 'node:crypto';
import { createPipelineModels, pipelineFields, pipelinePricing } from './pipeline-models.js';
export { pipelineFields, pipelinePricing, bridgeModel } from './pipeline-models.js';
import { createModelWindows } from './model-windows.js';
import { pipelineView, publicRecord, configurationConflict } from './pipeline-records.js';
import { pipelineOwnership } from './pipeline-ownership.js';
import { validateId } from './projects.js';
import { writeFileAtomicSync, withFsRetry } from './util.js';
import { knownSecrets, maskDiagnostic, maskValues } from './diagnostic-secrets.js';
import { monitorPipelineChild } from './pipeline-process.js';
import { PACKAGE_ROOT, loadAgentsMd } from './config.js';
import { probePipeline, resolvePipelineCommand, execPipeline, spawnPipeline, pipelineChildEnv, probePipelineSandbox, probePipelineNative, unavailablePipelineNative } from './pipeline-command.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const runStatus = (v) => object(v) && v.schema === 1 && typeof v.run_id === 'string' && ['running', 'awaiting_approval', 'suspended', ...terminal].includes(v.status);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function tokenizePipelineCommand(text) {
  if (typeof text !== 'string' || text.length > 8192 || /[\0\r\n]/.test(text)) throw fail(400, 'Invalid command');
  const argv = []; let token = '', quote = '', begun = false;
  for (const char of text) {
    if (quote) { if (char === quote) quote = ''; else token += char; begun = true; }
    else if (char === '"' || char === "'") { quote = char; begun = true; }
    else if (/\s/.test(char)) { if (begun) { argv.push(token); token = ''; begun = false; } }
    else { token += char; begun = true; }
  }
  if (quote) throw fail(400, 'Unclosed command quote');
  if (begun) argv.push(token);
  if (!argv.length || !argv[0] || argv.length > 64) throw fail(400, 'Command needs 1 to 64 tokens');
  return argv;
}
export function formatPipelineCommand(argv) {
  return argv.map((arg) => arg === '' ? '""' : /[\s"']/.test(arg) ? '"' + arg.replaceAll('"', "\"'\"'\"") + '"' : arg).join(' ');
}
const readJson = (file) => JSON.parse(withFsRetry(() => fs.readFileSync(file, 'utf8')));
const writeJson = (file, value) => writeFileAtomicSync(file, JSON.stringify(value, null, 2) + '\n');
const optional = (file) => { try { return readJson(file); } catch (e) { if (e.code === 'ENOENT') return null; throw fail(409, 'Unreadable Pipeline metadata'); } };
// The engine owns the library. Presence controls the settings UI, never
// permission to send a run to the optional learner.
// Without it the project is "recording": runs record outcomes, nothing is proposed or shown. With it the engine's mode decides.
export function skillLibrary(dataDir, projectId) {
  const library = path.resolve(dataDir, 'projects', validateId(projectId), 'skills'), file = path.join(library, 'library.json');
  if (!fs.existsSync(dataDir)) return { library, enabled: false, recording: true };
  const realBase = fs.realpathSync(dataDir);
  let parent = file;
  while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
  const real = fs.realpathSync(parent);
  if (real !== realBase && !real.startsWith(realBase + path.sep)) throw fail(403, 'Forbidden skill library path');
  const enabled = fs.existsSync(file);
  return { library, enabled, recording: !enabled };
}
function permitsLearning(library) {
  // Python atomically publishes settings and checks the current mode under
  // its lock. Check here too, before resolving a credential or spawning.
  const current = readPipelineRecord(path.join(library, 'library.json'));
  return current?.schema === 1 && ['auto', 'propose'].includes(current.settings?.mode ?? 'auto');
}
// The engine's own deadline ends a cycle a minute before Node would kill it.
const LEARN_TIMEOUT_MS = 300000;
// Like execPipeline, but keeps the run's own credential environment, which pipelineChildEnv would strip.
// Like a run, the learner gets --parent-guard: its stdin stays open, so it stops when this process dies.
async function runLearner(spec, args, childEnv, signal, diagnosticValues) {
  if (signal.aborted) return { code: null, value: null, error: 'Skill learner cancelled' };
  const child = spawnPipeline(spec, [...args, '--parent-guard'], childEnv);
  return monitorPipelineChild(child, { label: 'Skill learner', guarded: true, signal, diagnosticValues, timeoutMs: LEARN_TIMEOUT_MS });
}

function pipelineStorage(dataDir) {
  function root(chat) {
    const target = path.join(dataDir, 'projects', validateId(chat.projectId), 'chats', validateId(chat.id), 'pipeline');
    if (fs.existsSync(dataDir)) safe(dataDir, path.relative(dataDir, target), false);
    return target;
  }
  function safe(base, rel, exists = true) {
    const target = path.resolve(base, rel);
    const realBase = fs.realpathSync.native(base);
    let parent = target;
    while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
    const real = fs.realpathSync.native(parent);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) throw fail(403, 'Forbidden Pipeline path');
    if (exists && !fs.existsSync(target)) throw fail(404, 'Pipeline artifact not found');
    return target;
  }
  function dir(chat, id) {
    if (!/^[a-z0-9]{8,32}$/.test(id)) throw fail(400, 'Invalid Pipeline run ID');
    const base = root(chat);
    if (!fs.existsSync(base)) throw fail(404, 'Pipeline run not found');
    return safe(base, `runs/${id}`, false);
  }
  const statuses = chat => orderRuns([...pipelineRows(dataDir, chat)].filter(Boolean));
  return { root, safe, dir, statuses };
}

export { pipelinePending };

export function createPipelineSupervisor({ dataDir, registry, env = process.env, auth, checkCapacity = () => {}, onStarting = () => {}, onActivity = () => {}, dreaming, context, agentsMd, cwd = PACKAGE_ROOT, flags = {}, modelWindows = createModelWindows() } = {}) {
  const children = new Map(), starting = new Set(), diagnostics = new Map(), secrets = new Set(), normalizing = new Map();
  let closing = false, sandboxProbe = null, buildEntry = null, buildStarting = false;
  const sandboxFlights = new Map(), probeStop = new AbortController();
  const learners = new Map(), learnStop = new AbortController(), exits = new Set(), pending = new Set();
  const runStop = new AbortController();
  function track(call) {
    pending.add(call);
    const remove = () => pending.delete(call);
    void call.then(remove, remove);
    return call;
  }
  const version = () => track(probePipeline({ env, signal: probeStop.signal }));
  let nativeProbe = null, nativeFlight = null;
  const build = { state: 'idle', startedAt: null, finishedAt: null, tail: '' };
  const workspaceRoot = path.resolve(env.SCRANTON_PIPELINE_WORKSPACE_ROOT || (process.platform === 'win32' && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Scranton', 'pipeline') : path.join(dataDir, 'pipeline-workspaces')));
  function remember(key) {
    // A JSON artifact can itself be text inside an API response.
    secrets.add(key);
    secrets.add(JSON.stringify(key).slice(1, -1));
  }
  const mask = text => maskValues(text, secrets, '[REDACTED]');
  function scrub(value, hide = mask, shape) {
    return !secrets.size && hide === mask ? value : publicRecord(value, hide, secrets, shape);
  }
  const journal = createPipelineJournal();
  const beginBriefs = createBriefCache(16384, 6 * 1024 * 1024);
  const { root, safe, dir, statuses } = pipelineStorage(dataDir);
  const readStatus = runDir => optional(safe(runDir, 'status.json'));
  const { artifact, inspectPlan } = pipelineArtifacts({ dir, safe, readStatus, secrets });
  const list = chat => history(statuses(chat));
  function *listSteps(chat, briefs) {
    const rows = [];
    for (const row of pipelineRows(dataDir, chat, briefs)) {
      if (row) rows.push(row);
      yield;
    }
    orderRuns(rows);
    const last = rows.at(-1);
    // Live and pending rows are always full. A newly finished child, or an
    // older resumed run, can leave a terminal row at the end of the list.
    if (briefs && last && terminal.has(last.status) && (owned(chat) || rows.some(row => !terminal.has(row.status)))) {
      rows[rows.length - 1] = completeRow(dataDir, chat, last);
    }
    return history(rows);
  }
  function history(values) {
    return { active: values.find((s) => !terminal.has(s.status))?.run_id ?? null, runs: values.map((s) => {
      const row = { runId: s.run_id, status: s.status, phase: s.phase, task: scrub(s.task ?? ''), createdAt: s.created_at, updatedAt: s.updated_at, usage: s.usage ? {
        tokens: Math.max(0, (s.usage.input_tokens ?? 0) + (s.usage.output_tokens ?? 0) - (s.usage.reserved_tokens ?? 0)),
        cost: s.usage.reserved_calls ? null : s.usage.estimated_cost ?? null,
        ...(!s.usage.reserved_calls && typeof s.usage.estimated_cost === 'number' ? { estimated: true } : {}),
      } : null };
      if (pipelineSample(s)) row.simulated = true;
      if (s.reply) {
        const text = scrub(s.reply.text ?? '');
        row.reply = { kind: s.reply.kind, text: text.slice(0, 4000), truncated: s.reply.truncated === true || text.length > 4000, citations: scrub(s.reply.citations) };
      }
      return row;
    }) };
  }
  function owned(chat) {
    if (!starting.size && !children.size) return false;
    const key = root(chat);
    return starting.has(key) || [...children.values()].some(c => c.chatKey === key);
  }
  function busy(chat, prepared, realData) {
    if (owned(chat)) return true;
    const removal = prepared && { files: prepared.files, locked: true, realData };
    let count = 0;
    for (const run of pipelineRows(dataDir, chat, undefined, removal)) if (run) {
      if (!terminal.has(run.status) || (prepared && prepared.runs.get(run.run_id) !== run.status)) return true;
      count++;
    }
    return prepared ? prepared.runs.size !== count : false;
  }
  function snapshot(chat, all = list(chat)) {
    const last = all.runs.at(-1);
    const active = all.active;
    const live = active ? ownership.live(chat, path.join(root(chat), 'runs', active)) : owned(chat);
    return { run: live ? { runId: active } : null, pendingHuman: !live && last?.status === 'awaiting_approval' ? { runId: last.runId } : null, last };
  }
  async function available() {
    const result = await version();
    if (!result.available) throw fail(503, `Pipeline engine is not available: ${result.reason}`);
    return resolvePipelineCommand({ env });
  }
  const { modelCatalog, credentials, closeAccounts } = createPipelineModels({ env, auth, remember });
  const diagnosticValues = () => new Set([...knownSecrets(env), ...secrets]);
  function diagnosticsMask() {
    const values = diagnosticValues();
    return text => maskDiagnostic(text, values, '[REDACTED]');
  }
  const sandboxText = text => diagnosticsMask()(text);
  const buildTail = () => Buffer.from(sandboxText(build.tail)).subarray(-8192).toString('utf8').replace(/^\uFFFD+/, '');
  async function sandboxStatus({ image, fresh = false } = {}) {
    if (!image && !fresh && sandboxProbe && Date.now() - sandboxProbe.at < 3000) return sandboxProbe.value;
    const key = image ?? '';
    if (sandboxFlights.has(key)) return !image && !fresh && sandboxProbe ? sandboxProbe.value : sandboxFlights.get(key);
    const pending = (async () => {
      let spec; try { spec = await available(); } catch { return { default_image: null, docker: { available: false, version: null, reason: 'Pipeline engine is not available' }, image: { name: image ?? null, present: false } }; }
      const result = await probePipelineSandbox(spec, { env, image, signal: probeStop.signal });
      result.docker.reason = result.docker.reason ? sandboxText(result.docker.reason) : result.docker.available ? null : 'Docker is not available';
      return result;
    })().then(value => {
      // A completed build invalidates even a probe still reading the old image.
      if (sandboxFlights.get(key) !== pending && !closing) return sandboxStatus({ image });
      if (!image) sandboxProbe = { at: Date.now(), value };
      return value;
    }).finally(() => {
      if (sandboxFlights.get(key) === pending) sandboxFlights.delete(key);
    });
    sandboxFlights.set(key, track(pending));
    return !image && !fresh && sandboxProbe ? sandboxProbe.value : pending;
  }
  async function nativeStatus(spec, windowsMode) {
    const native = await probePipelineNative(spec, { env, windowsMode, signal: probeStop.signal });
    for (const p of [native, ...Object.values(native.modes)]) if (p.reason) p.reason = sandboxText(p.reason);
    return native;
  }
  function nativeCapability(spec) {
    if (nativeProbe && Date.now() - nativeProbe.at < 3000) return nativeProbe.value;
    return nativeFlight ??= nativeStatus(spec).then((value) => {
      nativeProbe = { at: Date.now(), value };
      return value;
    }).finally(() => { nativeFlight = null; });
  }
  async function capability() {
    const engine = await version();
    // Docker may take up to 45 s. Refresh it without holding up the native response.
    if (engine.available && !closing) void sandboxStatus();
    const [native, catalog] = await Promise.all([
      engine.available ? nativeCapability(resolvePipelineCommand({ env })) : unavailablePipelineNative('Pipeline engine is not available'),
      modelCatalog(),
    ]);
    const sandbox = sandboxProbe?.value ?? {
      default_image: null,
      docker: { available: false, version: null, reason: engine.available ? 'Checking Docker availability' : 'Pipeline engine is not available', ...(engine.available ? { pending: true } : {}) },
      image: { name: null, present: false },
    };
    return { ...engine, sandbox: { native, dockerImage: sandbox.default_image, docker: sandbox.docker, image: sandbox.image, build: { ...build, tail: buildTail() } }, models: catalog.map(({ baseUrl, ...m }) => m) };
  }
  async function buildSandbox(body) {
    pipelineFields(body, []);
    if (closing) throw fail(409, 'Server is closing');
    if (buildStarting || buildEntry) throw fail(409, 'Pipeline sandbox build is already running');
    buildStarting = true;
    try {
      const spec = await available(), sandbox = await sandboxStatus({ fresh: true });
      if (!sandbox.docker.available) throw fail(503, `Docker is not available: ${sandbox.docker.reason}`);
      if (closing) throw fail(409, 'Server is closing');
      const child = spawnPipeline(spec, ['sandbox', 'build'], pipelineChildEnv(env));
      Object.assign(build, { state: 'running', startedAt: new Date().toISOString(), finishedAt: null, tail: '' });
      const entry = {}; buildEntry = entry;
      entry.done = monitorPipelineChild(child, {
        label: 'Pipeline sandbox build', signal: probeStop.signal,
        diagnosticValues: diagnosticValues(),
        onStderr(tail) { build.tail = tail; },
      }).then(({ code, value, error, stderr }) => {
        build.state = !error && code === 0 && value?.built === true ? 'succeeded' : 'failed';
        const result = value ? JSON.stringify(scrub(value, diagnosticsMask())) : error;
        build.tail = [stderr, result].filter(Boolean).join('\n');
        build.finishedAt = new Date().toISOString(); build.tail = buildTail();
        buildEntry = null; sandboxProbe = null; sandboxFlights.clear();
      });
      return { ok: true };
    } finally { buildStarting = false; }
  }
  async function config(spec, body) {
    pipelineFields(body, ['task', 'demo', 'demoScenario', 'delivery', 'sandbox', 'checks', 'setup', 'models', 'approvals', 'review', 'replans', 'parallelSteps', 'grounding', 'guidance', 'conversation']);
    if (typeof body.task !== 'string' || !body.task.trim() || Buffer.byteLength(body.task) > 32768 || body.task.includes('\0')) throw fail(400, 'Task needs 1 to 32768 bytes');
    if (body.demo !== undefined && typeof body.demo !== 'boolean') throw fail(400, 'Invalid demo');
    if (body.delivery !== undefined && !['apply', 'patch'].includes(body.delivery)) throw fail(400, 'Invalid delivery');
    for (const [field, min, max] of [['replans', 0, 3], ['parallelSteps', 1, 4]]) if (body[field] !== undefined && (!Number.isInteger(body[field]) || body[field] < min || body[field] > max)) throw fail(400, `${field}: Expected integer from ${min} to ${max}`);
    if (body.demoScenario !== undefined && (body.demo !== true || !['basic', 'replan', 'parallel', 'evidence', 'answer'].includes(body.demoScenario))) throw fail(400, 'demoScenario: Expected basic, replan, parallel, evidence or answer with demo:true');
    if (body.grounding !== undefined && !['enforce', 'observe'].includes(body.grounding)) throw fail(400, 'grounding: Expected enforce or observe');
    if (body.demoScenario === 'evidence' && body.grounding === 'observe') throw fail(400, 'grounding: The evidence demo needs enforce');
    if (body.guidance !== undefined && typeof body.guidance !== 'boolean') throw fail(400, 'guidance: Expected boolean');
    if (body.conversation !== undefined && typeof body.conversation !== 'boolean') throw fail(400, 'conversation: Expected boolean');
    const settings = { agentsMd: agentsMd ?? loadAgentsMd({ cwd, env, flags }), ...(body.conversation === true ? { conversation: true } : {}), ...(body.grounding === undefined ? {} : { grounding: { mode: body.grounding } }), ...(body.guidance === undefined ? {} : { procedure: { enabled: body.guidance } }) };
    const sandbox = body.sandbox === undefined ? { mode: 'scranton' } : body.sandbox;
    pipelineFields(sandbox, ['mode', 'image', 'trustHost', 'windowsMode']);
    if (!['scranton', 'docker', 'host'].includes(sandbox.mode)) throw fail(400, 'Invalid sandbox mode');
    if (sandbox.trustHost !== undefined && (sandbox.mode !== 'host' || typeof sandbox.trustHost !== 'boolean')) throw fail(400, 'Invalid sandbox.trustHost (host only)');
    if (sandbox.image !== undefined && (sandbox.mode !== 'docker' || typeof sandbox.image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(sandbox.image))) throw fail(400, 'Invalid sandbox image (docker only)');
    if (sandbox.windowsMode !== undefined && (sandbox.mode !== 'scranton' || !['low', 'strict'].includes(sandbox.windowsMode))) throw fail(400, 'Invalid sandbox.windowsMode (scranton only; expected low or strict)');
    const windowsMode = sandbox.windowsMode ?? 'low', trustHost = sandbox.trustHost === true;
    if (!body.demo && sandbox.mode === 'host' && !trustHost) throw fail(409, 'Host mode requires trustHost:true');
    function validateSetupNetwork(setup) {
      if (sandbox.mode !== 'scranton' || windowsMode !== 'strict' || !Array.isArray(setup)) return;
      const row = setup.findIndex((v) => v?.network === true);
      if (row >= 0) throw fail(400, `setup[${row}].network: Scranton sandbox strict mode does not allow network access`);
    }
    async function nativeMode({ demoDefault = false } = {}) {
      if (sandbox.mode !== 'scranton') return sandbox.mode;
      const { modes } = await nativeStatus(spec, windowsMode);
      if (modes[windowsMode].available) return 'scranton';
      if (demoDefault) return 'host';
      throw fail(409, `Scranton sandbox (${windowsMode}) is not available: ${modes[windowsMode].reason}`);
    }
    async function dockerImage() {
      if (sandbox.mode !== 'docker') return undefined;
      const probe = await sandboxStatus({ image: sandbox.image, fresh: true });
      if (!probe.docker.available) throw fail(409, `Docker daemon is not available: ${probe.docker.reason}`);
      const image = sandbox.image ?? probe.default_image;
      if (!probe.image.present) throw fail(409, `Docker image is missing: ${image}. Build the sandbox image first`);
      return image;
    }
    if (body.demo) {
      validateSetupNetwork(body.setup);
      const mode = await nativeMode({ demoDefault: body.sandbox === undefined });
      return { extra: {}, operator: null, settings, trustHost, demoScenario: body.demoScenario ?? 'basic', sandbox: mode, windowsMode: mode === 'scranton' ? windowsMode : undefined, image: await dockerImage() };
    }
    const commands = (values, setup) => {
      if (!Array.isArray(values) || values.length > (setup ? 4 : 12)) throw fail(400, `${setup ? 'setup' : 'checks'}: Expected an array of at most ${setup ? 4 : 12} commands`);
      const ids = new Set();
      return values.map((v, row) => {
        const field = `${setup ? 'setup' : 'checks'}[${row}]`;
        const bad = (name, message) => { throw fail(400, `${field}.${name}: ${message}`); };
        if (!object(v)) bad('id', 'Expected command object');
        const allowed = setup ? ['id', 'command', 'timeoutSec', 'network'] : ['id', 'kind', 'command', 'timeoutSec', 'required', 'scope'];
        for (const name of Object.keys(v)) if (!allowed.includes(name)) bad(name, 'Unexpected field');
        if (typeof v.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.id) || ids.has(v.id)) bad('id', 'Expected unique ID matching ^[A-Za-z0-9_-]{1,64}$');
        ids.add(v.id);
        if (v.timeoutSec !== undefined && (!Number.isInteger(v.timeoutSec) || v.timeoutSec < 1 || v.timeoutSec > 3600)) bad('timeoutSec', 'Expected integer from 1 to 3600');
        for (const name of setup ? ['network'] : ['required']) if (v[name] !== undefined && typeof v[name] !== 'boolean') bad(name, 'Expected boolean');
        if (!setup && !['syntax', 'lint', 'typecheck', 'test', 'security', 'other'].includes(v.kind)) bad('kind', 'Invalid check kind');
        if (!setup && v.scope !== undefined && !['step', 'final'].includes(v.scope)) bad('scope', 'Invalid check scope');
        let argv; try { argv = tokenizePipelineCommand(v.command); } catch (e) { bad('command', e.message); }
        return { id: v.id, argv, timeout_s: v.timeoutSec ?? 600, ...(setup ? { network: v.network ?? false } : { kind: v.kind, required: v.required ?? true, scope: v.scope ?? 'step' }) };
      });
    };
    const checks = commands(body.checks ?? [], false), setup = commands(body.setup ?? [], true);
    validateSetupNetwork(setup);
    if (body.approvals !== undefined) { pipelineFields(body.approvals, ['plan']); if (!['always', 'auto_low_risk'].includes(body.approvals.plan)) throw fail(400, 'Invalid approval policy'); }
    if (body.review !== undefined && typeof body.review !== 'boolean') throw fail(400, 'Invalid review');
    const { models, extra } = await credentials(body.models);
    await nativeMode();
    const image = await dockerImage();
    const pricing = pipelinePricing(body.models);
    const operator = { schema: 1, ...settings, models, ...(Object.keys(pricing).length ? { pricing } : {}), limits: { max_replans: body.replans ?? 1 }, execution: { max_parallel_steps: body.parallelSteps ?? 1 }, sandbox: { mode: sandbox.mode, ...(sandbox.mode === 'docker' ? { docker: { image } } : sandbox.mode === 'scranton' ? { windows_mode: windowsMode } : {}) }, checks, setup, ...(checks.length ? {} : { allow_no_checks: true }), approvals: body.approvals ?? { plan: 'always' }, review: { enabled: body.review ?? true } };
    const conflict = configurationConflict(operator, body.models, mask);
    if (conflict) throw fail(400, conflict + ': This setting matches a credential. Remove it before starting.');
    return { operator, extra, trustHost };
  }
  const ownership = pipelineOwnership({ registry, dataDir, children, checkCapacity, safe, read: optional, write: writeJson, closing: () => closing });
  const ownerChecks = new Map();

  async function completeCancel(runDir) {
    let dispatched = false;
    try {
      const spec = await available();
      const deadline = performance.now() + 120000;
      let delay = 150;
      for (;;) {
        if (closing) return;
        // A guarded worker may still be stopping after its server died.
        // Await any dispatched cleanup even when this application closes.
        dispatched = true;
        const timeoutMs = Math.max(1, Math.ceil(deadline - performance.now()));
        const r = await execPipeline(spec, ['cancel', '--run-dir', runDir], { env, timeoutMs });
        const value = r.value;
        if (r.error || !runStatus(value) || value.run_id !== path.basename(runDir)) {
          throw Error(r.error ?? ([value?.failure?.code, value?.failure?.message].filter(Boolean).join(': ') || 'Engine returned no cancellation status'));
        }
        if (terminal.has(value.status)) return;
        if (performance.now() + delay >= deadline) throw Error('The previous owner has not finished');
        dispatched = false;
        await wait(delay, undefined, { signal: runStop.signal });
        delay = Math.min(4800, delay * 2);
      }
    } catch (error) {
      if (closing && !dispatched) return;
      const message = 'Cancellation could not complete: ' + sandboxText(String(error.message)).slice(-8192) + '. Resolve the engine error, then cancel again to retry.';
      return { message, failedAt: new Date().toISOString() };
    }
  }

  function watch(chat, runDir, task) {
    const entry = { chatKey: root(chat), hiveDir: chat.hiveDir, tail: '' };
    children.set(runDir, entry);
    onActivity();
    function detach() {
      if (children.get(runDir) !== entry) return;
      children.delete(runDir);
      onActivity();
    }
    entry.done = task(entry, detach).catch(() => {
      diagnostics.set(runDir, 'Could not verify Pipeline cleanup. Check ownership before retrying.');
    }).finally(() => {
      detach();
      exits.delete(entry.done);
    });
    exits.add(entry.done);
    return entry.done;
  }

  async function cancel(chat, runDir, { explicit = false, background = false } = {}) {
    const ticket = ownership.cancel(chat, runDir, explicit);
    const release = ticket?.then ? await ticket : ticket;
    if (!release) return;
    const done = watch(chat, runDir, (_entry, detach) => ownership.finish(runDir, release, detach, completeCancel, true));
    if (!background) await done;
  }

  const deferred = new Map();
  let draining = false;
  function recoverCancellation(chat, runId) {
    if (!registry || closing || !runId || deferred.size >= 16) return;
    const run = dir(chat, runId);
    if (!ownership.pending(run) || ownership.live(chat, run)) return;
    deferred.set(run, chat);
    if (!draining) void track(drain());
  }
  async function drain() {
    draining = true;
    try {
      for (const [run, chat] of deferred) {
        deferred.delete(run);
        if (closing) break;
        try { await cancel(chat, run); }
        catch { /* Direct inspection reports ownership conflicts. */ }
      }
    } finally { draining = false; }
  }

  async function normalize(chat, runDir, { preview = false, finishing = false } = {}) {
    if (closing || !finishing && ownership.live(chat, runDir)) return;
    const saved = optional(safe(runDir, 'status.json', false));
    const id = path.basename(runDir);
    if (saved ? terminal.has(saved.status) : !startupRow(runDir, id)) return;
    if (saved && ownership.pending(runDir)) {
      if (!finishing) await cancel(chat, runDir, { background: preview && registry });
      return;
    }
    if (saved && saved.status !== 'running') return;
    const current = normalizing.get(runDir);
    if (current) return current;
    const stamp = ownerStamp(runDir);
    const checked = ownerChecks.get(runDir);
    if (preview && checked?.stamp === stamp && checked.until > performance.now()) {
      if (checked.error) throw checked.error;
      return;
    }
    ownerChecks.delete(runDir);
    function rememberCheck(error) {
      ownerChecks.set(runDir, { stamp, error, until: performance.now() + (error ? 5000 : 1000) });
      if (ownerChecks.size > 64) ownerChecks.delete(ownerChecks.keys().next().value);
    }
    const done = (async () => {
      const spec = await available();
      if (closing) return;
      const result = await execPipeline(spec, ['status', '--run-dir', runDir], { env, signal: probeStop.signal });
      if (closing) return;
      if (!saved && result.value?.failure?.code === 'run_active') return rememberCheck();
      if (result.error || !runStatus(result.value) || result.value.run_id !== id)
        throw fail(503, result.error ?? 'Could not inspect Pipeline owner');
      if (result.value.status === 'running') rememberCheck();
    })().catch(error => {
      // Automatic polling backs off even on errors. User actions always
      // consult the engine, and a repaired input invalidates this entry.
      rememberCheck(error);
      throw error;
    }).finally(() => normalizing.delete(runDir));
    normalizing.set(runDir, done);
    return done;
  }
  async function learnOnce(spec, library, queued, signal) {
    const skipped = (reason = 'Skill learning is disabled') => ({ at: new Date().toISOString(), ok: true, result: { skipped: reason } });
    if (!permitsLearning(library)) return skipped();
    // A chat can disappear while another cycle runs. The newest surviving
    // trigger supplies the planner and its pinned route, never saved keys.
    const runDirs = [...queued.keys()].filter(run => fs.existsSync(run));
    if (!runDirs.length) return skipped('No queued runs remain');
    const chosen = runDirs.at(-1), job = queued.get(chosen);
    let extra;
    try {
      const pinned = optional(job.config)?.models ?? null;
      ({ extra } = await credentials(job.models, { only: ['planner'], pinned, signal }));
    } catch (error) {
      if (signal.aborted) return { at: new Date().toISOString(), ok: false, error: 'Skill learner cancelled' };
      const reason = error?.status === 400 ? error.message : 'Check the model and sign in again.';
      return { at: new Date().toISOString(), ok: false, error: 'Skill learning skipped. ' + reason };
    }
    if (!permitsLearning(library)) return skipped();
    if (!fs.existsSync(chosen)) {
      queued.delete(chosen);
      return learnOnce(spec, library, queued, signal);
    }
    const args = ['skills', 'learn', '--library', library, ...runDirs.filter(run => fs.existsSync(run)).flatMap((d) => ['--run-dir', d]), '--config', job.config, '--learner', 'planner', '--real-calls', '--gate', 'core', '--max-seconds', String(LEARN_TIMEOUT_MS / 1000 - 60)];
    return runLearner(spec, args, { ...pipelineChildEnv(env), ...extra }, signal, diagnosticValues()).then((r) => {
      const ok = r.code === 0 && !r.error && object(r.value);
      let result = null;
      if (ok) {
        const hide = diagnosticsMask();
        result = scrub(r.value, hide);
        if (JSON.stringify(result).length > 16384) {
          const { schema, revision, mode } = result;
          result = { schema, revision, mode, truncated: true };
        }
      }
      const message = r.error && r.error !== 'Skill learner returned invalid JSON' ? r.error : String(r.value?.failure?.message ?? r.error ?? `Skill learner exited ${r.code}`);
      return { at: new Date().toISOString(), ok, ...(ok ? { result } : { error: sandboxText(`${message}${r.stderr ? `\n${r.stderr}` : ''}`).trim().slice(-2048) }) };
    }, () => ({ at: new Date().toISOString(), ok: false, error: 'Skill learner could not run' }));
  }
  // One background cycle per project; triggers while it runs merge into one follow-up. Never awaited by run handling.
  function learn(spec, projectId, library, runDir, config, models) {
    const state = learners.get(projectId) ?? { flight: null, next: null, lastLearn: null, stop: null };
    learners.set(projectId, state);
    state.next ??= new Map();
    state.next.set(runDir, { config, models });
    if (state.flight) return;
    // One controller per flight, so cancelLearning(projectId) stops only that project's learner.
    const stop = state.stop = new AbortController(), signal = AbortSignal.any([learnStop.signal, stop.signal]);
    state.flight = (async () => {
      while (state.next && !signal.aborted) {
        const job = state.next; state.next = null;
        try { state.lastLearn = await learnOnce(spec, library, job, signal); }
        catch { state.lastLearn = { at: new Date().toISOString(), ok: false, error: 'Could not start optional skill learning.' }; }
      }
      // Clear in the same turn as observing an empty queue, before callers
      // can enqueue another trigger against a completed flight.
      state.flight = null;
      if (state.stop === stop) state.stop = null;
    })();
  }
  // Drops the pending follow-up, aborts the running cycle and resolves once its child has exited.
  async function cancelLearning(projectId) {
    const state = learners.get(validateId(projectId));
    if (!state) return;
    state.next = null;
    state.stop?.abort();
    await state.flight;
  }
  function afterRun(spec, chat, observedDir, before) {
    if (closing || terminal.has(before?.status)) return;
    const after = optional(safe(observedDir, 'status.json', false));
    // The engine omits the whole skills object when the run ignored the library.
    if (!['succeeded', 'failed'].includes(after?.status) || after.skills?.enabled !== true) return;
    const id = path.basename(observedDir), meta = optional(safe(root(chat), `requests/${id}.json.launch.json`, false));
    if (!meta || meta.demo !== false) return;
    // Recording alone never calls a model.
    const { library, enabled } = skillLibrary(dataDir, chat.projectId), config = safe(root(chat), `requests/${id}.json`, false);
    if (enabled && fs.existsSync(config)) learn(spec, chat.projectId, library, observedDir, config, meta.models);
  }
  async function finishInterrupted(spec, runDir, errorFile) {
    if (closing || !fs.existsSync(runDir)) return;
    const saved = optional(safe(runDir, 'status.json', false));
    if (!terminal.has(saved?.status) && !fs.existsSync(safe(runDir, 'delivery/final-status.json', false))) return;
    // This command refuses unfinished checkpoints. Never replay a model or
    // grant a recovered process the run's credentials.
    const result = await execPipeline(spec, ['resume', '--run-dir', runDir, '--finish-only'], { env, signal: runStop.signal });
    if (result.error || !runStatus(result.value) || result.value.run_id !== path.basename(runDir) ||
        !terminal.has(result.value.status)) throw fail(503, 'Local completion failed');
    fs.rmSync(errorFile, { force: true });
    diagnostics.set(runDir, 'The Pipeline worker exited early. Recovered its saved result locally.');
  }
  function launch(spec, args, runDir, chat, extra, release) {
    if (closing) throw fail(409, 'Server is closing');
    const errorFile = safe(root(chat), 'requests/' + path.basename(runDir) + '.error.json', false);
    const before = fs.existsSync(runDir) ? optional(safe(runDir, 'status.json', false)) : null;
    const child = spawnPipeline(spec, [...args, '--parent-guard'], { ...pipelineChildEnv(env), ...extra });
    void watch(chat, runDir, async (entry, detach) => {
      let confirmed = false;
      try {
        const { code, value, stderr, error } = await monitorPipelineChild(child, {
          label: 'Pipeline process', guarded: true, signal: runStop.signal, graceMs: 5000,
          diagnosticValues: diagnosticValues(),
          onStderr(tail) { entry.tail = tail; },
        });
        entry.tail = stderr || error || '';
        const after = fs.existsSync(runDir) ? optional(safe(runDir, 'status.json', false)) : null;
        confirmed = !error && runStatus(value) && value.run_id === path.basename(runDir) &&
          value.status === after?.status && code === ({ succeeded: 0, failed: 4, rejected: 6, cancelled: 6,
            awaiting_approval: 3, suspended: 5, running: 0 })[value.status];
        if (confirmed || after && JSON.stringify(after) !== JSON.stringify(before)) fs.rmSync(errorFile, { force: true });
        else writeJson(errorFile, scrub({ code, message: sandboxText(String(value?.failure?.message ?? entry.tail)).trim().slice(-8192) || 'Pipeline invocation exited ' + (code ?? 'without a code') }));
        diagnostics.set(runDir, entry.tail);
      } catch { diagnostics.set(runDir, 'Could not record Pipeline invocation result'); }
      try {
        if (!confirmed) {
          try { await finishInterrupted(spec, runDir, errorFile); }
          catch { diagnostics.set(runDir, entry.tail + '\nCould not finish the saved Pipeline result.'); }
        }
        try { await normalize(chat, runDir, { finishing: true }); }
        catch { diagnostics.set(runDir, entry.tail + '\nCould not normalize Pipeline status'); }
        if (confirmed) {
          try { afterRun(spec, chat, runDir, before); }
          catch { diagnostics.set(runDir, entry.tail + '\nCould not start optional skill learning.'); }
        }
      } finally { await ownership.finish(runDir, release, detach, completeCancel); }
    });
  }
  // Track only the part that can hold a chat lease. Model lookup can be
  // slow and needs no lease. A launched child owns release until it exits.
  async function dispatch({ spec, chat, runDir, extra, check }, prepare) {
    const release = await ownership.reserve(chat, runDir, check);
    try {
      if (closing) throw fail(409, 'Server is closing');
      const args = await prepare();
      launch(spec, args, runDir, chat, extra, release);
    } catch (error) {
      release?.();
      throw error;
    }
  }
  async function start(project, chat, body) {
    const key = root(chat);
    interruptReflection(dreaming, chat.projectId);
    // This early rejection saves a model lookup. Admission still reads
    // every record under the registry lock. Only global scans prune briefs.
    if (owned(chat) || pipelinePending(dataDir, chat, registry ? beginBriefs() : undefined)) throw fail(409, 'Chat has a non-terminal Pipeline run');
    starting.add(key);
    try {
      const spec = await available(), cfg = await config(spec, body);
      let projectMemory = [], dreamingWarning = null;
      if (!body.demo && dreaming && cfg.operator) {
        const ceiling = cfg.operator.limits.max_step_attempts ?? 3;
        const cohort = pipelineDreamingCohort(cfg.operator);
        try {
          const dream = dreaming(chat.projectId);
          const memory = dream?.structuredContext() ?? [];
          const cap = dreamingCap(dream, 'pipeline', ceiling, cohort);
          projectMemory = memory;
          if (cap < ceiling) cfg.operator.limits.max_step_attempts = cap;
        } catch { dreamingWarning = 'Optional Dreaming unavailable; using configured retry ceiling without project memory'; }
      }
      // A credential remembered from an unrelated run must not rewrite this request.
      const task = maskValues(body.task, Object.values(cfg.extra ?? {}), '[REDACTED]');
      if (Buffer.byteLength(task) > 32768) throw fail(400, 'Task exceeds 32768 bytes after filtering credentials');
      const planner = body.demo ? null : await modelWindows.resolve(body.models.planner);
      if (closing) throw fail(409, 'Server is closing');
      if (!registry) checkCapacity();
      const runId = randomBytes(6).toString('hex'), runRoot = path.join(key, 'runs'), runDir = path.join(runRoot, runId);
      await track(dispatch({ spec, chat, runDir, extra: cfg.extra }, async () => {
        fs.mkdirSync(key, { recursive: true }); safe(path.dirname(key), 'pipeline');
        safe(key, 'runs', false); fs.mkdirSync(runRoot, { recursive: true });
        const request = path.join(key, 'requests', `${runId}.json`);
        safe(key, 'requests', false);
        if (cfg.operator) {
          // Every real run records its outcome; library.json with mode off makes the engine ignore the library.
          cfg.operator.skills = { enabled: true, library: skillLibrary(dataDir, chat.projectId).library };
          writeJson(request, cfg.operator);
        }
        writeJson(request + '.launch.json', { models: body.demo ? null : body.models, trustHost: cfg.trustHost, demo: Boolean(body.demo), workspaceRoot, task, createdAt: new Date().toISOString() });
        const args = [body.demo ? 'demo' : 'run', '--run-root', runRoot, '--run-id', runId, '--workspace-root', workspaceRoot, '--delivery', body.delivery ?? 'apply'];
        if (body.demo) { args.push('--scenario', cfg.demoScenario, '--sandbox', cfg.sandbox); if (cfg.image) args.push('--image', cfg.image); if (cfg.windowsMode) args.push('--windows-mode', cfg.windowsMode); if (cfg.settings.grounding) args.push('--grounding', cfg.settings.grounding.mode); if (cfg.settings.procedure) args.push('--guidance', String(cfg.settings.procedure.enabled)); if (cfg.settings.conversation) args.push('--conversation'); }
        if (!body.demo) { const taskFile = request + '.task.txt'; writeFileAtomicSync(taskFile, task); args.push('--source', project.workspace, '--task-file', taskFile, '--config', request); if (cfg.trustHost) args.push('--trust-host'); }
        if (!body.demo) {
          const history = context ? context.forPipeline(chat.projectId, chat.id, { redact: sandboxText, projectMemory, recipients: { planner } })
            : buildPipelineHistory({ dataDir, projectId: chat.projectId, chatId: chat.id, redact: sandboxText, projectMemory });
          if (history) {
            const historyFile = path.join(key, 'requests', `${runId}.history.json`);
            writeFileAtomicSync(historyFile, JSON.stringify(history));
            args.push('--history-file', historyFile);
          }
        }
        interruptReflection(dreaming, chat.projectId);
        const started = onStarting(chat, task);
        if (started?.then) await started;
        return args;
      }));
      return { ok: true, runId, ...(dreamingWarning ? { dreamingWarning } : {}) };
    } finally { starting.delete(key); }
  }
  async function inspect(chat, id, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) throw fail(400, 'Invalid event sequence');
    const runDir = dir(chat, id);
    const launchError = optional(safe(root(chat), `requests/${id}.error.json`, false));
    if (launchError && (!fs.existsSync(runDir) ||
        !fs.existsSync(safe(runDir, 'status.json', false)) && !startupRow(runDir, id))) {
      return scrub({ status: null, live: false, usage: null, stepsDone: [], stepsDoneExact: false, launchError,
        events: [], lastSeq: after, hasMore: false, plan: null, review: null, stderrTail: '' }, mask, pipelineView);
    }
    if (!fs.existsSync(runDir)) throw fail(404, 'Pipeline status not found');
    let ownerWarning = '';
    try { await normalize(chat, runDir, { preview: true }); }
    catch (error) {
      if (error.status === 409) ownerWarning = 'Pipeline ownership needs recovery. Showing the saved status without running cleanup.';
      else if (error.status === 503) ownerWarning = 'Could not check the Pipeline owner. Showing the saved status.';
      else throw error;
    }
    // A bound input already appears in the list and accepts cancellation.
    // Return the same task-free preview until the first status is published.
    const status = optional(safe(runDir, 'status.json', false)) ?? (!ownerWarning && startupRow(runDir, id));
    if (!status && ownerWarning) throw fail(503, 'Could not verify the interrupted Pipeline launch. Check the engine and try again.');
    if (!status) throw fail(404, 'Pipeline status not found');
    const readObject = (rel) => { const f = safe(runDir, rel, false); if (!fs.existsSync(f)) return null; if (fs.statSync(f).size > 1024 * 1024) return null; return optional(f); };
    const gate = status.pending?.gate === 'plan' && status.pending;
    const readArtifact = rel => readPipelineHistoryJson(runDir, rel);
    let { plan, planError, planMasked } = gate ? await inspectPlan(runDir, gate) : { plan: readArtifact('artifacts/plan.json') };
    const { skippedEvents, skippedUsage, ...page } = await journal({
      eventFile: safe(runDir, 'events.jsonl', false), ledgerFile: safe(runDir, 'usage.jsonl', false), status,
      after, terminal: terminal.has(status.status), plan, report: readObject('delivery/report.json'),
    });
    let review = null;
    const artifacts = safe(runDir, 'artifacts', false);
    if (fs.existsSync(artifacts)) { const names = fs.readdirSync(artifacts).filter((n) => /^review-\d+\.json$/.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])); if (names.length) review = readArtifact(`artifacts/${names.at(-1)}`); }
    const live = ownership.live(chat, runDir);
    const stderrTail = [ownerWarning, children.get(runDir)?.tail ?? (live ? null : diagnostics.get(runDir)),
      skippedEvents && `Skipped ${skippedEvents} malformed or oversized Pipeline event lines`,
      skippedUsage && `Skipped ${skippedUsage} malformed or oversized Pipeline usage lines`].filter(Boolean).join('\n');
    const queued = !terminal.has(status.status) && ownership.pending(runDir);
    const cancelError = queued && ownerWarning ? { message: ownerWarning } : terminal.has(status.status) ? null : readObject('cancel.error.json');
    if (gate && !planError) {
      const now = readStatus(runDir);
      if (now?.run_id !== id || now.pending?.gate !== gate.gate || now.pending?.digest !== gate.digest) {
        plan = null;
        planError = 'changed';
      }
    }
    const result = scrub({ status, ...page, cancelling: queued && !cancelError, cancelError,
      launchError: live || queued || cancelError || terminal.has(status.status) ||
        status.status === 'suspended' && status.node === 'prepare_workspace' ? null : optional(safe(root(chat), `requests/${id}.error.json`, false)),
      live, plan, review, stderrTail }, mask, pipelineView);
    if (pipelineSample(status, id)) result.status.simulated = true;
    if (planError) result.planError = planError;
    if (plan && (planMasked || result.plan !== plan && JSON.stringify(result.plan) !== JSON.stringify(plan))) result.planMasked = true;
    return result;
  }
  async function action(chat, id, action, body) {
    interruptReflection(dreaming, chat.projectId);
    pipelineFields(body, action === 'decision' ? ['gate', 'decision', 'digest', 'comment'] : []);
    const runDir = dir(chat, id);
    if (action === 'cancel') {
      if (!fs.existsSync(runDir)) throw fail(404, 'Pipeline run not found');
      const before = optional(safe(runDir, 'status.json', false)) || startupRow(runDir, id);
      if (!before) throw fail(404, 'Pipeline status not found');
      if (!registry && !ownership.pending(runDir)) await normalize(chat, runDir);
      if (terminal.has(before.status)) throw fail(409, 'Pipeline run cannot perform this action');
      await track(cancel(chat, runDir, { explicit: true, background: true }));
      return { ok: true };
    }
    await normalize(chat, runDir);
    const status = optional(safe(runDir, 'status.json'));
    if (action === 'decision') {
      if (!['plan', 'delivery'].includes(body.gate) || !['approve', 'reject'].includes(body.decision) || typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest) || body.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > 4000 || body.comment.includes('\0'))) throw fail(400, 'Invalid Pipeline decision');
    }
    function check(current) {
      if (action === 'decision') {
        if (current?.status !== 'awaiting_approval' || current.pending?.gate !== body.gate || current.pending?.digest !== body.digest) throw fail(409, 'Pipeline gate or digest is stale');
      } else if (action !== 'resume' || current?.status !== 'suspended') throw fail(409, 'Pipeline run cannot perform this action');
    }
    check(status);
    if (ownership.live(chat, runDir)) throw fail(409, 'Pipeline process is active');
    const key = root(chat);
    if (starting.has(key)) throw fail(409, 'Pipeline operation is starting');
    starting.add(key);
    try {
      const spec = await available();
      const meta = optional(safe(root(chat), `requests/${id}.json.launch.json`));
      const local = action === 'decision' && (body.gate === 'delivery' || body.decision === 'reject');
      let extra = null, localOnly = false;
      if (meta.models && !local) {
        try {
          const pinned = optional(safe(runDir, 'config.json'))?.models ?? null;
          ({ extra } = await credentials(meta.models, { pinned }));
        }
        catch (error) {
          // A suspended run can have a durable decision despite its earlier
          // status. Only the engine knows which checkpoint must run next.
          localOnly = true;
          if (action !== 'resume') {
            const reason = error.status === 400 ? error.message : 'Check model access and sign in again.';
            throw fail(400, reason + ' Your approval was not recorded. The plan is still waiting.');
          }
        }
      }
      if (closing) throw fail(409, 'Server is closing');
      if (!registry) checkCapacity();
      const args = ['resume', '--run-dir', runDir];
      if (localOnly) args.push('--local-only');
      if (meta.trustHost) args.push('--trust-host');
      if (action === 'decision') { for (const name of ['gate', 'decision', 'digest', 'comment']) if (body[name] !== undefined) args.push(`--${name}=${name === 'comment' ? mask(body[name]) : body[name]}`); }
      await track(dispatch({ spec, chat, runDir, extra, check }, () => args));
      return { ok: true };
    } finally { starting.delete(key); }
  }
  // Yield once per run, including incomplete launches. A long history
  // in a single chat must not block other agents' heartbeats.
  function *removalSteps(chat, includeFiles, verify) {
    if (owned(chat)) throw fail(409, 'Chat has a non-terminal Pipeline run');
    const read = file => {
      verify(file);
      return readPipelineRecord(file);
    };
    const source = includeFiles && path.join(fs.realpathSync.native(dataDir), path.relative(dataDir, root(chat)));
    const targets = [], runs = new Map(), files = new Map();
    const removal = { files, cutoff: BigInt(Date.now() - 2000) * 1000000n };
    const base = source && fs.existsSync(workspaceRoot) && fs.realpathSync.native(workspaceRoot);
    for (const row of pipelineRows(dataDir, chat, undefined, removal)) {
      if (row) {
        const { run_id: id, status } = row;
        if (!terminal.has(status)) throw fail(409, 'Chat has a non-terminal Pipeline run');
        runs.set(id, status);
        if (base) collect(id, status);
      }
      yield;
    }
    if (source) targets.push({ source, directory: true, history: true });
    return { runs, targets, files };

    function collect(id, status) {
      // A refused launch (for example workspace_exists) records an error
      // but never established ownership of a directory with that name.
      const dir = path.join(source, 'runs', id);
      if (status === 'failed') {
        const file = path.join(dir, 'status.json');
        verify(file);
        if (!fs.existsSync(file)) return;
      }
      const meta = read(path.join(source, 'requests', id + '.json.launch.json'));
      if (!meta?.workspaceRoot || path.resolve(meta.workspaceRoot) !== workspaceRoot) return;
      const target = path.join(base, id);
      const run = read(path.join(dir, 'run.json'));
      if (run?.workspace && ![target, path.join(workspaceRoot, id)].includes(run.workspace))
        throw fail(409, 'Pipeline workspace location changed');
      targets.push(...allocationTargets(dir, base, workspaceRoot, id, verify));
    }
  }
  function skills(projectId) {
    const state = learners.get(validateId(projectId));
    return { ...skillLibrary(dataDir, projectId), learning: Boolean(state?.flight), lastLearn: state?.lastLearn ?? null };
  }
  // For one-shot callers: a run's exit handler starts its learner, so wait for those first.
  async function learning(projectId) {
    await Promise.allSettled([...exits]);
    const state = learners.get(validateId(projectId));
    return state?.flight ? { done: state.flight.then(() => state.lastLearn) } : null;
  }
  // One deterministic engine `skills` command (status, journal, configure, ...); exit 2 is invalid input.
  async function skillsCommand(argv) {
    if (closing) throw fail(409, 'Server is closing');
    const spec = await available();
    if (closing) throw fail(409, 'Server is closing');
    const r = await track(execPipeline(spec, ['skills', ...argv], { env, timeoutMs: 60000, signal: probeStop.signal }));
    const message = String(r.value?.failure?.message ?? r.error ?? `engine exited ${r.code}`);
    if (r.code === 2 && r.value?.status === 'error') throw fail(r.value.failure?.code === 'stale_revision' ? 412 : 400, scrub(message));
    if (r.code !== 0 || r.error || !object(r.value) || r.value.status === 'error') throw fail(500, `Skill ${argv[0]} failed: ${scrub(message)}`);
    return scrub(r.value);
  }
  return { capability, buildSandbox, list, beginBriefs, listSteps, recoverCancellation, busy, snapshot, start, inspect, action, artifact, removalSteps, skills, learning, cancelLearning, skillsCommand, owns(chat) { return [...children.values()].some(entry => entry.chatKey === root(chat)); }, get liveCount() { return children.size; },
    liveHives() { return new Set([...children.values()].map(child => child.hiveDir)); },
    async detect(project, body) { pipelineFields(body, []); const spec = await available(); const r = await track(execPipeline(spec, ['detect', '--source', project.workspace], { env, signal: probeStop.signal })); if (r.code !== 0 || !r.value) throw fail(503, 'Pipeline detection failed'); return { git: r.value.git, languages: r.value.languages, ...Object.fromEntries(['checks', 'setup'].map((name) => [name, (r.value[name] ?? []).map(({ argv, ...v }) => ({ ...v, command: formatPipelineCommand(argv) }))])) }; },
    stopLearning() { learnStop.abort(); },
    async close() {
      closing = true;
      probeStop.abort();
      runStop.abort();
      learnStop.abort();
      await Promise.allSettled([...pending, ...sandboxFlights.values(), nativeFlight, buildEntry?.done,
        ...normalizing.values(), ...exits, ...[...learners.values()].map(s => s.flight)]);
      // An in-flight admission or cancellation can hand off to a child
      // while the first set of promises settles.
      while (pending.size || exits.size) await Promise.allSettled([...pending, ...exits]);
      await closeAccounts();
    }
  };
}
