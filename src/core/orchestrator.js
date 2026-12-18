import { codeModeRole, runMcpProfile } from './mcp/config.js';
import { verifyIsolation } from './code-mode/runner.js';
import { auditRole, BUILTIN_ROLES } from './agents-config.js';
import { activeRoles, normalizeWorkflow, PASS_KEYWORDS, ROLE_NAMES, GATE_ROLES, promptName, roleInSentence } from './workflow.js';
import { stagePrompt, promptAudit, resolvePrompt, promptForRun } from './prompts.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_MAX_STALLED_CYCLES, DEFAULT_MILESTONE_TOKEN_BUDGET } from './config.js';
import { normalizeFailure, snapshotFingerprint, sharedFingerprint } from './progress.js';
import { amount } from './usage.js';
import { runDag } from './scheduler.js';
import { ChatRouter } from './chat-router.js';
import { createDurableRuntime } from './durable/index.js';
import { createSandbox, createOwnedDirectory, credentialLocations, hardenCredentials, credentialHardening } from './sandbox-native/index.js';
import { createSandbox as createDockerSandbox } from './sandbox-docker/index.js';
import { pollStop, rejectResponse, waitForResponse } from './file-control.js';
import { EventRecorder } from './events.js';
import { readRunLease } from './run-lease.js';
import { HITL_OPTIONS, createTerminalHitl, isInteractive } from './hitl.js';
import { Hive } from './hive.js';
import { breakerReason, dwightMessage, gateBugReport, handoffBody, humanNote, integrationCheckBody, planRequestBody, progressRequestBody, summaryLine } from './messages.js';
import { startAgent, agentAppVersion, readAgentHistory } from './agent/index.js';
import { runLead, LEAD_KEYWORDS } from './lead.js';
import { ORCHESTRATION_TOOLS } from './tools/schema.js';
import { fallbackPlan, parsePlan, planToMarkdown } from './plan.js';
import { clip, excerpt, oneLine } from './util.js';
import { safePath, resolveIsolationRoot } from './worktree.js';
import { canWriteOutside, containsPath, createAccess } from './access.js';
import { discoverInstructions } from './instructions.js';
import { checksImproved, goalChecks, goalChecksInstruction, goalReportExcerpt, goalReportProse, goalShellTrace } from './goal-progress.js';

/** Thrown to unwind the run on a human abort or Ctrl+C. */
class RunAborted extends Error {
  constructor(message, { signaled = false } = {}) {
    super(message);
    this.signaled = signaled;
  }
}

class GoalPaused extends Error {}

/**
 * The orchestrator: plans with the Planner, hands work between the Developer and the gates through the Hive,
 * counts failed cycles, trips the circuit breaker and asks the human.
 *
 * Options: config, request handling flags (noPlan, onBreaker 'ask'|'abort'|'skip'), `hitl(ctx, {signal})`
 * to inject decisions, `listener(event)` for live output, `extraEnv` for the agent invocations, stdin/stdout.
 */
export class Orchestrator {
  constructor({ config, verifyGoal = false, goalProgress = null, noPlan = false, onBreaker = config.onBreaker ?? 'ask', hitl = null, listener = null, extraEnv = {}, stdin = process.stdin, stdout = process.stdout, startRunner = startAgent, sandboxFactory = createSandbox, dockerSandboxFactory = createDockerSandbox, runtimeFactory = createDurableRuntime, protectCredentials = hardenCredentials, home, threadContext = '', developerContext = '' }) {
    this.config = config;
    this.verifyGoal = verifyGoal;
    this.goalProgress = goalProgress;
    this.home = home;
    this.conversation = config.execution?.conversation === true;
    this.roles = structuredClone(config.roles ?? BUILTIN_ROLES);
    if (this.conversation) this.roles.find((r) => r.id === 'michael').keywords = ['PLAN_READY', 'ANSWER_READY', 'REPORT_READY', 'PROGRESS', 'STALLED'];
    this.reports = new Map();
    this.milestoneReasons = new Map();
    this.roleMap = Object.fromEntries(this.roles.map((r) => [r.id, r]));
    this.names = Object.fromEntries(this.roles.map((r) => [r.id, r.name]));
    this.passes = Object.fromEntries(this.roles.map((r) => [r.id, r.passKeyword]));
    this.gates = this.roles.filter((r) => r.kind === 'gate').map((r) => r.id);
    this.workflow = normalizeWorkflow(config.workflow, this.gates);
    this.legacyGates = JSON.stringify(this.workflow.gates) === '[["angela"]]';
    this.threadContext = threadContext;
    this.developerContext = developerContext;
    this.startRunner = startRunner;
    this.sandboxFactory = sandboxFactory;
    this.dockerSandboxFactory = dockerSandboxFactory;
    this.runtimeFactory = runtimeFactory;
    this.protectCredentials = protectCredentials;
    this.invocations = new Map();
    // Per instance: the durable workflow of its last invocation and that session's context use.
    this.sessions = new Map();
    this.milestoneTokens = new Map();
    this.humanPending = 0;
    this.scheduleListeners = new Set();
    this.noPlan = noPlan;
    this.onBreaker = onBreaker;
    this.hitl = hitl;
    this.extraEnv = extraEnv;
    this.stdin = stdin;
    this.stdout = stdout;
    this.hive = new Hive(config.hiveDir);
    // Older launchers supplied only the parent lease. Its ID must also
    // identify the journal, prompts, and approval requests in this worker.
    let runId = verifyGoal ? undefined : extraEnv.SCRANTON_RUN_ID || undefined;
    if (!runId && extraEnv.SCRANTON_PARENT_GUARD === '1') {
      const lease = readRunLease(this.hive.dir);
      if (lease?.token && lease.token === extraEnv.SCRANTON_RUN_LEASE) runId = lease.runId;
    }
    this.rec = new EventRecorder({ hiveDir: this.hive.dir, runId });
    if (listener) this.rec.subscribe(listener);
    this.aborting = null;
    this.active = new Map();
    this.instances = new Map();
    this.humanTail = Promise.resolve();
    this.abortController = new AbortController();
    this.prompts = {};
    this.cleanupComplete = true;
  }

  get runId() {
    return this.rec.runId;
  }

  /** Ctrl+C: kill the active agent and unwind; run() then emits run_finished(aborted). */
  abort(reason = 'Interrupted by the user (Ctrl+C)') {
    this.stopRequested = true;
    this.#cancel(reason);
  }

  #cancel(reason) {
    this.aborting ??= reason;
    this.rec.live?.close();
    this.abortController.abort();
    for (const runner of this.active.values()) void runner.kill('user');
  }

  emit(type, fields) {
    if (this.conversation && fields?.milestoneId && fields.reason && ['cycle_result', 'hitl_request', 'milestone_finished'].includes(type)) this.milestoneReasons.set(fields.milestoneId, String(fields.reason).slice(0, 1000));
    if (type === 'run_started' && !this.conversation) {
      fields = { ...fields, execution: { ...fields.execution } };
      delete fields.execution.conversation;
    }
    if (type === 'run_started' && !this.lead && fields.execution && Object.hasOwn(fields.execution, 'lead')) {
      fields = { ...fields, execution: { ...fields.execution } };
      delete fields.execution.lead;
    }
    if (type === 'run_started') fields = { ...fields, permissions: this.config.permissions ?? 'ask' };
    this.access?.observe(type, fields);
    const event = this.rec.emit(type, fields);
    this.goalProgress?.observe(event);
    return event;
  }

  log(level, message) {
    this.emit('log', { level, message });
  }

  #checkAbort() {
    if (this.aborting) throw new RunAborted(this.aborting, { signaled: true });
  }

  #checkGoalBudget() {
    if (!this.goalProgress || this.goalProgress.goal.tokenLimit === null) return;
    const { used, limit } = this.goalProgress.budget;
    if (used < limit) return;
    const reason = `Goal token budget exhausted (${used} recorded of ${limit}).`;
    this.goalProgress.pause('budget', reason, 'Extend the goal budget explicitly with --extend-tokens.');
    throw new GoalPaused(reason);
  }

  async #goalFingerprint() {
    return this.worktrees ? snapshotFingerprint(this.worktrees.integrated) : await sharedFingerprint(this.config.workspace, this.hive.dir);
  }

  async #checkGoalWorkspace(fingerprint) {
    if (!this.goalProgress || !this.worktrees) return;
    const current = await this.worktrees.collect(this.config.workspace, this.worktrees.integrated, { initial: true });
    if (snapshotFingerprint(current) === fingerprint) return;
    const reason = 'The project workspace changed outside the Team run before final QA could verify it.';
    this.goalProgress.pause('workspace_changed', reason, 'Resume to revalidate the saved milestones against the current files.');
    throw new GoalPaused(reason);
  }

  setStatus(agent, status, activity, instanceId, toolResult) {
    this.emit('agent_status', { agent, status, activity: ['error', 'blocked'].includes(status) ? clip(String(activity ?? '').split(/\r?\n/)[0], 300) : clip(activity, 80),
      ...(instanceId ? { instanceId } : {}), ...(toolResult && { toolResult }) });
  }

  async run(request, { approvalOwner, threadContext = this.threadContext, developerContext = this.developerContext } = {}) {
    const { config } = this;
    let result = { status: 'failed', summary: '', signaled: false };
    this.request = String(request).trim();
    this.threadContext = typeof threadContext === 'string' ? threadContext : '';
    this.developerContext = '';
    for (const line of (typeof developerContext === 'string' ? developerContext.trim() : '').split(/\r?\n/)) {
      if (this.developerContext.length + line.length + 1 > 8100) break;
      this.developerContext += `${line}\n`;
    }
    this.developerContext = this.developerContext.trimEnd();
    try {
      fs.mkdirSync(config.workspace, { recursive: true });
      this.hive.init();
      this.rec.start();
    } catch (err) {
      return { runId: this.runId, status: 'failed', summary: `cannot prepare workspace/hive: ${err.message}`, signaled: false };
    }
    let started = false, stopTimer;
    this.lead = config.execution?.lead === true && !this.standaloneAgent;
    if (this.lead) this.roleMap.michael.keywords = [...LEAD_KEYWORDS];
    // Skipping planning still needs the Planner's audited prompt for progress checks.
    const roles = this.standaloneAgent ? [this.standaloneAgent] : activeRoles(config);
    let mcpWarning;
    this.mcp = this.mcpPrivateEnv = undefined;
    try {
      const profile = await runMcpProfile(config, roles, this.extraEnv);
      this.mcpPrivateEnv = profile?.privateEnv;
      if (profile?.status.some(server => server.issue)) mcpWarning = 'Some MCP servers need credentials. Check Settings → MCP or scranton mcp list.';
      if (profile?.servers.length) {
        if (await verifyIsolation()) this.mcp = profile;
        else mcpWarning = 'Code Mode disabled because the JavaScript sandbox is unavailable.';
      }
    } catch { mcpWarning = 'Code Mode disabled. Check your personal mcp.json with scranton mcp list.'; }
    const auditedRoles = roles.map(id => {
      const agent = config.agents[id];
      const tools = agent.tools.filter(name => name !== 'codemode');
      if (this.lead && id === 'michael') tools.push(...ORCHESTRATION_TOOLS);
      if (this.mcp && codeModeRole(id, agent)) tools.push('codemode');
      return auditRole({ ...this.roleMap[id], tools });
    });
    try {
    try {
      this.goalProgress?.begin(this.runId);
      this.#checkGoalBudget();
      if (this.lead && this.noPlan) throw new Error('Lead mode needs the Planner; it cannot run without planning (noPlan)');
      stopTimer = pollStop(this.hive.dir, this.runId, (reason) => this.abort(reason), (level, message) => this.log(level, message));
      this.promptSnapshot = Object.fromEntries(roles.map((id) => [id, promptForRun(id, resolvePrompt(config, id))]));
      // The staged text is what the audit hashes, so the lead section is part of the Planner's prompt hash.
      if (this.lead && this.promptSnapshot.michael) this.promptSnapshot.michael.text += '\n\n' + fs.readFileSync(new URL('../../agents/michael/LEAD.md', import.meta.url), 'utf8').trim();
      else if (this.conversation && this.promptSnapshot.michael) this.promptSnapshot.michael.text += '\n\n## Conversation mode\n\nThe "Required answer" section of each request decides between a plan ([PLAN_READY]), a direct answer ([ANSWER_READY]) and a report ([REPORT_READY]). This overrides any earlier rule to always reply with a plan.';
      if (this.mcp && this.promptSnapshot.michael) {
        this.promptSnapshot.michael.text += '\n\nFor requests that need MCP, assign the calls to the Developer. The Developer has Code Mode for personal MCP servers. Do not claim a result until it is reported. Reviewers cannot call MCP.';
      }
      if (config.execution?.isolation === 'worktree') {
        const { WorktreeManager } = await import('./worktree.js');
        this.worktrees = new WorktreeManager({ workspace: config.workspace, hiveDir: this.hive.dir, runId: this.runId, recoverable: Boolean(this.goalProgress) });
        await this.worktrees.init({ signal: this.abortController.signal });
        this.#checkAbort();
      }
      this.instructions = discoverInstructions(config.workspace, { enabled: config.agentsMd !== false, snapshot: this.worktrees?.initial, snapshotWarnings: this.worktrees?.instructionWarnings, scratchDir: path.join(this.hive.dir, 'instruction-discovery'), exclude: [this.hive.dir] });
      const prompts = promptAudit(config, this.promptSnapshot);
      this.emit('run_started', { instructions: this.instructions.summary, request: this.request, workspace: config.workspace, maxFailedCycles: config.maxFailedCycles, maxStalledCycles: config.maxStalledCycles ?? DEFAULT_MAX_STALLED_CYCLES, milestoneTokenBudget: config.milestoneTokenBudget ?? DEFAULT_MILESTONE_TOKEN_BUDGET, execution: { ...config.execution, workflow: this.workflow }, roles: auditedRoles, prompts });
      started = true;
      const feedback = this.goalProgress?.goal.humanFeedback ?? this.goalProgress?.state.humanFeedback;
      this.access = createAccess({ permissions: config.permissions ?? 'ask', home: this.home, hiveDir: this.hive.dir, dataDir: config.dataDir ?? config.settingsDir, env: { ...process.env, ...this.extraEnv }, humanTexts: [this.request, ...(feedback ? [feedback] : [])], isolationRoot: resolveIsolationRoot({ hiveDir: this.hive.dir }), emit: (type, fields) => this.emit(type, fields) });
      if (mcpWarning) this.log('warn', mcpWarning);
      for (const warning of this.instructions.warnings) this.log('warn', warning.message);
      this.#checkAbort();
      for (const w of config.warnings ?? []) this.log('warn', w);
      this.#prepare();
      this.approvalOwner = approvalOwner;
      this.runtime = await this.runtimeFactory({ hiveDir: this.hive.dir, markerDir: path.join(this.hive.dir, 'agent-step-markers'), executorId: `run:${this.runId}`, appVersion: await agentAppVersion() });
      this.chat = new ChatRouter({ hiveDir: this.hive.dir, runId: this.runId, emit: (type, fields) => this.emit(type, fields) });
      this.#register(this.standaloneAgent ?? 'michael');
      this.chatTimer = setInterval(() => void this.chat.consume().catch((err) => this.log('error', err.message)), 100);
      if (this.standaloneAgent) {
        const role = this.standaloneAgent;
        // Task chats continue a thread: the earlier turns come first, as context only.
        this.#deliver({ to: role, from: 'human', kind: 'task', body: this.#threadContextBlock('Earlier turns of this chat - context only; the new instruction below takes precedence') + this.request, summary: oneLine(this.request) });
        const agentResult = await this.#runAgent(role, { milestone: null, cycle: null });
        const assistant = this.roleMap[role].kind === 'assistant';
        const completed = agentResult.ok && (!assistant || agentResult.keyword === 'TASK_COMPLETE');
        const done = assistant ? `Task finished ${agentResult.keyword ? `[${agentResult.keyword}]` : 'without a status keyword'}` : 'Standalone isolated invocation complete; changes retained in private worktree, not integrated';
        result = { status: completed ? 'success' : 'failed', summary: agentResult.failure?.message ?? done, text: agentResult.text, keyword: agentResult.keyword };
        if (this.conversation && agentResult.ok && agentResult.text?.trim()) this.reply = this.#reply(role, 'report', agentResult.text.replace(new RegExp(`\\[(?:${this.roleMap[role].keywords.join('|')})\\]\\s*$`), ''));
      } else if (this.lead) {
        const outcome = await runLead(this.#leadHost());
        if (outcome.reply) this.reply = outcome.reply;
        result = outcome.result;
        this.#checkAbort();
      } else {
      const goal = this.goalProgress;
      if (goal) {
        const inspection = goal.pendingInspection;
        if (inspection && !goal.goal.acknowledgeUncertain) {
          goal.pause(inspection.kind, inspection.reason, inspection.needed);
          throw new GoalPaused(inspection.reason);
        }
        goal.state.uncertainTools = {};
        const gates = this.workflow.gates.flat().map(id => [auditedRoles.find(role => role.id === id), prompts[id], config.agents[id].model]);
        const policy = createHash('sha256').update(JSON.stringify([this.workflow.gates, gates, config.execution?.isolation,
          config.execution?.sandbox, config.permissions, config.approvals])).digest('hex');
        goal.prepare(await this.#goalFingerprint(), policy, feedback);
      }
      let plan = goal?.plan;
      if (plan) this.#publishPlan(plan, 0, { saved: true });
      else plan = this.noPlan ? this.#planWithoutMichael() : await this.#plan();
      this.chat.finish('michael');
      this.setStatus('michael', 'done', 'Planning complete', this.instances.has('michael') ? 'michael' : undefined);
      if (plan.answer !== undefined) {
        this.reply = this.#reply('michael', 'answer', plan.answer);
        result = { status: 'success', summary: `Answered by ${roleInSentence('michael')}` };
      } else {
      for (const m of plan.milestones) for (const role of ['dwight', ...this.workflow.gates.flat()]) this.#register(role, m.id);
      const reused = goal ? plan.milestones.filter(m => goal.milestone(m.id).evidence && !goal.milestone(m.id).revalidate).map(m => m.id) : [];
      for (const id of reused) {
        this.emit('milestone_finished', { milestoneId: id, status: 'passed', reason: 'Saved gate evidence matches the workspace' });
        for (const role of ['dwight', ...this.workflow.gates.flat()]) this.chat.finish(`${role}-${id}`);
      }
      const outcomes = await runDag(plan.milestones, {
        passed: reused,
        maxParallel: config.execution?.maxParallel ?? 1,
        paused: () => this.humanPending > 0,
        subscribe: (wake) => { this.scheduleListeners.add(wake); return () => this.scheduleListeners.delete(wake); },
        signal: this.abortController.signal,
        run: async (m, index, completed) => {
          try { return await this.#runMilestone(m, index, plan.milestones.length, completed); }
          catch (err) { this.#cancel(err.message); throw err; }
          finally { for (const role of ['michael', 'dwight', ...this.workflow.gates.flat()]) this.chat.finish(`${role}-${m.id}`); }
        },
        blocked: async (m, dependencies) => {
          this.emit('milestone_finished', { milestoneId: m.id, status: 'blocked', reason: `Prerequisites did not pass: ${dependencies.join(', ')}` });
          for (const role of ['michael', 'dwight', ...this.workflow.gates.flat()]) this.chat.finish(`${role}-${m.id}`);
        }
      });
      this.#checkAbort();
      const passed = outcomes.filter((s) => s === 'passed').length;
      const incomplete = outcomes.length - passed;
      const counts = ['passed', 'skipped', 'blocked', 'failed', 'aborted']
        .map((status) => [status, outcomes.filter((s) => s === status).length])
        .filter(([, count]) => count > 0);
      result = {
        status: incomplete === 0 ? 'success' : 'partial',
        summary: incomplete === 0 ? `All ${passed} milestone${passed === 1 ? '' : 's'} passed` : counts.map(([status, count]) => `${count} ${status}`).join(', ')
      };
      if (incomplete === 0 && (this.verifyGoal || (passed > 1 && this.integrationGap && this.worktrees && this.gates.includes('angela')))) result = await this.#integrationCheck(plan, result);
      }
      }
    } catch (err) {
      if (!started) this.emit('run_started', { instructions: null, roles: [], request: this.request, workspace: config.workspace, maxFailedCycles: config.maxFailedCycles, maxStalledCycles: config.maxStalledCycles ?? DEFAULT_MAX_STALLED_CYCLES, milestoneTokenBudget: config.milestoneTokenBudget ?? DEFAULT_MILESTONE_TOKEN_BUDGET, execution: { ...config.execution, workflow: this.workflow } });
      if (err instanceof GoalPaused) {
        result = { status: 'partial', summary: err.message };
      } else if (err instanceof RunAborted || this.stopRequested) {
        result = { status: 'aborted', summary: this.aborting ?? err.message, signaled: err instanceof RunAborted ? err.signaled : true };
      } else {
        this.log('error', err.message);
        result = { status: 'failed', summary: err.message, signaled: false };
      }
    }
    if (this.goalProgress && result.status !== 'success' && !this.goalProgress.state.pause) {
      this.goalProgress.pause(result.status === 'aborted' ? 'interrupted' : 'incomplete', result.summary,
        'Resume to inspect unfinished work and continue from the saved evidence.');
    }
    if (this.conversation && !this.reply && !this.noPlan && !this.standaloneAgent && !this.lead && !this.aborting && ['success', 'partial'].includes(result.status) && this.rec.state.milestones.some((m) => m.cycle > 0)) {
      try { await this.#report(result); }
      catch (err) { this.log('warn', `Report unavailable: ${err.message}`); }
    }
    clearInterval(stopTimer);
    clearInterval(this.chatTimer);
    await Promise.allSettled([...this.active.values()].map(async (runner) => { await runner.kill('user'); await runner.done; }));
    await this.chat?.close();
    await this.worktrees?.close();
    const idle = result.status === 'success' || result.status === 'partial' ? ['done', 'Done for this run'] : ['idle', 'Idle'];
    for (const role of this.rec.state.roles) this.setStatus(role.id, ...idle);
    if (this.conversation && this.rec.state.execution?.conversation === true) this.emit('run_reply', this.reply ?? this.#reply('system', 'summary', this.#digest(result)));
    const integrated = this.worktrees?.integrationSummary();
    this.emit('run_finished', { status: result.status, summary: result.summary, ...(integrated && { integrated }) });
    this.goalProgress?.seal();
    return { runId: this.runId, signaled: false, ...result, cleanupComplete: this.cleanupComplete };
    } finally {
      clearInterval(stopTimer); clearInterval(this.chatTimer);
      await Promise.allSettled([...this.active.values()].map(async runner => { await runner.kill('user'); await runner.done; }));
      try { await this.chat?.close(); }
      finally { try { await this.worktrees?.close(); } finally { await this.runtime?.shutdown(); } }
    }
  }

  #prepare() {
    const mode = this.config.execution?.sandbox?.mode ?? 'scranton';
    if (!['scranton', 'docker', 'host'].includes(mode)) throw new Error('Unsupported execution sandbox mode');
    if (mode === 'scranton' && this.config.execution?.isolation !== 'worktree') throw new Error('Scranton sandbox requires private worktree isolation');
    for (const id of Object.keys(this.promptSnapshot)) {
      this.prompts[id] = stagePrompt(this.config, this.hive, id, id, { ...this.promptSnapshot[id], text: this.promptSnapshot[id].text + (this.instructions?.block ? '\n\n' + this.instructions.block : '') });
    }
  }

  #register(role, milestone = null, options) {
    const name = this.names[role] ?? role;
    this.chat.register(milestone ? `${role}-${milestone}` : role, name, milestone, options);
  }

  // A role at the start of a sentence: "The Developer", or a custom agent's own name.
  #subject(id) {
    return roleInSentence(id, this.names[id], true);
  }

  // ---- planning -------------------------------------------------------------------------

  #planWithoutMichael() {
    const plan = fallbackPlan(this.request);
    this.#publishPlan(plan);
    return plan;
  }

  #publishPlan(plan, revision = 0, { saved = false } = {}) {
    const parallel = (this.config.execution?.maxParallel ?? 1) > 1 ? Orchestrator.unordered(plan.milestones) : new Map();
    this.parallelTo = parallel;
    this.coordination = [...parallel.values()].some((ids) => ids.length > 0);
    // A milestone that builds on all others is gated on the final combined result already.
    const reach = Orchestrator.prerequisites(plan.milestones);
    this.integrationGap = this.coordination && !plan.milestones.some((m) => reach.get(m.id).size === plan.milestones.length - 1);
    if (!saved) this.goalProgress?.setPlan(plan);
    this.hive.writePlan({ runId: this.runId, request: this.request, plan, markdown: planToMarkdown(this.request, plan) });
    this.emit('plan_ready', { milestones: plan.milestones, ...(revision ? { revision } : {}) });
  }

  #threadContextBlock(heading = 'Earlier turns and project context - context only; the new goal below takes precedence') {
    const contextLines = this.threadContext.trim().split(/\r?\n/);
    let context = '';
    for (const line of contextLines) {
      if (context.length + line.length + 1 > 800100) break;
      context += `${line}\n`;
    }
    return context.trim() ? `## ${heading}\n\n<earlier-runs>\n${context.replace(/<\s*\/?\s*earlier-runs\s*>/gi, '[earlier-runs]')}</earlier-runs>\n\n` : '';
  }

  // The narrow surface lead mode steers through; the safety rules stay in this class and in lead.js.
  #leadHost() {
    const self = this;
    return {
      config: this.config, request: this.request, hive: this.hive, worktrees: this.worktrees, workflow: this.workflow,
      roleMap: this.roleMap, names: this.names, passes: this.passes, developerContext: this.developerContext,
      conversation: this.conversation, sessions: this.sessions, instances: this.instances, milestoneTokens: this.milestoneTokens,
      signal: this.abortController.signal,
      get aborting() { return self.aborting; },
      emit: (type, fields) => this.emit(type, fields),
      log: (level, message) => this.log(level, message),
      setStatus: (...args) => this.setStatus(...args),
      register: (role, milestone, options) => this.#register(role, milestone, options),
      finishChat: (id) => this.chat.finish(id),
      deliver: (options) => this.#deliver(options),
      runAgent: (agentId, options) => this.#runAgent(agentId, options),
      askHuman: (context) => this.#askHuman(context),
      publishPlan: (plan, revision) => this.#publishPlan(plan, revision),
      parallelTo: () => this.parallelTo,
      reply: (from, kind, text) => this.#reply(from, kind, text),
      subject: (id) => this.#subject(id),
      contextBlock: () => this.#threadContextBlock(),
      aborted: (message) => new RunAborted(message),
      isAbort: (error) => error instanceof RunAborted
    };
  }

  async #plan() {
    const feedback = this.goalProgress?.goal.humanFeedback ?? this.goalProgress?.state.humanFeedback;
    const planningInput = this.#threadContextBlock() + planRequestBody(this.request, this.conversation)
      + (this.goalProgress?.testRequirements ? '\n\n' + this.goalProgress.testRequirements : '')
      + (feedback ? `\n\n## Human feedback\n\n${feedback}` : '');
    let body = planningInput;
    let kind = 'plan_request';
    let from = 'human';
    for (;;) {
      this.setStatus('michael', 'thinking', 'Planning milestones...');
      this.#deliver({ to: 'michael', from, kind, body, summary: `Plan: ${oneLine(this.request)}` });
      const result = await this.#runAgent('michael', { milestone: null, cycle: null });
      if (!result.ok) {
        const reason = `${this.#subject('michael')} could not plan: ${result.failure.message}`;
        const choice = await this.#askHuman({ milestoneId: null, title: 'Planning failed', reason, feedbackTarget: roleInSentence('michael'), skipLabel: 'skip planning (one milestone)' });
        if (choice.decision === 'abort') throw new RunAborted('Aborted by the human during planning');
        if (choice.decision === 'skip') {
          this.log('warn', 'Planning skipped by the human; using one milestone for the whole request');
          return this.#planWithoutMichael();
        }
        if (choice.decision === 'feedback') {
          body = `${planningInput}\n\n## Human feedback\n\n${choice.feedback}`;
          kind = 'feedback';
          from = 'human';
        } else {
          kind = 'plan_request';
        }
        continue;
      }
      if (this.conversation && result.keyword === 'ANSWER_READY') return { answer: result.text };
      if (result.keyword !== 'PLAN_READY') this.log('warn', `${this.#subject('michael')}'s answer did not end with [PLAN_READY]; using the plan it contains`);
      const parsed = parsePlan(result.text);
      if (parsed.error) {
        this.log('warn', `${this.#subject('michael')}'s plan is unusable (${parsed.error}); falling back to one milestone for the whole request`);
        return this.#planWithoutMichael();
      }
      this.#publishPlan(parsed);
      return parsed;
    }
  }

  #reply(from, kind, text) {
    const clean = String(text).replace(/\[(?:ANSWER_READY|REPORT_READY)\]\s*$/, '').trim();
    return { from, kind, text: clean.slice(0, 16000), ...(clean.length > 16000 ? { truncated: true } : {}) };
  }

  #digest(result) {
    const statuses = this.rec.state.milestones.map((m) => `- ${m.id} ${m.title}: ${m.status} (cycle ${m.cycle})${this.milestoneReasons.has(m.id) ? `: ${this.milestoneReasons.get(m.id)}` : ''}`);
    return `Run finished with status "${result.status}": ${result.summary}\n${statuses.join('\n')}\nRequest: ${this.request}`.slice(0, 8000);
  }

  async #report(result) {
    try {
      const instruction = '\n\nWrite the closing report from this digest only. Do not inspect or change files. End with [REPORT_READY] on its own last line.';
      const reports = [...this.reports].map(([id, text]) => `${id}: ${text.slice(0, 1000)}`).join('\n');
      const body = (this.#digest(result) + '\nLast agent reports:\n' + reports).slice(0, 8000 - instruction.length) + instruction;
      this.setStatus('michael', 'thinking', 'Writing the report...');
      this.#deliver({ to: 'michael', from: 'human', kind: 'report_request', body, summary: 'Closing report' });
      this.#register('michael', null, { reopen: true });
      if (this.instances.has('michael')) this.instances.get('michael').sessionId = randomUUID();
      const report = await this.#runAgent('michael', { milestone: null, cycle: null, report: true });
      if (!this.aborting && report.ok && report.keyword === 'REPORT_READY') this.reply = this.#reply('michael', 'report', report.text);
    } finally { this.chat.finish('michael'); }
  }

  async #runGate(agent, milestone, cycle) {
    const result = await this.#runAgent(agent, { milestone, cycle });
    if (!this.goalProgress) return result;
    // Keep the original reply in the outbox and agent_finished for inspection.
    const reviewed = this.goalProgress.reviewGate(milestone, this.roleMap[agent], result);
    if (reviewed.issue) this.log('warn', `${this.names[agent]} (${milestone ?? 'final QA'}): ${reviewed.issue}`);
    return reviewed;
  }

  // Verify the integrated workspace after all milestone work has landed.
  async #integrationCheck(plan, result) {
    const check = this.verifyGoal ? 'Final goal verification' : 'Integration check';
    const goal = this.goalProgress;
    const fingerprint = goal ? await this.#goalFingerprint() : null;
    await this.#checkGoalWorkspace(fingerprint);
    const previous = goal?.state.finalQA;
    if (previous?.keyword === 'TEST_PASSED' && !previous.revalidate && fingerprint && previous.fingerprint === fingerprint) {
      this.goalVerification = { keyword: previous.keyword, text: previous.text };
      return { ...result, summary: 'Goal verified by the QA Tester (saved evidence)' };
    }
    this.#register('angela');
    try {
      this.setStatus('angela', 'thinking', 'Checking the combined result...');
      const body = this.verifyGoal
        ? `# Final goal verification

Check the integrated project against the original objective below. Run the relevant checks. Report evidence for each requested outcome and any gaps. End with [TEST_PASSED] only if the entire goal is demonstrated, [TEST_FAILED] for remaining work, or [BLOCKED] if you need human input.

${goal ? goalChecksInstruction + '\nFor a test command, cite its shell number in the check. For example, use "testRun": 2 for a result labelled [shell #2] in this verification. For a specific Node test, include "testName" with its exact title. Prefer node --test --test-reporter=tap for named tests, especially in suites. Use one test command per shell. For inspection only, set "inspection": true. Omit testRun for inspection or expected nonzero exits. Rerun unresolved named tests and cite a passing shell after the last failure. Use a narrower selection if the title output was truncated.' : ''}
${goal?.testRequirements ?? ''}${previous ? `\n\n## Previous QA checks\n\n${goalReportExcerpt(previous)}` : ''}${goal?.state.humanFeedback ? `\n\n## Human feedback\n\n${goal.state.humanFeedback}` : ''}

## Original objective

${this.request}`
        : integrationCheckBody({ request: this.request, milestones: plan.milestones, parallel: this.parallelTo });
      this.#deliver({ to: 'angela', from: 'michael', kind: 'handoff', body, summary: this.verifyGoal ? 'Verify the original goal on the integrated project' : 'Integration check of the parallel milestones' });
      const r = await this.#runGate('angela', null, null);
      if (r.text) this.reports.set('angela-integration', r.text);
      if (this.verifyGoal) {
        this.#checkAbort();
        await this.#checkGoalWorkspace(fingerprint);
        this.#checkAbort();
        if (r.ok) this.goalVerification = { keyword: r.keyword, text: excerpt(r.text, 40, 4000) };
        goal?.finishQA(r, fingerprint);
      }
      const summary = goal && r.checks?.length
        ? summaryLine(goalReportProse(r.text)) || `${r.checks.filter(c => c.status === 'passed').length}/${r.checks.length} checks passed`
        : summaryLine(r.text);
      if (r.ok && r.keyword === 'TEST_PASSED') {
        this.log('info', `${check} passed: ${summary || 'the combined result works'}`);
        return this.verifyGoal ? { ...result, summary: 'Goal verified by the QA Tester' } : result;
      }
      const reason = !r.ok ? `the QA Tester could not run: ${r.failure.message}` : `[${r.keyword ?? 'no status keyword'}] ${summary}`;
      this.log('warn', `${check} failed: ${reason}`);
      return { status: 'partial', summary: `${result.summary}, but the ${check.toLowerCase()} failed: ${reason}` };
    } catch (err) {
      if (err instanceof RunAborted || err instanceof GoalPaused || this.aborting) throw err;
      this.log('warn', `${check} unavailable: ${err.message}`);
      return { status: 'partial', summary: `${result.summary}, but the ${check.toLowerCase()} could not run: ${err.message}` };
    } finally { this.chat.finish('angela'); }
  }

  // ---- milestones -----------------------------------------------------------------------

  async #prepareGoalMilestone(m) {
    const goal = this.goalProgress;
    if (!goal) return null;
    this.#checkGoalBudget();
    const record = goal.milestone(m.id), prior = record.checkout;
    let restored = [];
    if (prior?.worktree) {
      try {
        if (!this.worktrees) throw new Error('Current run has no private worktree');
        const result = await this.worktrees.recoverDeveloper({ milestoneId: m.id, prior });
        if (result.conflicts.length) throw new Error(`The workspace and retained checkout both changed ${result.conflicts.join(', ')}`);
        restored = result.files;
      } catch (error) {
        if (!goal.goal.acknowledgeUncertain) {
          const reason = `Cannot reconcile ${m.id}: ${error.message}`;
          goal.pause('recovery', reason, `Inspect ${prior.worktree} and reconcile its edits in the workspace. Resume with --acknowledge-uncertain after deciding which edits to keep.`, m.id);
          throw new GoalPaused(reason);
        }
      }
    }
    const checkout = await this.worktrees?.createWorktree({ agent: 'dwight', milestoneId: m.id });
    record.checkout = { runId: this.runId, worktree: checkout?.dir ?? null, baseRef: checkout?.baseRef ?? null };
    goal.save();
    return { recheck: Boolean(record.revalidate || prior), restored, finding: record.finding, evidence: record.evidence };
  }

  async #recordGoalPass(milestoneId, cycle) {
    const goal = this.goalProgress;
    if (!goal) return;
    const gates = this.workflow.gates.flat().map(agent => ({
      agent, keyword: this.passes[agent], report: excerpt(this.reports.get(`${agent}-${milestoneId}`) ?? '', 40, 2600)
    }));
    const changed = this.worktrees?.changedFiles({ milestoneId }) ?? [];
    const previous = goal.milestone(milestoneId).evidence?.changedFiles ?? [];
    const changedFiles = [...new Set([...previous, ...changed])].slice(0, 100);
    const snapshot = this.worktrees?.snapshots.get(milestoneId);
    const integrated = await this.#goalFingerprint();
    const fingerprint = snapshot ? snapshotFingerprint(snapshot.entries) : integrated;
    goal.passed(milestoneId, { runId: this.runId, cycle, at: new Date().toISOString(), gates, changedFiles, fingerprint }, integrated);
  }

  async #runMilestone(m, index, total, completed) {
    const { maxFailedCycles, maxStalledCycles = DEFAULT_MAX_STALLED_CYCLES, milestoneTokenBudget = DEFAULT_MILESTONE_TOKEN_BUDGET } = this.config;
    let stalledCycles = 0, history = [];
    let previousSnapshot = this.worktrees ? null : await sharedFingerprint(this.config.workspace, this.hive.dir);
    let changed = false, snapshotCycle = 0, cycleBaseline = null;
    this.milestoneTokens.set(m.id, 0);
    const resetWindow = (notify = failed > 0 || stalledCycles > 0) => {
      failed = 0; stalledCycles = 0; history = []; this.milestoneTokens.set(m.id, 0);
      if (notify) this.emit('circuit_breaker', { milestoneId: m.id, state: 'reset', failedCycles: 0, maxFailedCycles, stalledCycles: 0, maxStalledCycles, tokens: 0, tokenBudget: milestoneTokenBudget });
    };
    const deliveredSnapshot = async () => {
      const snapshot = this.worktrees?.snapshots.get(m.id);
      const fingerprint = snapshot ? snapshotFingerprint(snapshot.entries) : await sharedFingerprint(this.config.workspace, this.hive.dir);
      if (snapshotCycle !== cycle) {
        cycleBaseline = previousSnapshot ?? (snapshot ? snapshotFingerprint(snapshot.baseline) : null);
        snapshotCycle = cycle;
      }
      changed = fingerprint === null || cycleBaseline === null ? null : fingerprint !== cycleBaseline;
      previousSnapshot = fingerprint;
    };
    const recovery = await this.#prepareGoalMilestone(m);
    this.emit('milestone_started', { milestoneId: m.id, index, total, title: m.title });
    this.setStatus('michael', 'waiting', `Overseeing ${m.id}: ${m.title}`);
    // Shared mode has one working tree, so parallel milestones do see each other there.
    const parallel = this.worktrees ? this.parallelTo?.get(m.id) ?? [] : [];
    const feedback = this.goalProgress?.state.humanFeedback;
    const notes = [
      this.goalProgress?.testRequirements,
      recovery?.finding?.text && `Outstanding verification findings:\n${recovery.finding.text}`,
      recovery?.recheck && `The existing delivery was inspected before this request. Preserved paths: ${recovery.restored.slice(0, 40).join(', ') || 'none to copy'}. Check current files and tool outcomes before repeating actions.`,
      feedback && `Human feedback for the goal:\n${feedback}`
    ].filter(Boolean).join('\n\n');
    const ctx = { milestone: m, request: this.request, completed, chatContext: this.developerContext, parallel, note: notes };
    let stage = 0;
    let cycle = 0;
    let failed = 0;
    let phase = 'dwight';
    let needDeliver = true;
    let inbox = { kind: 'task', from: 'michael', body: dwightMessage({ kind: 'task', ...ctx }), summary: `${m.id}: ${m.title}` };
    let gateFailureInbox = null;
    let angelaReport = null;
    let gateReports = null;
    let dwightReport = null;
    let checkingExisting = Boolean(recovery?.recheck);
    if (checkingExisting) {
      this.log('info', `Revalidating ${m.id} before making edits`);
      cycle = 1;
      const previousPaths = recovery.evidence?.changedFiles ?? [];
      dwightReport = [`Verify the existing implementation for this milestone following a resume. The current delta may omit earlier integrated changes.`,
        previousPaths.length && `Earlier integrated paths: ${previousPaths.join(', ')}`, notes].filter(Boolean).join('\n\n');
      if (this.worktrees) {
        await this.worktrees.snapshotWorktree({ agent: 'dwight', milestoneId: m.id });
        if (this.legacyGates) {
          const qa = await this.worktrees.createQaWorktree({ milestoneId: m.id });
          this.qaDirs ??= new Map(); this.qaDirs.set(m.id, qa.dir);
        }
      }
      await deliveredSnapshot();
      phase = 'angela';
      inbox = { kind: 'handoff', from: 'dwight', body: handoffBody({ milestone: m, request: this.request, cycle, dwightReport, role: 'angela', definition: this.roleMap.angela, parallel }), summary: `Revalidate ${m.id} on the resumed snapshot` };
    }
    const gateBody = (agent, body) => {
      if (!this.goalProgress) return body;
      const { finding, openChecks } = this.goalProgress.milestone(m.id);
      const checks = openChecks?.[agent];
      const previous = checks?.length ? { checks } : finding;
      const earlier = previous ? `\n\n## Previous findings\n\n${goalReportExcerpt(previous)}` : '';
      return `${body}${earlier}\n\n${goalChecksInstruction}`;
    };

    const feedbackInbox = (text, note = null) => ({
      kind: 'feedback',
      from: 'human',
      body: dwightMessage({ kind: 'feedback', ...ctx, humanFeedback: text, angelaReport, gateReports, note }),
      summary: `Human feedback: ${text}`
    });
    const retryInbox = () =>
      gateFailureInbox ?? (angelaReport
        ? { kind: 'bug_report', from: 'angela', body: dwightMessage({ kind: 'bug_report', ...ctx, angelaReport }), summary: `QA failed: ${summaryLine(angelaReport)}` }
        : { kind: 'task', from: 'michael', body: dwightMessage({ kind: 'task', ...ctx }), summary: `${m.id}: ${m.title}` });

    // Counts a failed cycle; returns 'skipped' when the human skips the milestone after a trip.
    const failCycle = async (reason, next, failureText = reason) => {
      const priorFinding = this.goalProgress?.milestone(m.id).finding;
      this.goalProgress?.finding(m.id, failureText, previousSnapshot);
      phase = 'dwight';
      needDeliver = true;
      inbox = next;
      if (checkingExisting) {
        checkingExisting = false;
        if (previousSnapshot !== null) history.push({ cycle, text: failureText, changed: null });
        return null;
      }
      failed += 1;
      this.emit('cycle_result', { milestoneId: m.id, cycle, result: 'failed', failedCycles: failed, reason });
      const noGoalProgress = priorFinding && (changed !== true || !checksImproved(priorFinding.checks, goalChecks(failureText)));
      const repeated = history.length && normalizeFailure(failureText) === normalizeFailure(history.at(-1).text);
      const rule = changed === false ? 'no_change' : noGoalProgress || repeated ? 'repeat' : null;
      history.push({ cycle, text: failureText, changed });
      let verdict = 'stalled', source = rule ? 'rule' : 'michael';
      let progressReason = rule === 'no_change' ? `${this.#subject('dwight')} delivered no file changes`
        : noGoalProgress ? 'The delivery has no verified narrowing of the outstanding checks' : 'The full failure repeats';
      if (!rule) {
        try {
          const instanceId = `michael-${m.id}`;
          this.#register('michael', m.id);
          this.#deliver({ to: 'michael', from: 'michael', kind: 'progress', milestone: m.id, cycle, body: progressRequestBody(m, history), summary: `Progress check for ${m.id} cycle ${cycle}` });
          const result = await this.#runAgent('michael', { milestone: m.id, cycle, progress: true });
          const keywords = [...String(result.text).matchAll(/\[(PROGRESS|STALLED)\]/g)];
          if (!result.ok || keywords.length !== 1) throw new Error(result.failure?.message ?? 'missing or ambiguous progress keyword');
          verdict = keywords[0][1] === 'PROGRESS' ? 'progress' : 'stalled';
          progressReason = String(result.text).replace(/\[(PROGRESS|STALLED)\]/g, '').trim() || verdict;
        } catch (error) {
          if (error instanceof GoalPaused) throw error;
      this.#checkAbort();
          progressReason = `progress check failed: ${error.message}`;
        }
      }
      stalledCycles = verdict === 'progress' ? 0 : stalledCycles + 1;
      const tokens = this.milestoneTokens.get(m.id) ?? 0;
      const progress = { milestoneId: m.id, cycle, verdict, source, rule, reason: clip(oneLine(progressReason), 300), changed, stalledCycles, maxStalledCycles, tokens, tokenBudget: milestoneTokenBudget };
      this.emit('progress_check', progress);
      if (verdict === 'progress' && this.goalProgress) {
        this.goalProgress.progress('milestone_cycle', `${m.id}: ${progress.reason}`);
        this.goalProgress.save();
      }
      const cause = stalledCycles >= maxStalledCycles ? 'stalled' : milestoneTokenBudget > 0 && tokens >= milestoneTokenBudget ? 'budget' : failed >= maxFailedCycles ? 'limit' : null;
      if (!cause) return null;
      this.emit('circuit_breaker', { milestoneId: m.id, state: 'tripped', failedCycles: failed, maxFailedCycles, cause, stalledCycles, maxStalledCycles, tokens, tokenBudget: milestoneTokenBudget });
      const title = cause === 'stalled' ? `No progress on ${m.id}: ${progress.reason}` : cause === 'budget' ? `${m.id} used ${tokens} tokens without passing` : `${m.id} reached the cycle limit (${maxFailedCycles})`;
      const choice = await this.#askHuman({
        milestoneId: m.id,
        title,
        goalPauseKind: cause === 'stalled' ? 'stalled' : 'needs_input',
        reason: breakerReason(title, failureText),
        excerpt: gateReports ? excerpt(gateFailureInbox.body) : excerpt(failureText),
        ...(gateReports ? { excerptLabel: 'Gate reports' } : {})
      });
      if (choice.decision === 'abort') throw new RunAborted(`Aborted by the human at ${m.id}`);
      resetWindow();
      if (choice.decision === 'skip') return 'skipped';
      if (choice.decision === 'feedback') inbox = feedbackInbox(choice.feedback);
      else inbox = retryInbox();
      return null;
    };

    // Handles a Developer/QA Tester pause (infrastructure failure or [BLOCKED]); returns 'skipped' to skip.
    const pause = async (agent, reason, text) => {
      this.goalProgress?.finding(m.id, text || reason, previousSnapshot);
      const choice = await this.#askHuman({
        milestoneId: m.id,
        title: `${this.#subject(agent)} needs a human on ${m.id}`,
        reason,
        excerpt: text ? excerpt(text) : null,
        excerptLabel: `${this.names[agent]}'s output`
      });
      if (choice.decision === 'abort') throw new RunAborted(`Aborted by the human at ${m.id}`);
      if (choice.decision === 'skip') return 'skipped';
      resetWindow();
      if (choice.decision === 'feedback') {
        inbox = feedbackInbox(choice.feedback, agent === 'dwight' && text ? `Your previous attempt ended with:\n\n${excerpt(text, 40, 3000)}` : null);
        phase = 'dwight';
        needDeliver = true;
      }
      return null;
    };

    try {
      for (;;) {
        this.#checkAbort();
        if (phase === 'dwight') {
          if (needDeliver) {
            cycle += 1;
            this.#deliver({ to: 'dwight', milestone: m.id, cycle, ...inbox });
            needDeliver = false;
          }
          const r = await this.#runAgent('dwight', { milestone: m.id, cycle });
          if (!r.ok) {
            if ((await pause('dwight', `${this.#subject('dwight')} could not run: ${r.failure.message}`, null)) === 'skipped') break;
          } else if (r.keyword === 'BLOCKED') {
            if ((await pause('dwight', `${this.#subject('dwight')} reported [BLOCKED]: ${summaryLine(r.text)}`, r.text)) === 'skipped') break;
          } else if (r.keyword === 'TASK_COMPLETE') {
            if (this.worktrees) {
              try {
                await this.worktrees.snapshotWorktree({ agent: 'dwight', milestoneId: m.id });
                await deliveredSnapshot();
                const qa = this.legacyGates ? await this.worktrees.createQaWorktree({ milestoneId: m.id }) : null;
                if (qa) {
                this.instances.get(`angela-${m.id}`) && (this.instances.get(`angela-${m.id}`).worktree = qa.dir);
                this.qaDirs ??= new Map(); this.qaDirs.set(m.id, qa.dir);
                }
              } catch (err) {
                if ((await pause('dwight', `Developer snapshot / QA preparation failed: ${err.message}`, r.text)) === 'skipped') break;
                continue;
              }
            }
            if (!this.worktrees) await deliveredSnapshot();
            dwightReport = r.text;
            stage = 0;
            phase = 'angela';
            needDeliver = true;
            inbox = { kind: 'handoff', from: 'dwight', body: handoffBody({ milestone: m, request: this.request, cycle, dwightReport, role: 'angela', definition: this.roleMap.angela, changedFiles: this.worktrees?.changedFiles({ milestoneId: m.id }) ?? null, changedContents: this.worktrees?.changedContents({ milestoneId: m.id }) ?? null, parallel }), summary: `${this.#subject('dwight')} finished ${m.id}: ${summaryLine(r.text)}` };
          } else {
            try {
              if (this.worktrees) await this.worktrees.snapshotWorktree({ agent: 'dwight', milestoneId: m.id });
              await deliveredSnapshot();
            } catch (error) {
              if ((await pause('dwight', `Developer snapshot failed: ${error.message}`, r.text)) === 'skipped') break;
              continue;
            }
            const next = { kind: 'task', from: 'michael', body: dwightMessage({ kind: 'task', ...ctx, angelaReport, gateReports, note: `Your previous attempt ended without the [TASK_COMPLETE] keyword. Finish the work and end your final message with [TASK_COMPLETE] (or [BLOCKED] if you cannot continue).\n\nIts last output:\n\n${excerpt(r.text, 30, 2000)}` }), summary: `${m.id}: previous attempt had no [TASK_COMPLETE]` };
            if ((await failCycle(`${this.#subject('dwight')} finished without [TASK_COMPLETE]`, next)) === 'skipped') break;
          }
        } else {
          if (!this.legacyGates) {
            const roles = this.workflow.gates[stage];
            const preparations = await Promise.allSettled(roles.map(async (agent) => {
              try {
                if (this.worktrees) {
                  const checkout = await this.worktrees.createGateWorktree({ agent, milestoneId: m.id });
                  this.gateDirs ??= new Map(); this.gateDirs.set(`${agent}-${m.id}`, checkout.dir);
                  if (this.instances.has(`${agent}-${m.id}`)) this.instances.get(`${agent}-${m.id}`).worktree = checkout.dir;
                }
                this.#checkAbort();
                return null;
              } catch (error) { return error; }
            }));
            this.#checkAbort();
            const settled = await Promise.allSettled(roles.map(async (agent, i) => {
              try {
                const preparation = preparations[i];
                if (preparation.status === 'rejected') throw preparation.reason;
                if (preparation.value) throw preparation.value;
                this.#deliver({ to: agent, milestone: m.id, cycle, ...inbox, body: gateBody(agent, handoffBody({ milestone: m, request: this.request, cycle, dwightReport, role: agent, definition: this.roleMap[agent], isolation: this.config.execution.isolation, docker: this.config.execution.sandbox?.mode === 'docker', changedFiles: this.worktrees?.changedFiles({ milestoneId: m.id }), changedContents: this.worktrees?.changedContents({ milestoneId: m.id }) ?? null, parallel })) });
                const result = await this.#runGate(agent, m.id, cycle);
                this.emit('gate_result', { milestoneId: m.id, cycle, stage, agent, instanceId: `${agent}-${m.id}`, result: !result.ok ? 'error' : result.keyword === 'BLOCKED' ? 'blocked' : result.keyword === this.passes[agent] ? 'passed' : 'failed', keyword: result.keyword ?? null });
                return result;
              } catch (error) {
                if (this.aborting || error instanceof GoalPaused) throw error;
                this.emit('gate_result', { milestoneId: m.id, cycle, stage, agent, instanceId: `${agent}-${m.id}`, result: 'error', keyword: null });
                return { ok: false, failure: { message: error.message }, text: '', keyword: null };
              }
            }));
            this.#checkAbort();
            const rejected = settled.find((r) => r.status === 'rejected');
            if (rejected) throw rejected.reason;
            const results = settled.map((r) => r.value);
            const blocked = results.findIndex((r) => !r.ok || r.keyword === 'BLOCKED');
            if (blocked >= 0) {
              const r = results[blocked], agent = roles[blocked];
              if ((await pause(agent, `${this.names[agent]}: ${r.failure?.message ?? summaryLine(r.text)}`, r.text)) === 'skipped') break;
              continue;
            }
            const failures = results.flatMap((r, i) => r.keyword === this.passes[roles[i]] ? [] : [{ agent: roles[i], name: this.roleMap[roles[i]].name, title: this.roleMap[roles[i]].builtin ? undefined : this.roleMap[roles[i]].title, ...r }]);
            if (failures.length) {
              gateReports = failures;
              const reason = failures.length === 1 ? `${this.#subject(failures[0].agent)} reported [${failures[0].keyword ?? 'MISSING_KEYWORD'}]: ${summaryLine(failures[0].text)}` : `Stage ${stage + 1} failed: ${failures.map((r) => `${this.names[r.agent]} [${r.keyword ?? 'MISSING_KEYWORD'}]`).join(', ')}`;
              const body = gateBugReport({ failures, ...ctx });
              gateFailureInbox = { kind: 'bug_report', from: failures[0].agent, body, summary: reason };
              if ((await failCycle(reason, gateFailureInbox, failures.map((r) => `${this.names[r.agent]}:\n${r.text}`).join('\n\n'))) === 'skipped') break;
              continue;
            }
            stage += 1;
            if (stage < this.workflow.gates.length) continue;
            if (this.worktrees) {
              try {
                const integration = await this.worktrees.integrateToTarget({ milestoneId: m.id });
                if (integration?.ok === false || integration?.conflicts?.length) throw new Error(integration.reason ?? 'Integration conflict');
                for (const file of integration?.notRestorable ?? []) this.log('warn', `Not restorable: ${file.path} (${file.reason})`);
                this.emit('milestone_integrated', { milestoneId: m.id });
              } catch (error) {
                stage -= 1;
                if ((await pause('dwight', `Integration failed: ${error.message}`, null)) === 'skipped') break;
                continue;
              }
            }
            await this.#recordGoalPass(m.id, cycle);
            this.emit('cycle_result', { milestoneId: m.id, cycle, result: 'passed', failedCycles: 0, reason: `All gates passed: ${this.workflow.gates.flat().map((id) => `${this.names[id]} [${this.passes[id]}]`).join(', ')}` });
            this.emit('milestone_finished', { milestoneId: m.id, status: 'passed' });
            return 'passed';
          }
          if (needDeliver) {
            this.#deliver({ to: 'angela', milestone: m.id, cycle, ...inbox, body: gateBody('angela', inbox.body) });
            needDeliver = false;
          }
          const r = await this.#runGate('angela', m.id, cycle);
          if (!r.ok) {
            if ((await pause('angela', `${this.#subject('angela')} could not run: ${r.failure.message}`, null)) === 'skipped') break;
          } else if (r.keyword === 'BLOCKED') {
            if ((await pause('angela', `${this.#subject('angela')} reported [BLOCKED]: ${summaryLine(r.text)}`, r.text)) === 'skipped') break;
          } else if (r.keyword === 'TEST_PASSED') {
            if (this.worktrees) {
              try {
                const integration = await this.worktrees.integrateToTarget({ milestoneId: m.id });
                if (integration?.ok === false || integration?.conflicts?.length) throw new Error(integration.reason ?? 'Integration conflict');
                for (const file of integration?.notRestorable ?? []) this.log('warn', `Not restorable: ${file.path} (${file.reason})`);
                this.emit('milestone_integrated', { milestoneId: m.id });
              } catch (err) {
                const choice = await this.#askHuman({ milestoneId: m.id, title: 'Integration failed', reason: err.message });
                if (choice.decision === 'abort') throw new RunAborted('Aborted after integration conflict');
                if (choice.decision === 'skip') break;
                resetWindow();
                if (choice.decision === 'feedback') { inbox = feedbackInbox(choice.feedback); phase = 'dwight'; needDeliver = true; }
                continue;
              }
            }
            await this.#recordGoalPass(m.id, cycle);
            this.emit('cycle_result', { milestoneId: m.id, cycle, result: 'passed', failedCycles: 0, reason: summaryLine(r.text) || `${this.#subject('angela')} reported [TEST_PASSED]` });
            this.emit('milestone_finished', { milestoneId: m.id, status: 'passed' });
            return 'passed';
          } else {
            angelaReport = r.text;
            const reason = r.keyword ? `${this.#subject('angela')} reported [TEST_FAILED]: ${summaryLine(r.text)}` : `${this.#subject('angela')} finished without a status keyword`;
            const next = { kind: 'bug_report', from: 'angela', body: dwightMessage({ kind: 'bug_report', ...ctx, angelaReport }), summary: `QA failed: ${summaryLine(r.text)}` };
            if ((await failCycle(reason, next, r.text)) === 'skipped') break;
          }
        }
      }
    } catch (err) {
      if (err instanceof RunAborted || err instanceof GoalPaused) this.emit('milestone_finished', { milestoneId: m.id, status: 'aborted' });
      throw err;
    }
    this.emit('milestone_finished', { milestoneId: m.id, status: 'skipped' });
    return 'skipped';
  }

  // ---- agents and mail ------------------------------------------------------------------

  // Decided once per plan (not from timing): some pair of milestones may run at the same time.
  #concurrent() { return this.coordination === true; }

  static independentPair(milestones) {
    return [...Orchestrator.unordered(milestones).values()].some((ids) => ids.length > 0);
  }

  /** Every milestone's transitive prerequisites. */
  static prerequisites(milestones) {
    const reach = new Map(milestones.map((m, i) => [m.id, new Set(m.dependsOn ?? (i ? [milestones[i - 1].id] : []))]));
    for (let changed = true; changed;) {
      changed = false;
      for (const deps of reach.values()) for (const dep of [...deps]) for (const next of reach.get(dep) ?? []) if (!deps.has(next)) { deps.add(next); changed = true; }
    }
    return reach;
  }

  /** For each milestone, the milestones with no prerequisite path either way: they may run beside it. */
  static unordered(milestones) {
    const reach = Orchestrator.prerequisites(milestones);
    return new Map(milestones.map((a) => [a.id, milestones.filter((b) => b.id !== a.id && !reach.get(a.id).has(b.id) && !reach.get(b.id).has(a.id)).map((b) => b.id)]));
  }

  #deliver({ to, from, kind, body, summary, milestone = null, cycle = null }) {
    this.#checkAbort();
    const instanceId = milestone && (kind === 'progress' || ['dwight', ...this.workflow.gates.flat()].includes(to)) ? `${to}-${milestone}` : to;
    const reader = `${roleInSentence(to, promptName(this.names[to], to))}${instanceId === to ? '' : ` for ${milestone}`}`;
    // agent_chat only helps while other milestones run at the same time; otherwise it is dead text on every call.
    if (to !== 'human' && kind !== 'report_request' && this.#concurrent()) body += `\n\n## Instance coordination\n\nYou are ${instanceId}, ${reader}. Exact recipient IDs, each followed by who it is: ${this.chat?.recipients() ?? ''}. Use agent_chat for short coordination; queued is not delivered.\n`;
    const file = this.hive.deliver({ to: instanceId, from, kind, runId: this.runId, milestone, cycle, body });
    this.emit('hive_write', { from, to, file, kind, summary, instanceId, milestoneId: milestone, cycle });
  }

  /** Runs one agent invocation; always emits agent_finished and a final agent_status. */
  // Lead mode adds: session continuation, extra tools with a host callback, timeout/turn overrides and a worktree override.
  async #runAgent(agentId, { milestone, cycle, report = false, progress = false, lead = false, session, worktreeDir, tools: extraTools = [], onOrchestrate, timeoutMs, maxTurns, keywords, publishes }) {
    this.#checkAbort();
    this.#checkGoalBudget();

    const instanceId = milestone ? `${agentId}-${milestone}` : agentId;
    let instance = this.instances.get(instanceId);
    if (instance && worktreeDir) instance.worktree = worktreeDir;
    if (!instance) {
      const worktree = worktreeDir ? { dir: worktreeDir } : this.worktrees
        ? !this.standaloneAgent && this.gates.includes(agentId) && milestone ? { dir: this.legacyGates ? this.qaDirs.get(milestone) : this.gateDirs.get(instanceId) } : await this.worktrees.createWorktree({ agent: agentId, milestoneId: milestone ?? 'plan' })
        : { dir: this.config.workspace };
      instance = { id: instanceId, agent: agentId, milestoneId: milestone, sessionId: randomUUID(), worktree: worktree.dir, sandbox: this.config.execution?.sandbox?.mode ?? 'scranton' };
      this.instances.set(instanceId, instance);
    }
    this.prompts[instanceId] = stagePrompt(this.config, this.hive, agentId, instanceId, { ...this.promptSnapshot[agentId], text: this.promptSnapshot[agentId].text + (this.instructions?.block ? '\n\n' + this.instructions.block : '') });
    const inbox = fs.readFileSync(this.hive.inboxPath(instanceId), 'utf8');
    const record = this.sessions.get(instanceId);
    const fileReads = new Map();
    let messages, sessionMode = 'fresh';
    if (session !== undefined) {
      // The lead always keeps its own session; persistentSessions governs the agents it delegates to.
      if (session === 'continue' && record?.workflowId && this.runtime && (lead || this.config.execution?.persistentSessions !== false)) {
        try {
          const history = await readAgentHistory(this.runtime, record.workflowId, { forContinuation: true, fileReads });
          if (history.length) { messages = [...history, { role: 'user', content: inbox }]; sessionMode = 'continued'; }
        } catch (error) { this.log('warn', `${instanceId}: the earlier conversation is unavailable (${error.message}); starting a fresh session`); }
      }
      if (sessionMode === 'fresh' && record) instance.sessionId = randomUUID();
    }
    const purpose = lead ? 'lead' : progress ? 'progress' : report ? 'report' : this.standaloneAgent ? 'conversation' : agentId === 'michael' ? 'plan' : this.gates.includes(agentId) ? 'gate' : 'work';
    const finalShell = this.goalProgress && !milestone && purpose === 'gate'
      ? goalShellTrace(Boolean(this.config.scripted || (this.extraEnv.SCRANTON_FAKE_MODE === '1' && this.extraEnv.SCRANTON_FAKE_SCENARIO)), this.runId) : null;
    const baseKey = `${milestone ?? 'run'}/cycle-${cycle ?? 0}/${agentId}/${purpose}`;
    const attempt = (this.invocations.get(baseKey) ?? 0) + 1;
    this.invocations.set(baseKey, attempt);
    const invocationKey = `${baseKey}/${attempt > 1 && purpose === 'plan' ? 'plan-retry/' : ''}attempt-${attempt}`;
    this.emit('instance_started', { ...instance, instanceId, invocationKey, worktree: this.worktrees ? instance.worktree : null });
    const role = this.roleMap[agentId];
    const configured = this.config.agents[agentId];
    let tools = this.#concurrent() && configured.tools && !configured.tools.includes('agent_chat') ? [...configured.tools, 'agent_chat'] : null;
    if (extraTools.length) tools = [...new Set([...(tools ?? configured.tools ?? []), ...extraTools])];
    const agentConfig = { ...configured, ...(tools ? { tools } : {}), id: agentId, kind: role.kind, keywords: keywords ?? (progress ? ['PROGRESS', 'STALLED'] : role.keywords) };
    const writable = canWriteOutside(agentConfig);
    let sandbox, tempDir;
    try {
    if (instance.sandbox === 'scranton') {
      this.credentialProtection ??= credentialHardening({ backupParent: this.hive.dir, runId: this.runId, protect: (dir, opts) => this.protectCredentials(dir, opts) });
      await this.credentialProtection({ ...process.env, ...this.extraEnv });
      tempDir = createOwnedDirectory(path.join(path.dirname(instance.worktree), `temp-${randomUUID()}`));
      sandbox = this.sandboxFactory({ worktree: instance.worktree, tempDir, network: this.config.execution.sandbox.network !== 'none', protectedRoots: this.access.protectedRoots, extraRoots: () => this.access.roots().map(g => writable ? g : { ...g, mode: 'read' }), env: { ...process.env, ...this.extraEnv } });
      await sandbox.prepare();
    } else if (instance.sandbox === 'docker') {
      tempDir = createOwnedDirectory(path.join(path.dirname(instance.worktree), `temp-${randomUUID()}`));
      sandbox = this.dockerSandboxFactory({ ...this.config.execution.sandbox, worktree: instance.worktree, tempDir, runId: this.runId, env: { ...process.env, ...this.extraEnv } });
      await sandbox.prepare();
    }
    let pending = '';
    const message = (text, final) => {
      if (!this.conversation || !text.trim()) return;
      this.emit('agent_message', { agent: agentId, instanceId, milestoneId: milestone, cycle, text: text.slice(0, 16000), final, ...(text.length > 16000 ? { truncated: true } : {}) });
    };
    const effectKey = step => `${invocationKey}/${step}`;
    // The durable step, never a provider-supplied call ID, identifies a request on replay.
    const toolId = step => step && createHash('sha256').update(JSON.stringify([this.runId, instanceId, invocationKey, step])).digest('hex').slice(0, 24);
    const requireKnownOutcome = () => {
      const inspection = this.goalProgress?.inspectionFor(instanceId);
      if (!inspection) return;
      this.goalProgress.pause(inspection.kind, inspection.reason, inspection.needed, milestone);
      throw new GoalPaused(inspection.reason);
    };
    const checkGoal = () => { requireKnownOutcome(); this.#checkGoalBudget(); };
    const runner = this.startRunner({
      onAssistantMessage: this.conversation ? (text, tools) => {
        if (pending) message(pending, false);
        pending = text;
        if (tools) { message(pending, false); pending = ''; }
      } : undefined,
      instanceId, sessionId: instance.sessionId, invocationKey, runtime: this.runtime, sandbox,
      executorPolicy: JSON.stringify([instance.sandbox, this.config.execution?.isolation, this.config.execution?.sandbox?.network,
        instance.sandbox === 'docker' ? this.config.execution.sandbox.image : null, instance.worktree, this.approvalOwner]),
      access: this.access, permissions: this.config.permissions, onAccessEvent: (type, fields) => this.emit(type, fields),
      mcpPrivateEnv: this.mcpPrivateEnv,
      ...(this.mcp && codeModeRole(agentId, agentConfig) && { mcp: this.mcp }),
      approvalOwner: this.approvalOwner,
      approvals: this.config.approvals, scripted: this.extraEnv.SCRANTON_FAKE_SCENARIO ? undefined : this.config.scripted,
      message: inbox,
      ...(messages ? { messages, fileReads } : {}),
      ...(onOrchestrate ? { onOrchestrate } : {}),
      ...(maxTurns ? { maxTurns } : {}),
      onMessage: (message) => this.chat.send(instanceId, message),
      agentId,
      agentConfig,
      cwd: instance.worktree,
      hive: this.hive,
      runId: this.runId,
      milestone,
      cycle,
      systemPromptFile: this.prompts[instanceId],
      extraEnv: { ...this.extraEnv, SCRANTON_CONVERSATION: this.conversation ? '1' : '0', SCRANTON_AGENT: agentId, SCRANTON_ROLE_KIND: this.roleMap[agentId].kind, SCRANTON_PASS_KEYWORD: this.roleMap[agentId].passKeyword ?? '', SCRANTON_FAIL_KEYWORD: this.roleMap[agentId].failKeyword ?? '', SCRANTON_INSTANCE_ID: instanceId, SCRANTON_RUN_ID: this.runId, SCRANTON_MILESTONE: milestone ?? '', SCRANTON_CYCLE: cycle == null ? '' : String(cycle) },
      timeoutMs: timeoutMs !== undefined ? timeoutMs : report || progress ? 120000 : Math.round(this.config.agentTimeoutMinutes * 60000),
      onLive: (record) => this.rec.live?.update(instanceId, agentId, record),
      ...(this.goalProgress ? {
        beforeRequest: checkGoal,
        beforeTool: checkGoal,
        beforeMutation: () => this.#checkGoalBudget(),
        onUsageMissing: () => this.emit('agent_usage_missing', { agent: agentId, instanceId, milestoneId: milestone })
      } : {}),
      onUsage: (fields) => {
        if (milestone) this.milestoneTokens.set(milestone, (this.milestoneTokens.get(milestone) ?? 0) + amount(fields.usage?.input) + amount(fields.usage?.output));
        this.emit('agent_usage', { agent: agentId, instanceId, milestoneId: milestone, ...fields });
      },
      numberShellRequests: Boolean(finalShell),
      onTool: ({ tool, activity, detail, targetFile = null, command = null, rejected, parentStep }, step) => {
        if (pending) { message(pending, false); pending = ''; }
        const event = this.emit('agent_tool', { agent: agentId, instanceId, tool, detail, targetFile, command,
          ...(step && { toolCallId: toolId(step) }), ...(parentStep && { parentToolCallId: toolId(parentStep) }) });
        finalShell?.start(event);
        const externalWrite = this.goalProgress && ['write', 'edit'].includes(tool) && targetFile &&
          (targetFile.startsWith('~') || !containsPath(instance.worktree, path.resolve(instance.worktree, targetFile.replaceAll('\\', '/'))));
        if (!rejected && this.goalProgress && (['bash', 'powershell', 'agent_chat'].includes(tool) || parentStep || externalWrite)) {
          this.goalProgress.state.uncertainTools[effectKey(step)] = { instanceId, tool, detail: event.detail };
          this.goalProgress.save();
        }
        this.setStatus(agentId, 'working', activity, instanceId);
      },
      onToolEnd: (result, step, durationMs) => {
        finalShell?.finish(result);
        if (!result?.uncertain && this.goalProgress?.state.uncertainTools[effectKey(step)]) {
          delete this.goalProgress.state.uncertainTools[effectKey(step)];
          this.goalProgress.save();
        }
        const toolResult = step && result?.tool ? {
          toolCallId: toolId(step), tool: result.tool,
          outcome: result.reason ?? (result.uncertain ? 'unknown' : result.isError ? 'failed' : 'ok'),
          ...(Number.isSafeInteger(durationMs) && durationMs >= 0 && { durationMs }),
          ...(Number.isSafeInteger(result.exitCode) && { exitCode: result.exitCode }),
          ...(Number.isSafeInteger(result.staleAfter) && result.staleAfter > 0 && { staleAfter: result.staleAfter }),
          ...(result.truncated && { truncated: true }),
        } : null;
        this.setStatus(agentId, 'thinking', 'Thinking...', instanceId, toolResult);
      }
    });
    this.active.set(instanceId, runner);
    this.sessions.set(instanceId, { contextTokens: null, contextWindow: null, lastKeyword: null, ...record, workflowId: runner.workflowId ?? null, sessionId: instance.sessionId, invocations: (record?.invocations ?? 0) + 1, mode: sessionMode, running: true });
    void this.chat.attach(instanceId, runner).catch((err) => this.log('warn', err.message));
    if (this.aborting) void runner.kill('user');
    if (agentId !== 'michael') this.setStatus(agentId, 'thinking', 'Thinking...', instanceId);
    const settled = await runner.done;
    const result = this.conversation && !settled.text && pending ? { ...settled, text: pending } : settled;
    if (result.cleanupComplete === false || result.failure?.kind === 'cleanup') {
      this.cleanupComplete = false;
      this.cleanupReason = result.failure?.message ?? 'Container cleanup could not be verified';
    }
    this.active.delete(instanceId);
    this.chat.detach(instanceId);
    Object.assign(this.sessions.get(instanceId), { running: false, lastKeyword: result.keyword ?? null, contextTokens: result.contextTokens ?? null, contextWindow: result.contextWindow ?? null });

    const publishedReply = this.conversation && !this.aborting && result.ok && (this.standaloneAgent === agentId ? Boolean(result.text?.trim()) : agentId === 'michael'
      && (lead ? publishes?.(result) === true : result.keyword === (report ? 'REPORT_READY' : 'ANSWER_READY')));
    if (result.text && !publishedReply) message(result.text, true);
    if (result.text && milestone) this.reports.set(`${agentId}-${milestone}`, result.text);
    if (result.text) {
      const to = { michael: 'dwight', dwight: 'angela', oscar: 'dwight', hank: 'dwight', angela: 'dwight' }[agentId] ?? 'dwight';
      this.hive.writeOutbox({ agent: instanceId, to, runId: this.runId, milestone, cycle, keyword: result.keyword, body: result.text });
    }
    this.rec.live?.remove(instanceId);
    const finished = { agent: agentId, instanceId, milestoneId: milestone, cycle, keyword: result.keyword, exitCode: result.exitCode, durationMs: result.durationMs };
    if (result.usage) finished.usage = { input: result.usage.input, output: result.usage.output, cost: result.usage.cost };
    this.emit('agent_finished', finished);

    if (result.failure) {
      this.setStatus(agentId, 'error', `Failed: ${result.failure.message.split('\n')[0]}`, instanceId);
      this.log('error', `${this.names[agentId] ?? agentId}: ${result.failure.message}`);
      if (!report && result.failure.kind === 'interrupted') this.#checkAbort();
    } else if (result.keyword === 'BLOCKED') {
      this.setStatus(agentId, 'blocked', `Blocked: ${summaryLine(result.text, 300)}`, instanceId);
    } else {
      this.setStatus(agentId, 'idle', 'Idle', instanceId);
    }
    if (!report) this.#checkAbort();
    requireKnownOutcome();
    if (!result.ok) this.#checkGoalBudget();
    if (finalShell) return { ...result, shellTrace: finalShell };
    return session !== undefined ? { ...result, sessionMode } : result;
    } finally {
      this.active.delete(instanceId); this.chat.detach(instanceId);
      try {
        await sandbox?.dispose();
        if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) { this.cleanupComplete = false; this.cleanupReason = error.message; throw error; }
    }
  }

  // ---- human in the loop ----------------------------------------------------------------

  /** Pause for a decision. Applies --on-breaker, then the injected hitl, then a TTY prompt, else aborts. */
  #askHuman(context) {
    this.humanPending += 1;
    for (const wake of this.scheduleListeners) wake();
    const question = this.humanTail.then(() => { this.#checkAbort(); return this.#askHumanNow(context); });
    this.humanTail = question.catch(() => {});
    return question.finally(() => {
      this.humanPending -= 1;
      for (const wake of this.scheduleListeners) wake();
    });
  }

  async #askHumanNow({ milestoneId, title, reason, excerpt: shown = null, excerptLabel, feedbackTarget = roleInSentence('dwight'), skipLabel, goalPauseKind = 'needs_input' }) {
    this.goalProgress?.pause(goalPauseKind, reason, 'Provide the requested evidence or a decision. Use --feedback to carry guidance into a new attempt.', milestoneId);
    this.setStatus('michael', 'blocked', 'Needs a human!');
    this.#deliver({ to: 'human', from: 'michael', kind: 'hitl', body: humanNote({ title, reason, excerpt: shown, excerptLabel }), summary: reason.split('\n')[0] });
    if (this.onBreaker === 'hive') rejectResponse(this.hive.dir, (level, message) => this.log(level, message));
    const request = this.emit('hitl_request', { milestoneId, reason, options: HITL_OPTIONS });

    let choice;
    if (this.onBreaker === 'abort' || this.onBreaker === 'skip') {
      choice = { decision: this.onBreaker, policy: true };
      this.log('warn', `--on-breaker ${this.onBreaker}: deciding automatically`);
    } else if (this.onBreaker === 'hive') {
      const file = safePath(this.hive.dir, 'human/request.json');
      const temp = safePath(this.hive.dir, `human/.request-${randomUUID()}.tmp`);
      let fd;
      try {
        try { const stat = fs.lstatSync(file); if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe human request file'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
        fs.writeFileSync(fd, JSON.stringify({ v: 1, runId: request.runId, requestSeq: request.seq, milestoneId, title, reason, options: request.options, ts: request.ts }) + '\n');
        fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
        safePath(this.hive.dir, 'human/request.json'); fs.renameSync(temp, file);
        choice = await waitForResponse(this.hive.dir, request, { signal: this.abortController.signal, log: (level, message) => this.log(level, message) });
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        fs.rmSync(safePath(this.hive.dir, `human/${path.basename(temp)}`), { force: true });
        fs.rmSync(safePath(this.hive.dir, 'human/request.json'), { force: true });
      }
    } else if (this.hitl) {
      choice = await this.hitl({ title, reason, excerpt: shown, excerptLabel, feedbackTarget, skipLabel, milestoneId }, { signal: this.abortController.signal });
    } else if (isInteractive(this.stdin, this.stdout)) {
      const ask = createTerminalHitl({ stdin: this.stdin, stdout: this.stdout });
      choice = await ask({ title, reason, excerpt: shown, excerptLabel, feedbackTarget, skipLabel }, { signal: this.abortController.signal });
    } else {
      choice = { decision: 'abort', unattended: true };
      this.log('warn', 'No terminal attached to ask a human - aborting (use --on-breaker skip to continue past failures)');
    }
    if (choice?.interrupted) this.abort();
    this.#checkAbort();
    if (!HITL_OPTIONS.includes(choice?.decision)) choice = { decision: 'abort' };
    const response = { milestoneId, decision: choice.decision, ...(choice.policy ? { by: 'policy' } : choice.unattended ? { by: 'unattended' } : {}) };
    if (choice.decision === 'feedback') response.feedback = choice.feedback ?? '';
    this.emit('hitl_response', response);
    if (choice.decision === 'abort') this.abort(choice.unattended ? 'Aborted: a human was needed but no terminal was attached' : choice.policy ? 'Aborted automatically (--on-breaker abort)' : 'Aborted by the human');
    if (choice.decision !== 'abort') {
      if (this.goalProgress) {
        this.goalProgress.state.pause = null;
        if (choice.decision === 'feedback' && choice.feedback) this.goalProgress.state.humanFeedback = choice.feedback.slice(0, 4000);
        this.goalProgress.save();
      }
      this.setStatus('michael', 'waiting', 'Overseeing the run');
    }
    return choice;
  }
}
