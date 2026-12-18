import { saveAgent, deleteAgent, validateAgentId } from '../core/agents-config.js';
import { AGENT_IDS, ASSISTANT_ID } from '../core/state.js';
import { normalizeWorkflow } from '../core/workflow.js';
import { agentCatalog, catalogRole, resolvePrompt, editablePromptText } from '../core/prompts.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireRunLease, readRunLease, releaseRunLease, runOwnerStatus, localRun, ownerRevision, stopForLease, withRunLease } from '../core/run-lease.js';
import { orphanSnapshot, recoverOrphan } from '../core/run-recovery.js';
import { spawn } from 'node:child_process';
import { superviseTeam } from './team-process.js';
import { ConfigError, loadConfig, PACKAGE_ROOT, THINKING_LEVELS } from '../core/config.js';
import { createTeamJournal } from '../core/team-journal.js';
import { responseSubmitted, validDecision } from '../core/file-control.js';
import { withFsRetry, writeFileAtomicSync } from '../core/util.js';

import { createModelWindows } from '../core/model-windows.js';
import { listRuns, formatThreadContext } from '../core/thread.js';
import { getAuthService } from '../core/auth.js';
import { isLoopbackAddress } from '../core/network.js';
import { interruptReflection, teamDreamingContext } from '../core/dreaming-sources.js';

const TASK_FIELDS = ['request', 'models', 'permissions', 'sandbox', 'trustedHost', 'sandboxImage', 'sandboxNetwork', 'approvals'];
const SCENARIOS = ['happy', 'flaky', 'breaker', 'blocked', 'changes_once', 'security_issues', 'question', 'progress', 'access'];
// Error/blocked invocations can retry; only completed instances stop accepting queued chat.
const CHAT_RECIPIENT_STATES = new Set(['idle', 'thinking', 'working', 'waiting', 'blocked', 'error']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const error = (status, message) => Object.assign(new Error(message), { status });

export function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(value));
}

export async function readBody(req) {
  if (req.headers['x-scranton-client'] !== '1') throw error(403, 'Forbidden');
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) throw error(415, 'Expected application/json');
  if (Number(req.headers['content-length']) > 262144) throw error(413, 'Body too large');
  const text = await new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 262144) { chunks.length = 0; reject(error(413, 'Body too large')); }
      else chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
    req.once('aborted', () => reject(error(400, 'Request aborted')));
  });
  try {
    const value = JSON.parse(text);
    if (!object(value)) throw Error();
    return value;
  } catch { throw error(400, 'Expected a JSON object'); }
}

function agentBody(req) {
  if (req.method === 'DELETE' && !req.headers['transfer-encoding'] && !(Number(req.headers['content-length']) > 0)) return null;
  return readBody(req);
}

export function createControl({ hive, workspace, task = false, runner = spawn, auth = getAuthService(), closeAuth = true, acquire = acquireRunLease, prepareThread = false, fixedWorkspace = false, demoWorkspace, promptsDir, gates, recoveryDocker, onStarting = () => {}, onActivity = () => {}, dreaming, threadContext, modelWindows = prepareThread && threadContext ? createModelWindows() : undefined }) {
  workspace = path.resolve(workspace ?? 'workspace');
  let active = null, launching = null;
  let lastExit = null;
  let closing = false;
  let recoveryError = null;
  let dreamingWarning = null;
  let recovery = null;
  let recoveryToken = null;
  let tryRecoveryAfter = 0, cleanupDelay = 5000;
  function syncOwner(lease) {
    const identity = lease ? JSON.stringify([lease.runId, lease.token, lease.host]) : null;
    if (identity !== recoveryToken) {
      recoveryToken = identity;
      recoveryError = null;
      tryRecoveryAfter = 0;
      cleanupDelay = 5000;
    }
    return identity;
  }
  function recoverGone() {
    if (launching) return Promise.resolve();
    const lease = active ? null : readRunLease(hive);
    const identity = syncOwner(lease);
    if (recovery) return recovery;
    if (!lease || closing || !localRun(lease) || Date.now() < tryRecoveryAfter || runOwnerStatus(hive, lease) !== 'gone') return Promise.resolve();
    tryRecoveryAfter = Infinity;
    recovery = recoverOrphan(hive, lease.runId, "Interrupted: the run's process ended without finishing", recoveryDocker, { automatic: true })
      .then(() => { if (recoveryToken === identity) recoveryError = null; }, (err) => {
        if (recoveryToken !== identity) return;
        // A competing recovery can release its lock without completing.
        if (err.status === 409) tryRecoveryAfter = Date.now() + 1000;
        else {
          recoveryError = err.message;
          if (err.retryableCleanup || ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) {
            tryRecoveryAfter = Date.now() + cleanupDelay;
            cleanupDelay = Math.min(60000, cleanupDelay * 2);
          }
        }
      })
      .finally(() => { recovery = null; });
    return recovery;
  }
  void recoverGone();
  const write = (file, value) => writeFileAtomicSync(path.join(hive, file), `${JSON.stringify({ v: 1, ...value, ts: new Date().toISOString() })}\n`);

  const configuration = (extra = {}, agentDocument) => {
    const config = loadConfig({ cwd: PACKAGE_ROOT, validateWorkflow: false, agentDocument, env: { ...process.env, SCRANTON_DATA: '', SCRANTON_SETTINGS_DIR: promptsDir ? path.dirname(promptsDir) : hive }, flags: { workspace, hive, gates, ...extra } });
    if (promptsDir) config.promptsDir = promptsDir;
    return config;
  };
  // Validate against the same effective role the editor saw. No await between
  // this check and the synchronous file update, even for slow request bodies.
  function agentConfiguration(req, id) {
    const config = configuration();
    const expected = req.headers['if-match'];
    if (expected !== undefined) {
      const role = config.roles.find((r) => r.id === id);
      if (!role || expected !== '"' + catalogRole(config, role).revision + '"') {
        throw error(412, 'This agent changed or was removed. Reload the latest settings before editing again.');
      }
    }
    return config;
  }
  // A dormant config override may only become active when this id is
  // created. Resolve that exact candidate, including its prompt, before
  // publishing. Another role's files are not part of this mutation.
  function writeAgent(config, id, patch, create = false) {
    let result;
    saveAgent(config, id, patch, { create, preview: (document) => {
      try {
        const next = configuration({}, document);
        result = catalogRole(next, next.roles.find(r => r.id === id));
      } catch (err) {
        if (err instanceof ConfigError) throw error(409, err.message);
        throw err;
      }
      if (create && result.toolsPinned && patch.tools) {
        const allowed = new Set(patch.tools);
        if (allowed.size !== result.tools.length || result.tools.some(t => !allowed.has(t))) {
          throw error(409, `Tools for ${id} are pinned by scranton.config.json. Check the configuration before creating this gate.`);
        }
      }
    } });
    return result;
  }

  const journal = createTeamJournal();
  function currentQuestion(strict = false) {
    const id = active?.info.runId;
    if (!id || active.exited) return null;
    try {
      const current = journal(path.join(hive, 'events.jsonl'), id)?.pendingHuman ?? null;
      active.lastQuestion = current;
      return current;
    } catch {
      if (strict) throw error(503, 'Could not verify the current question. Refresh and try again.');
      return active.lastQuestion ?? null;
    }
  }

  function savedState(strict = false) {
    try {
      const read = () => fs.readFileSync(path.join(hive, 'state.json'), 'utf8');
      return JSON.parse(strict ? withFsRetry(read) : read());
    } catch (cause) {
      if (strict && cause.code !== 'ENOENT') throw error(503, 'Could not verify the recipient. Try again in a moment.');
      return null;
    }
  }

  function recordedExit(state) {
    // The control poll can outrun the journal stream. Report the saved position, never infer a result from the exit code.
    return lastExit && state?.v === 1 && state.runId === lastExit.runId &&
      ['finished', 'aborted', 'failed'].includes(state.status) && Number.isSafeInteger(state.lastSeq) && state.lastSeq > 0
      ? { ...lastExit, finishedSeq: state.lastSeq } : lastExit;
  }

  function snapshot() {
    const pendingHuman = currentQuestion();
    let state = savedState();
    const exit = recordedExit(state);
    if (!active || state?.runId !== active.info.runId) state = null;
    const instances = state?.instances ?? {};
    let execution = null;
    let workflow = null;
    let models = Object.fromEntries(AGENT_IDS.map((id) => [id, null]));
    let configurationError = null, agents = [], permissions = 'ask';
    try {
      const config = configuration();
      configurationError = config.workflowWarning;
      permissions = config.permissions;
      execution = { ...config.execution };
      if (execution.conversation !== true) delete execution.conversation;
      if (execution.lead !== true) delete execution.lead;
      workflow = config.workflow;
      agents = config.roles.map(({ id, name, title, kind, builtin, passKeyword, failKeyword }) => ({ id, name, title, kind, builtin, gate: kind === 'gate', ...(passKeyword ? { passKeyword, failKeyword } : {}) }));
      models = Object.fromEntries(Object.entries(config.agents).map(([role, { provider, model }]) => [role, provider && model ? { provider, model } : null]));
    }
    catch (err) { configurationError = err.message; }
    void recoverGone();
    const orphan = active ? null : orphanSnapshot(hive, recoveryError);
    const starting = launching && orphan?.runId === launching.runId ? { ...launching, starting: true } : null;
    return { v: 1, enabled: true, dreamingWarning, workspace, scenarios: SCENARIOS, run: active?.info ?? starting, lastExit: exit, pendingHuman, defaults: { permissions, execution, workflow, models, agents, thinkingLevels: THINKING_LEVELS, configurationError }, instances, sessions: state?.sessions ?? {}, chatAck: state?.chatAck ?? null, recoveryRequired: Boolean(orphan && !starting), orphan: starting ? null : orphan };
  }

  function stop(delay = 15000, expected, revision) {
    function verify(id, current) {
      if (expected !== undefined && expected !== id) throw error(409, 'The run changed. Check again before stopping it.');
      if (revision !== undefined && revision !== current) throw error(412, 'Run ownership changed. Check again before stopping it.');
    }
    if (!active) {
      stopForLease(hive, orphan => {
        if (!orphan?.runId) throw error(409, orphan ? 'Run ownership requires manual recovery' : 'No run is alive');
        const owner = localRun(orphan) ? runOwnerStatus(hive, orphan) : 'unknown';
        verify(orphan.runId, ownerRevision(orphan, owner));
        if (orphan.mode === 'undo') throw error(409, 'Undo is in progress. Wait for it to finish.');
        if (orphan.mode === 'pipeline') throw error(409, 'Cancel this run in the Pipeline panel.');
        if (owner === 'gone') throw error(409, 'The process has ended. Check recovery instead.');
      });
      return Promise.resolve();
    }
    verify(active.info.runId, active.info.revision);
    return active.stop(delay, closing);
  }

  async function start(body) {
    await recoverGone();
    if (active || launching || closing || recovery) throw error(409, 'A run is already alive or the server is closing');
    if (readRunLease(hive)?.mode === 'undo') throw error(409, 'An undo is running in this chat; wait for it to finish or recover it before starting a run.');
    // A task chat runs the Assistant alone: no plan, milestones, gates or demo scenarios.
    const extra = task ? Object.keys(body).filter((key) => !TASK_FIELDS.includes(key)) : [];
    if (extra.length) throw error(400, `Task chats do not take ${extra.join(', ')}; allowed: ${TASK_FIELDS.join(', ')}`);
    if (task && body.models !== undefined && object(body.models) && Object.keys(body.models).some((role) => role !== ASSISTANT_ID)) throw error(400, `Task chats only take a model for ${ASSISTANT_ID}`);
    const demo = body.demo;
    if (demo !== undefined && (!object(demo) || !SCENARIOS.includes(demo.scenario) ||
      (demo.delayMs !== undefined && (!Number.isInteger(demo.delayMs) || demo.delayMs < 0 || demo.delayMs > 5000)))) throw error(400, 'Invalid demo');
    if ((!demo || body.request !== undefined) && (typeof body.request !== 'string' || !body.request.trim() || body.request.length > 32768)) throw error(400, 'Invalid request');
    if (body.workspace !== undefined && (typeof body.workspace !== 'string' || !path.isAbsolute(body.workspace))) throw error(400, 'Workspace must be absolute');
    if (body.maxCycles !== undefined && (!Number.isInteger(body.maxCycles) || body.maxCycles < 1 || body.maxCycles > 50)) throw error(400, 'Invalid maxCycles');
    if (body.maxStalledCycles !== undefined && (!Number.isInteger(body.maxStalledCycles) || body.maxStalledCycles < 1 || body.maxStalledCycles > 10)) throw error(400, 'Invalid maxStalledCycles');
    if (body.milestoneTokenBudget !== undefined && (!Number.isInteger(body.milestoneTokenBudget) || body.milestoneTokenBudget < 0 || body.milestoneTokenBudget > 20000000)) throw error(400, 'Invalid milestoneTokenBudget');
    if (body.noPlan !== undefined && typeof body.noPlan !== 'boolean') throw error(400, 'Invalid noPlan');
    if (body.conversation !== undefined && typeof body.conversation !== 'boolean') throw error(400, 'Invalid conversation');
    if (body.lead !== undefined && typeof body.lead !== 'boolean') throw error(400, 'Invalid lead');
    if (body.permissions !== undefined && !['ask', 'auto', 'bypass'].includes(body.permissions)) throw error(400, 'Invalid permissions');
    const baseConfig = configuration();
    // The CLI refuses the pair too, but only after the child has started; answer before spawning.
    if (body.noPlan === true && (body.lead ?? baseConfig.execution.lead) === true) throw error(400, 'Lead mode needs the Planner: lead cannot be combined with noPlan');
    if (body.sandbox !== undefined && !['scranton', 'docker', 'host'].includes(body.sandbox)) throw error(400, 'Invalid sandbox');
    if (body.trustedHost !== undefined && typeof body.trustedHost !== 'boolean') throw error(400, 'Invalid trustedHost');
    if (body.sandbox === 'host' && body.trustedHost !== true) throw error(400, 'Host execution requires trustedHost:true');
    if (body.trustedHost === true && body.sandbox && body.sandbox !== 'host') throw error(400, 'trustedHost conflicts with sandbox');
    const workflow = normalizeWorkflow(body.workflow === undefined ? baseConfig.workflow : body.workflow, baseConfig.roles.filter((r) => r.kind === 'gate').map((r) => r.id));
    const modelEnv = {};
    if (body.models !== undefined && (!object(body.models) || Object.keys(body.models).some((role) => !Object.hasOwn(baseConfig.agents, role)))) throw error(400, 'Invalid models');
    for (const choice of Object.values(body.models ?? {})) {
      if (!object(choice) || Object.keys(choice).some((key) => !['provider', 'model', 'thinking'].includes(key)) ||
          typeof choice.provider !== 'string' || typeof choice.model !== 'string' ||
          (choice.thinking !== undefined && !THINKING_LEVELS.includes(choice.thinking))) throw error(400, 'Invalid model selection');
    }
    if (body.models !== undefined) {
      const catalog = await auth.listModels();
      for (const [role, choice] of Object.entries(body.models)) {
        if (!catalog.providers.some((p) => p.id === choice.provider && p.signedIn && p.models.some((m) => m.id === choice.model))) throw error(400, 'Invalid model selection');
        const prefix = `SCRANTON_${role.toUpperCase()}`;
        modelEnv[`${prefix}_PROVIDER`] = choice.provider;
        modelEnv[`${prefix}_MODEL`] = choice.model;
        if (choice.thinking !== undefined) modelEnv[`${prefix}_THINKING`] = choice.thinking;
      }
    }
    // Catalog lookup can yield; recheck before acquiring ownership or spawning.
    if (active || launching || closing) throw error(409, 'A run is already alive or the server is closing');
    if (fixedWorkspace && body.workspace !== undefined && path.resolve(body.workspace) !== workspace) throw error(400, 'Workspace belongs to the project');
    const runId = randomUUID();
    const sample = Boolean(demo && demoWorkspace);
    const ws = sample ? demoWorkspace(runId) : body.workspace ?? workspace;
    if (!sample) fs.mkdirSync(ws, { recursive: true });
    const mode = demo ? 'demo' : 'run';
    const args = [path.join(PACKAGE_ROOT, 'bin', 'scranton.js'), ...(task ? ['agent', ASSISTANT_ID] : [mode])];
    if (demo) args.push('--scenario', demo.scenario, '--delay', String(demo.delayMs ?? 600));
    else if (body.request.length <= 4000) args.push('--', body.request);
    // parseArgs accepts options after positionals, but not after the -- terminator.
    // Conversation mode publishes the Assistant's final report as run_reply, which later turns read back.
    const options = task ? ['--single-hive', '--hive', hive, '--workspace', ws, '--conversation']
      : ['--gates', workflow.gates.map((stage) => stage.join('+')).join(','), '--single-hive', '--hive', hive, '--workspace', ws, '--on-breaker', 'hive'];
    if (body.permissions !== undefined) options.push('--permissions', body.permissions);
    if (body.maxCycles !== undefined) options.push('--max-cycles', String(body.maxCycles));
    if (body.maxStalledCycles !== undefined) options.push('--max-stalled', String(body.maxStalledCycles));
    if (body.milestoneTokenBudget !== undefined) options.push('--milestone-tokens', String(body.milestoneTokenBudget));
    if (body.noPlan) options.push('--no-plan');
    if (body.conversation !== undefined) options.push(body.conversation ? '--conversation' : '--no-conversation');
    if (body.lead !== undefined) options.push(body.lead ? '--lead' : '--no-lead');
    if (body.maxParallel !== undefined) {
      if (!Number.isInteger(body.maxParallel) || body.maxParallel < 1 || body.maxParallel > 32) throw error(400, 'maxParallel must be an integer from 1 to 32');
      options.push('--parallel', String(body.maxParallel));
    }
    if (body.sandbox !== undefined) options.push('--sandbox', body.sandbox);
    if (body.trustedHost === true) options.push('--trusted-host');
    if (body.sandboxImage !== undefined) {
      if ((body.sandbox ?? (body.trustedHost ? 'host' : baseConfig.execution.sandbox.mode)) !== 'docker') throw error(400, 'sandboxImage requires docker sandbox');
      if (typeof body.sandboxImage !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(body.sandboxImage)) throw error(400, 'Invalid sandboxImage');
      options.push('--sandbox-image', body.sandboxImage);
    }
    if (body.sandboxNetwork !== undefined) {
      if (!['allow', 'bridge', 'none'].includes(body.sandboxNetwork)) throw error(400, 'Invalid sandboxNetwork');
      options.push('--sandbox-network', body.sandboxNetwork === 'bridge' ? 'allow' : body.sandboxNetwork);
    }
    if (body.approvals !== undefined) {
      const approval = body.approvals;
      if (!object(approval) || Object.keys(approval).some(key => !['tools', 'timeoutSeconds'].includes(key)) ||
          !Array.isArray(approval.tools) || !approval.tools.every(tool => typeof tool === 'string' && ['read', 'write', 'edit', 'bash', 'powershell', 'grep', 'find', 'ls', 'agent_chat'].includes(tool)) ||
          new Set(approval.tools).size !== approval.tools.length) throw error(400, 'Invalid approvals');
      if (approval.timeoutSeconds !== undefined && (!Number.isInteger(approval.timeoutSeconds) || approval.timeoutSeconds < 1 || approval.timeoutSeconds > 86400)) throw error(400, 'approvals.timeoutSeconds must be an integer from 1 to 86400');
      options.push('--approve', approval.tools.join(','));
      if (approval.timeoutSeconds !== undefined) options.push('--approval-timeout', String(approval.timeoutSeconds));
    }
    let recipients;
    if (!demo) {
      const launchConfig = loadConfig({ cwd: PACKAGE_ROOT, env: { ...process.env, ...modelEnv, SCRANTON_DATA: '', SCRANTON_SETTINGS_DIR: baseConfig.settingsDir }, flags: { workspace: ws, hive, gates: workflow.gates.map((s) => s.join('+')).join(','), sandbox: body.sandbox, trustedHost: body.trustedHost, sandboxImage: body.sandboxImage, sandboxNetwork: body.sandboxNetwork === 'bridge' ? 'allow' : body.sandboxNetwork, permissions: body.permissions, approve: body.approvals?.tools.join(','), approvalTimeout: body.approvals?.timeoutSeconds } });
      if (prepareThread && threadContext) {
        const [planner, developer] = await Promise.all((task ? [ASSISTANT_ID, ASSISTANT_ID] : ['michael', 'dwight']).map((id) => modelWindows.resolve(launchConfig.agents[id].modelSetting.value)));
        recipients = { planner, developer };
      }
    }
    let memory = '';
    dreamingWarning = null;
    if (!demo && dreaming) {
      try {
        const dream = dreaming();
        interruptReflection(() => dream);
        const context = dream?.context() ?? '';
        // Progress checks, not learned fixed cycle caps, bound Team retries.
        memory = context;
      } catch { dreamingWarning = 'Optional Dreaming unavailable; using configured retry ceiling without project memory'; }
    }
    args.splice(2, 0, ...options);
    const info = { mode, request: body.request ?? (demo?.scenario === 'question' ? 'How does the Team orchestrator handle a request?' : 'Build a tiny todo CLI'), workspace: ws, startedAt: new Date().toISOString(), runId, exitCode: null };
    if (active || launching || closing) throw error(409, 'A run is already alive or the server is closing');
    let lease;
    launching = info;
    try {
      lease = acquire(hive, info);
      if (lease?.then) lease = await lease;
    }
    catch (err) { if (err.code === 'EEXIST') throw error(409, readRunLease(hive)?.mode === 'undo' ? 'An undo is running in this chat; wait for it to finish or recover it before starting a run.' : 'Hive is owned by another run; stop it or recover ownership first'); throw err; }
    finally { launching = null; }
    let child, env;
    const requestFile = path.join(hive, 'control', 'request.json');
    const removeRequest = () => {
      if (!fs.existsSync(requestFile)) return;
      withRunLease(hive, current => {
        if (!current || current.token === lease.token) withFsRetry(() => fs.rmSync(requestFile, { force: true }));
      });
    };
    try {
      interruptReflection(dreaming);
      onStarting(info);
      if (active || closing) throw error(409, 'A run is already alive or the server is closing');
      // Only after admission. Never reuse sample files or redirect to the project.
      if (sample) {
        if (demoWorkspace(runId) !== ws) throw error(409, 'Demo location changed');
        fs.mkdirSync(ws, { mode: 0o700 });
      }
      try { removeRequest(); } catch (err) { if (!demo && body.request.length > 4000) throw err; }
      if (!demo && body.request.length > 4000) {
        try { writeFileAtomicSync(requestFile, JSON.stringify({ v: 1, request: body.request })); }
        catch (err) {
          try { withFsRetry(() => fs.rmSync(`${requestFile}.${process.pid}.tmp`, { force: true })); } catch {}
          throw error(500, `Cannot write request file: ${err.message}`);
        }
        args.splice(2, 0, '--request-file', requestFile);
      }
      if (prepareThread && !demo) {
        const file = path.join(hive, 'control', 'thread-context.json');
        const pack = threadContext?.({ memory, recipients });
        writeFileAtomicSync(file, JSON.stringify(pack ? { v: 3, text: pack.text, developer: pack.developer } : { v: 1, text: teamDreamingContext(formatThreadContext(listRuns(hive), { maxChars: 8000 }), memory) }));
        args.splice(2, 0, '--thread-context', file);
      }
      env = { ...process.env, ...modelEnv, ...(demo ? { SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: demo.scenario, SCRANTON_FAKE_DELAY_MS: String(demo.delayMs ?? 600) } : {}), SCRANTON_PROMPTS_DIR: baseConfig.promptsDir, SCRANTON_SETTINGS_DIR: baseConfig.settingsDir, SCRANTON_DATA: '', SCRANTON_RUN_ID: info.runId, SCRANTON_PARENT_GUARD: '1', SCRANTON_RUN_LEASE: lease.token };
      child = runner(process.execPath, args, { cwd: PACKAGE_ROOT, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    } catch (err) {
      // Cleanup must not replace the launch error.
      try { removeRequest(); } catch {}
      try { releaseRunLease(hive, lease.token); } catch {}
      throw err;
    }
    active = superviseTeam({ hive, lease, child, info, env, removeRequest, onExit(exit, warning) {
      lastExit = exit;
      active = null;
      if (warning) {
        const current = readRunLease(hive);
        if (current?.token === lease.token) {
          syncOwner(current);
          recoveryError = warning;
        }
      }
      onActivity();
    } });
    return child.pid;
  }

  return {
    snapshot,
    get activeRun() { return active?.info ?? null; },
    get pendingHuman() { return currentQuestion(); },
    get lastExit() { return lastExit ? recordedExit(savedState()) : null; },
    recoverGone,
    async handle(req, res, pathname) {
      try {
        if (!isLoopbackAddress(req.socket.remoteAddress)) throw error(403, 'Forbidden peer');
        if (req.headers['x-scranton-client'] !== '1') throw error(403, 'Forbidden');
        const origin = req.headers.origin;
        const port = req.socket.localPort;
        const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
        if (origin !== undefined && origin !== `http://${host}:${port}`) throw error(403, 'Forbidden origin');
        if (req.method === 'GET' && pathname === '/api/auth') {
          const accounts = await auth.listAccounts();
          auth.checkRenewals?.(accounts);
          return json(res, 200, { accounts, login: auth.getLogin() });
        }
        if (req.method === 'GET' && pathname === '/api/models') return json(res, 200, await auth.listModels());
        if (req.method === 'GET' && pathname === '/api/auth/providers') return json(res, 200, await auth.listProviders());
        if (pathname === '/api/agents' && req.method === 'GET') return json(res, 200, agentCatalog(configuration()));
        if (pathname === '/api/agents' && req.method === 'POST') {
          const body = await readBody(req), config = configuration();
          return json(res, 201, { ok: true, agent: writeAgent(config, body.id, body, true) });
        }
        const agentRoute = /^\/api\/agents\/([^/]+)$/.exec(pathname);
        if (agentRoute && ['PATCH', 'DELETE'].includes(req.method)) {
          const id = validateAgentId(agentRoute[1]);
          const body = await agentBody(req);
          const config = agentConfiguration(req, id);
          if (req.method === 'DELETE') {
            // A missing gate elsewhere in the workflow must not disable
            // deletion protection for every remaining stage.
            const stages = config.workflow?.gates;
            let workflow;
            if (Array.isArray(stages)) {
              try { workflow = normalizeWorkflow(config.workflow, stages.flat().filter(name => typeof name === 'string')); }
              catch { /* Malformed stage shapes must still allow settings recovery. */ }
            }
            if (!AGENT_IDS.includes(id) && workflow?.gates.some(stage => stage.includes(id))) {
              throw error(409, `Configured workflow still names gate: ${id}`);
            }
            deleteAgent(config, id);
            return json(res, 200, { ok: true });
          }
          return json(res, 200, { ok: true, agent: writeAgent(config, id, body) });
        }
        const promptRoute = /^\/api\/agents\/([^/]+)\/prompt$/.exec(pathname);
        if (promptRoute && ['PUT', 'DELETE'].includes(req.method)) {
          const id = validateAgentId(promptRoute[1]);
          const body = await agentBody(req);
          const config = agentConfiguration(req, id);
          if (!Object.hasOwn(config.agents, id)) throw error(404, 'Unknown agent');
          if (!resolvePrompt(config, id).editable) throw error(409, 'Prompt is pinned by configuration');
          const file = path.join(config.promptsDir, `${id}.md`);
          if (req.method === 'DELETE') {
            fs.rmSync(file, { force: true });
          } else {
            if (Object.keys(body).some((k) => k !== 'text') || typeof body.text !== 'string' || !body.text.trim()) throw error(400, 'Expected non-empty prompt text');
            if (Buffer.byteLength(body.text) > 32768) throw error(413, 'Prompt exceeds 32 KiB');
            const text = editablePromptText(id, body.text.trim());
            if (!text) throw error(400, 'Expected non-empty prompt text');
            writeFileAtomicSync(file, text + '\n');
          }
          return json(res, 200, { ok: true });
        }
        const body = await readBody(req);
        const fields = { '/api/auth/key': ['provider', 'key'], '/api/providers': ['id', 'label', 'baseUrl', 'api', 'models', 'key'], '/api/providers/discover': ['baseUrl', 'api', 'key'], '/api/providers/remove': ['id'] }[pathname];
        if (fields && Object.keys(body).some((k) => !fields.includes(k))) throw error(400, 'Unexpected request field');
        if (pathname === '/api/auth/key') { await auth.setApiKey(body.provider, body.key); return json(res, 202, { ok: true }); }
        if (pathname === '/api/providers/discover') return json(res, 200, await auth.discoverModels(body));
        if (pathname === '/api/providers') { await auth.addProvider(body); return json(res, 202, { ok: true }); }
        if (pathname === '/api/providers/remove') { await auth.removeProvider(body.id); return json(res, 202, { ok: true }); }
        if (pathname === '/api/auth/login') return json(res, 202, auth.startLogin(body.provider));
        if (pathname === '/api/auth/login/open') {
          if (Object.keys(body).some((key) => key !== 'id')) throw error(400, 'Only a login session ID is accepted');
          await auth.openLogin(body.id);
          return json(res, 202, { ok: true });
        }
        if (pathname === '/api/auth/login/input') { auth.input(body.id, body.value); return json(res, 202, { ok: true }); }
        if (pathname === '/api/auth/login/cancel') { await auth.cancel(body.id); return json(res, 202, { ok: true }); }
        if (pathname === '/api/auth/logout') { await auth.logout(body.provider); return json(res, 202, { ok: true }); }
        if (pathname === '/api/runs') return json(res, 202, { ok: true, pid: await start(body) });
        const revision = req.headers['if-match'];
        const match = revision === undefined ? undefined : /^"([a-f0-9]{64})"$/.exec(revision)?.[1] ?? '';
        if (pathname === '/api/runs/stop') {
          if (Object.keys(body).some(key => key !== 'runId')) throw error(400, 'Only the run ID is accepted');
          stop(15000, body.runId, match);
          return json(res, 202, { ok: true });
        }
        if (pathname === '/api/runs/release') {
          if (recovery) throw error(409, 'Recovery is already in progress. Try again in a moment.');
          if (active || launching || closing || !body.runId || Object.keys(body).some((key) => key !== 'runId')) throw error(409, 'No matching orphan exists');
          const lease = readRunLease(hive);
          syncOwner(lease);
          try {
            const warnings = await recoverOrphan(hive, body.runId, 'Released by the user', recoveryDocker, { revision: match });
            recoveryError = null;
            onActivity();
            return json(res, 200, { ok: true, warnings });
          } catch (err) { if (![409, 412].includes(err.status)) recoveryError = err.message; throw err; }
        }
        if (!active || active.exited) throw error(409, 'Run is not active');
        return withRunLease(hive, lease => {
          active.verify(lease);
          if (match !== undefined && match !== active.info.revision) throw error(412, 'The run changed. Review it before sending again.');
          if (pathname === '/api/chat') {
            if (body.runId !== active.info.runId) throw error(409, 'Run is not active');
            if (typeof body.to !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(body.to)) throw error(400, 'Invalid recipient');
            if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 16000) throw error(400, 'Chat text must contain 1 to 16000 characters');
            const state = savedState(true);
            const instances = state?.runId === active.info.runId ? state?.instances ?? {} : {};
            const instance = Object.hasOwn(instances, body.to) ? instances[body.to] : null;
            if (!instance || !CHAT_RECIPIENT_STATES.has(instance.status)) throw error(409, 'Recipient is unknown or terminal');
            const dir = path.join(hive, 'control', 'chat');
            fs.mkdirSync(dir, { recursive: true });
            if (fs.readdirSync(dir).length >= 1000) throw error(429, 'Chat queue is full');
            const id = randomUUID();
            write(`control/chat/${id}.json`, { id, runId: active.info.runId, from: 'human', to: body.to, text: body.text });
            return json(res, 202, { ok: true, id, delivery: 'queued' });
          }
          const pending = currentQuestion(true);
          if (!pending) throw error(409, 'No human answer is pending');
          if (body.runId !== undefined || body.requestSeq !== undefined) {
            if (body.runId !== pending.runId || body.requestSeq !== pending.requestSeq)
              throw error(409, 'The question changed. Review it before answering.');
          }
          if (responseSubmitted(hive, pending.runId, pending.requestSeq))
            throw error(409, 'An answer was already submitted.');
          if (!Array.isArray(pending.options) || !validDecision(body, pending.options)) throw error(400, 'Invalid decision or feedback');
          write('human/response.json', { runId: pending.runId, requestSeq: pending.requestSeq, decision: body.decision, ...(body.feedback !== undefined ? { feedback: body.feedback } : {}) });
          json(res, 202, { ok: true });
        });
      } catch (err) {
        if (!err.status && err.code === 'EBUSY') return json(res, 503, { error: 'Control is busy. Check again in a moment.' });
        const status = err.status ?? (pathname === '/api/runs' && err instanceof ConfigError ? 400 : 500);
        json(res, status, { error: status === 500 && !err.status ? 'Control operation failed' : err.message });
      }
    },
    async close() {
      closing = true;
      const stopping = active ? stop(5000) : Promise.resolve();
      await Promise.all([closeAuth ? auth.close() : undefined, stopping, recovery]);
    }
  };
}
