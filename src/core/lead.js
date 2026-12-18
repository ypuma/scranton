import { DEFAULT_MAX_STALLED_CYCLES, DEFAULT_MILESTONE_TOKEN_BUDGET } from './config.js';
import { breakerReason, dwightMessage, handoffBody, leadNudgeBody, leadRequestBody, runCheckBody, summaryLine } from './messages.js';
import { MAX_MILESTONES, validatePlan } from './plan.js';
import { normalizeFailure, sharedFingerprint, snapshotFingerprint } from './progress.js';
import { ORCHESTRATION_TOOLS } from './tools/schema.js';
import { clip, excerpt, oneLine } from './util.js';
import { roleInSentence } from './workflow.js';

export const LEAD_KEYWORDS = ['REPORT_READY', 'ANSWER_READY'];
const MAX_NUDGES = 2;
const MAX_REVISIONS = 10;
const MAX_TASKS = 12;
const REPORT_LIMIT = 6000;
const CLOSED = new Set(['passed', 'skipped', 'failed', 'aborted']);

const success = (data) => ({ content: JSON.stringify(data), isError: false });
const failure = (message) => ({ content: JSON.stringify({ error: message }), isError: true });

function clipReport(text) {
  const value = String(text ?? '');
  if (value.length <= REPORT_LIMIT) return value;
  const half = REPORT_LIMIT / 2;
  return `${value.slice(0, half)}\n[... ${value.length - REPORT_LIMIT} characters omitted ...]\n${value.slice(-half)}`;
}

function limiter(max) {
  let active = 0;
  const waiting = [];
  return async (task) => {
    while (active >= max) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try { return await task(); }
    finally { active -= 1; waiting.shift()?.(); }
  };
}

/**
 * Hands orchestration tool calls from the lead's workflow to the host.
 *
 * The tool call runs inside a durable step, and step scopes live in AsyncLocalStorage: anything started from
 * there inherits "inside a step", so a child agent workflow would refuse every operation. drain() must
 * therefore start outside any step; each command then runs on drain's own async context, because an await
 * continuation resumes in the awaiting function's context, not in the context of whoever resolved it.
 */
export function createCommandQueue() {
  const waiting = [], pending = new Set(), running = new Set();
  let wake = null, closed = null;
  return {
    submit(name, args) {
      if (closed) return Promise.resolve(closed);
      return new Promise((resolve) => {
        const command = { name, args, resolve };
        pending.add(command);
        waiting.push(command);
        wake?.();
      });
    },
    async drain(handler) {
      while (!closed) {
        // Only a delegate batch owns parallel work. Serialize commands that mutate the ledger.
        if (!waiting.length || running.size) {
          await new Promise((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const command = waiting.shift();
        const job = (async () => {
          let output;
          try { output = await handler(command.name, command.args); }
          catch (error) { output = failure(error?.message ?? String(error)); }
          if (pending.delete(command)) command.resolve(output);
        })();
        running.add(job);
        void job.finally(() => { running.delete(job); wake?.(); });
      }
    },
    /** Answers every waiting command with `output`; the lead must never wait on a stopped host. */
    close(output) {
      closed ??= output;
      for (const command of pending) command.resolve(output);
      pending.clear();
      waiting.length = 0;
      wake?.();
    },
    idle: () => Promise.allSettled([...running])
  };
}

export { continuableHistory } from './agent/history.js';

const reviewable = led => led.delivery > 0 && led.deliveryCycle === led.cycle;
const sameMilestone = (a, b) => JSON.stringify([a.title, a.description, a.acceptanceCriteria, a.dependsOn]) === JSON.stringify([b.title, b.description, b.acceptanceCriteria, b.dependsOn]);

/** Runs a lead-mode run: the Planner is one long session that steers every other agent through orchestration tools. */
export function runLead(host) {
  return new LeadRun(host).run();
}

class LeadRun {
  constructor(host) {
    this.host = host;
    const { config } = host;
    this.limits = {
      maxParallel: config.execution?.maxParallel ?? 1,
      maxFailedCycles: config.maxFailedCycles,
      maxStalledCycles: config.maxStalledCycles ?? DEFAULT_MAX_STALLED_CYCLES,
      milestoneTokenBudget: config.milestoneTokenBudget ?? DEFAULT_MILESTONE_TOKEN_BUDGET
    };
    this.gates = host.workflow.gates.flat();
    this.plan = null;
    this.revision = 0;
    this.ledger = new Map();
    this.checks = 0;
    this.queue = createCommandQueue();
  }

  async run() {
    const { host, queue } = this;
    const stop = () => queue.close(failure('The run was aborted. End your turn now.'));
    if (host.signal.aborted) stop();
    else host.signal.addEventListener('abort', stop, { once: true });
    // Started before the lead, outside every durable step (see createCommandQueue).
    const draining = queue.drain((name, args) => this.command(name, args));
    try {
      return await this.lead();
    } catch (error) {
      if (host.isAbort(error) || host.aborting) {
        await queue.idle();
        for (const led of this.ledger.values()) if (led.status === 'active') this.close(led, 'aborted');
      }
      throw error;
    } finally {
      queue.close(failure('The run has ended.'));
      host.signal.removeEventListener('abort', stop);
      await queue.idle();
      await draining;
    }
  }

  open() { return [...this.ledger.values()].filter((led) => !CLOSED.has(led.status)); }

  gateRoles() { return this.host.workflow.gates.flatMap((stage, i) => stage.map((id) => ({ ...this.host.roleMap[id], stage: i }))); }

  publishes(result) {
    return this.host.conversation && result.ok && (result.keyword === 'ANSWER_READY' ? !this.plan : result.keyword === 'REPORT_READY' && Boolean(this.plan) && !this.open().length);
  }

  async lead() {
    const { host } = this;
    host.setStatus('michael', 'thinking', 'Leading the run...');
    const body = host.contextBlock() + leadRequestBody({ request: host.request, developer: host.roleMap.dwight, gates: this.gateRoles(), ...this.limits });
    host.deliver({ to: 'michael', from: 'human', kind: 'plan_request', body, summary: clip(`Lead: ${oneLine(host.request)}`, 140) });
    let session, nudges = 0, final = null, ended = 'The orchestrator ended the run without finishing it';
    for (;;) {
      const r = await host.runAgent('michael', {
        milestone: null, cycle: null, lead: true, session, tools: ORCHESTRATION_TOOLS, keywords: LEAD_KEYWORDS,
        onOrchestrate: (name, args) => this.queue.submit(name, args), timeoutMs: 0, maxTurns: 300,
        publishes: (result) => this.publishes(result)
      });
      session = 'continue';
      if (!r.ok) {
        const choice = await host.askHuman({ milestoneId: null, title: 'The orchestrator failed', reason: clip(`${host.subject('michael')} could not continue leading the run: ${r.failure?.message ?? 'unknown error'}`, 300), feedbackTarget: roleInSentence('michael'), skipLabel: 'end the run as it stands' });
        if (choice.decision === 'abort') throw host.aborted('Aborted by the human after the orchestrator failed');
        if (choice.decision === 'skip') { ended = 'The orchestrator failed and the human ended the run'; break; }
        if (choice.decision === 'feedback') host.deliver({ to: 'michael', from: 'human', kind: 'feedback', body: `# Human feedback\n\n${choice.feedback ?? ''}\n\nContinue leading the run with this in mind.`, summary: clip(`Human feedback: ${choice.feedback ?? ''}`, 140) });
        else host.deliver({ to: 'michael', from: 'michael', kind: 'progress', body: `# Continue the run\n\nYour previous turn ended with an error: ${r.failure?.message ?? 'unknown error'}\n\nContinue where you left off; call team_status if you are unsure where the run stands.`, summary: 'Continue leading the run after an error' });
        host.setStatus('michael', 'thinking', 'Leading the run...');
        continue;
      }
      if (!this.plan && r.keyword === 'ANSWER_READY') { final = { answer: r.text }; break; }
      const open = this.open();
      if (this.plan && !open.length) { final = { report: r.keyword === 'REPORT_READY' ? r.text : null }; break; }
      if (nudges >= MAX_NUDGES) break;
      nudges += 1;
      host.deliver({ to: 'michael', from: 'michael', kind: 'progress', body: leadNudgeBody(open.map((led) => ({ id: led.m.id, status: led.status, title: led.m.title })), Boolean(this.plan)), summary: clip(this.plan ? `Unfinished: ${open.map((led) => led.m.id).join(', ')}` : 'No plan and no answer yet', 140) });
      host.setStatus('michael', 'thinking', 'Leading the run...');
    }
    host.finishChat('michael');
    host.setStatus('michael', 'done', 'Run led to the end', 'michael');
    for (const led of this.open()) this.close(led, 'skipped', ended);
    return this.outcome(final);
  }

  outcome(final) {
    const { host } = this;
    if (final?.answer !== undefined) return { result: { status: 'success', summary: `Answered by ${roleInSentence('michael')}` }, reply: host.reply('michael', 'answer', final.answer) };
    if (!this.plan) return { result: { status: 'failed', summary: `${host.subject('michael')} ended the run without a plan or an answer` } };
    const outcomes = [...this.ledger.values()].map((led) => led.status);
    const passed = outcomes.filter((s) => s === 'passed').length;
    const counts = ['passed', 'skipped', 'blocked', 'failed', 'aborted'].map((status) => [status, outcomes.filter((s) => s === status).length]).filter(([, count]) => count > 0);
    const complete = passed === outcomes.length;
    return {
      result: { status: complete ? 'success' : 'partial', summary: complete ? `All ${passed} milestone${passed === 1 ? '' : 's'} passed` : counts.map(([status, count]) => `${count} ${status}`).join(', ') },
      ...(final?.report && host.conversation ? { reply: host.reply('michael', 'report', final.report) } : {})
    };
  }

  async command(name, args) {
    const { host } = this;
    if (host.aborting) return failure('The run is being aborted. End your turn now.');
    try {
      if (name === 'plan_set') return this.planSet(args);
      if (name === 'delegate') return await this.delegate(args);
      if (name === 'milestone_finish') return await this.finish(args);
      if (name === 'ask_human') return await this.askHuman(args);
      if (name === 'team_status') return this.status();
      return failure(`Unknown orchestration tool: ${name}`);
    } catch (error) {
      if (host.isAbort(error) || host.aborting) return failure('The run was aborted. End your turn now.');
      host.log('warn', `Orchestration tool ${name} failed: ${error.message}`);
      return failure(`${name} failed: ${error.message}`);
    }
  }

  // ---- plan_set -----------------------------------------------------------------------------

  planSet({ milestones }) {
    const { host } = this;
    if (this.plan && this.revision >= MAX_REVISIONS) return failure(`The plan was already revised ${MAX_REVISIONS} times; finish or close the milestones as they are.`);
    if (!Array.isArray(milestones) || !milestones.length || milestones.length > MAX_MILESTONES) return failure(`A plan needs 1 to ${MAX_MILESTONES} milestones. Nothing was published.`);
    const misplaced = milestones.findIndex((m, i) => m.id !== undefined && m.id !== `m${i + 1}`);
    if (misplaced >= 0) return failure(`milestones[${misplaced}].id must be m${misplaced + 1}: IDs follow the position. Leave id out or renumber. Nothing was published.`);
    const checked = validatePlan({ milestones: milestones.map(({ id, ...rest }) => rest) });
    if (checked.error) return failure(`Invalid plan: ${checked.error}. Nothing was published.`);
    if (this.plan) {
      for (const led of this.ledger.values()) {
        if (led.status === 'pending') continue;
        const next = checked.milestones.find((m) => m.id === led.m.id);
        if (!next || !sameMilestone(next, led.m)) return failure(`${led.m.id} is ${led.status}: repeat it unchanged at position ${led.index + 1} (same title, description, acceptanceCriteria and dependsOn). Only pending milestones can change. Nothing was published.`);
      }
    }
    const revision = this.plan ? this.revision + 1 : 0;
    const ledger = new Map();
    for (const [index, m] of checked.milestones.entries()) {
      const old = this.ledger.get(m.id);
      ledger.set(m.id, old && old.status !== 'pending' ? old : { m, index, status: 'pending', cycle: 0, failed: 0, stalled: 0, delivery: 0, gatePasses: new Map(), cycleFailed: 0, history: [], lastFailure: null, fingerprint: null, baseline: null, changed: null, devReport: '' });
    }
    for (const id of this.ledger.keys()) if (!ledger.has(id)) for (const role of ['dwight', ...this.gates]) host.finishChat(`${role}-${id}`);
    this.ledger = ledger;
    this.plan = checked;
    this.revision = revision;
    for (const { m, status } of ledger.values()) {
      if (status === 'pending') for (const role of ['dwight', ...this.gates]) host.register(role, m.id, { reopen: true });
    }
    host.publishPlan(checked, revision);
    return success({ revision, milestones: checked.milestones });
  }

  // ---- delegate -----------------------------------------------------------------------------

  async delegate({ tasks }) {
    const reject = (reason) => failure(`delegate rejected, nothing was started: ${reason}`);
    if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_TASKS) return reject(`give 1 to ${MAX_TASKS} tasks`);
    const seen = new Set(), developer = new Set(), checked = new Set();
    for (const [i, task] of tasks.entries()) {
      const where = `tasks[${i}]`;
      if (task.agent !== 'dwight' && !this.gates.includes(task.agent)) return reject(`${where}: unknown agent "${task.agent}"; use dwight or a configured gate (${this.gates.join(', ')})`);
      if (task.agent === 'dwight' && !task.milestone) return reject(`${where}: a Developer task needs a milestone`);
      if (task.milestone !== undefined) {
        if (!this.plan) return reject('there is no plan yet; publish milestones with plan_set first');
        const led = this.ledger.get(task.milestone);
        if (!led) return reject(`${where}: unknown milestone "${task.milestone}"; the plan has ${[...this.ledger.keys()].join(', ')}`);
        if (CLOSED.has(led.status)) return reject(`${where}: ${led.m.id} is already ${led.status}`);
        const missing = led.m.dependsOn.filter((id) => this.ledger.get(id)?.status !== 'passed');
        if (missing.length) return reject(`${where}: the prerequisites of ${led.m.id} have not passed (${missing.join(', ')}); finish them first or revise the plan`);
        if (task.agent !== 'dwight' && !reviewable(led)) return reject(`${where}: ${led.m.id} has no Developer delivery yet; delegate it to dwight first`);
        (task.agent === 'dwight' ? developer : checked).add(led.m.id);
      }
      const instance = task.milestone ? `${task.agent}-${task.milestone}` : task.agent;
      if (seen.has(instance)) return reject(`${where}: two tasks for ${instance} in one call`);
      seen.add(instance);
    }
    const both = [...developer].find((id) => checked.has(id));
    if (both) return reject(`${both} has a Developer task and a gate task in one call; gates check a finished delivery, so delegate them in a later call`);
    const slot = limiter(this.limits.maxParallel);
    // Settle every task before answering, even when one of them aborts the run.
    const guard = (task, work) => work().catch((error) => {
      if (this.host.isAbort(error) || this.host.aborting) throw error;
      const led = task.milestone ? this.ledger.get(task.milestone) : null;
      return { agent: task.agent, instanceId: led ? `${task.agent}-${led.m.id}` : task.agent, led, out: { cycle: led?.cycle ?? null, ok: false, keyword: null, report: '', error: error.message }, r: null };
    });
    const settled = await Promise.allSettled(tasks.map((task) => guard(task, () => task.agent === 'dwight' ? slot(() => this.developerTask(task)) : task.milestone ? this.gateTask(task) : this.runCheck(task))));
    const rejected = settled.find((s) => s.status === 'rejected');
    if (rejected) throw rejected.reason;
    const runs = settled.map((s) => s.value);
    this.judgeGates(runs);
    return success({ results: runs.map((run) => this.view(run)) });
  }

  async developerTask(task) {
    const { host } = this;
    const led = this.ledger.get(task.milestone), m = led.m;
    const run = { agent: 'dwight', instanceId: `dwight-${m.id}`, led, out: { cycle: led.cycle, ok: false, keyword: null, report: '' }, r: null };
    const end = (fields) => { Object.assign(run.out, fields); return run; };
    if (CLOSED.has(led.status)) return end({ error: `${m.id} is already ${led.status}` });
    if (led.status === 'pending') await this.start(led);
    const breaker = await this.breaker(led);
    if (breaker.skipped) return end({ skipped: true, error: `The human skipped ${m.id} when the circuit breaker tripped (${breaker.cause}); it is closed as skipped.` });
    led.cycle += 1;
    // The Developer can mutate the checkout even when the run later fails or is blocked.
    led.gatePasses.clear();
    led.changed = null;
    const feedback = breaker.feedback ?? null;
    const kind = feedback !== null ? 'feedback' : led.cycle === 1 ? 'task' : 'bug_report';
    const parallel = host.worktrees ? host.parallelTo()?.get(m.id) ?? [] : [];
    const completed = [...this.ledger.values()].filter((l) => l.status === 'passed').map((l) => l.m.id);
    const body = dwightMessage({ kind, milestone: m, request: host.request, completed, chatContext: host.developerContext, parallel, humanFeedback: feedback, orchestratorMessage: task.message });
    host.deliver({ to: 'dwight', from: feedback !== null ? 'human' : 'michael', kind, milestone: m.id, cycle: led.cycle, body, summary: clip(feedback !== null ? `Human feedback: ${feedback}` : `${m.id}: ${oneLine(task.message)}`, 140) });
    const r = run.r = await host.runAgent('dwight', { milestone: m.id, cycle: led.cycle, session: task.session ?? 'continue' });
    Object.assign(run.out, { cycle: led.cycle, ok: r.ok && r.keyword === 'TASK_COMPLETE', keyword: r.keyword ?? null, report: clipReport(r.text), changed: null, ...(r.ok ? {} : { error: r.failure?.message ?? `${host.subject('dwight')} could not run` }), ...(feedback !== null ? { humanFeedback: feedback } : {}) });
    if (!run.out.ok) {
      const reason = run.out.error ?? `${host.subject('dwight')} finished without [TASK_COMPLETE]`;
      this.failCycle(led, reason, r.text || reason);
      return run;
    }
    try { await this.snapshot(led); }
    catch (error) {
      const reason = `The Developer's snapshot failed: ${error.message}`;
      this.failCycle(led, reason, reason);
      return end({ ok: false, error: reason });
    }
    run.out.changed = led.changed;
    led.delivery += 1;
    led.deliveryCycle = led.cycle;
    led.devReport = r.text;
    return run;
  }

  async gateTask(task) {
    const { host } = this;
    const led = this.ledger.get(task.milestone), m = led.m, agent = task.agent;
    // The most recent check owns this verdict, including a failure to verify.
    led.gatePasses.delete(agent);
    const cycle = led.cycle, delivery = led.delivery, instanceId = `${agent}-${m.id}`;
    const run = { agent, instanceId, led, gate: true, out: { cycle, ok: false, keyword: null, report: '' }, r: null, result: 'error' };
    try {
      const dir = host.worktrees ? (await host.worktrees.createGateWorktree({ agent, milestoneId: m.id })).dir : undefined;
      const parallel = host.worktrees ? host.parallelTo()?.get(m.id) ?? [] : [];
      const body = handoffBody({ milestone: m, request: host.request, cycle, dwightReport: led.devReport, role: agent, definition: host.roleMap[agent], isolation: host.config.execution?.isolation, docker: host.config.execution?.sandbox?.mode === 'docker', changedFiles: host.worktrees?.changedFiles({ milestoneId: m.id }) ?? null, changedContents: host.worktrees?.changedContents({ milestoneId: m.id }) ?? null, parallel })
        + `\n\n## Orchestrator notes\n\n${task.message.trim()}`;
      host.deliver({ to: agent, from: 'dwight', kind: 'handoff', milestone: m.id, cycle, body, summary: clip(`${host.subject('dwight')} finished ${m.id}: ${summaryLine(led.devReport)}`, 140) });
      run.r = await host.runAgent(agent, { milestone: m.id, cycle, session: task.session ?? 'fresh', ...(dir ? { worktreeDir: dir } : {}) });
    } catch (error) {
      if (host.isAbort(error) || host.aborting) throw error;
      run.r = { ok: false, text: '', keyword: null, failure: { message: error.message } };
    }
    const r = run.r;
    run.result = !r.ok ? 'error' : r.keyword === 'BLOCKED' ? 'blocked' : r.keyword === host.passes[agent] ? 'passed' : 'failed';
    host.emit('gate_result', { milestoneId: m.id, cycle, stage: host.workflow.gates.findIndex((stage) => stage.includes(agent)), agent, instanceId, result: run.result, keyword: r.keyword ?? null });
    // A pass counts only for the delivery it checked.
    if (run.result === 'passed' && led.delivery === delivery) led.gatePasses.set(agent, delivery);
    Object.assign(run.out, { ok: run.result === 'passed', keyword: r.keyword ?? null, report: clipReport(r.text), ...(r.ok ? {} : { error: r.failure?.message ?? `${host.subject(agent)} could not run` }) });
    return run;
  }

  async runCheck(task) {
    const { host } = this;
    const agent = task.agent;
    const run = { agent, instanceId: agent, led: null, out: { cycle: null, ok: false, keyword: null, report: '' }, r: null };
    try {
      this.checks += 1;
      const dir = host.worktrees ? (await host.worktrees.createWorktree({ agent, milestoneId: `check${this.checks}` })).dir : undefined;
      host.register(agent);
      const milestones = [...this.ledger.values()].map((led) => ({ ...led.m, status: led.status }));
      host.deliver({ to: agent, from: 'michael', kind: 'handoff', body: runCheckBody({ request: host.request, milestones, message: task.message, definition: host.roleMap[agent] }), summary: clip(`Run check: ${oneLine(task.message)}`, 140) });
      run.r = await host.runAgent(agent, { milestone: null, cycle: null, session: task.session ?? 'fresh', ...(dir ? { worktreeDir: dir } : {}) });
    } catch (error) {
      if (host.isAbort(error) || host.aborting) throw error;
      run.r = { ok: false, text: '', keyword: null, failure: { message: error.message } };
    }
    const r = run.r;
    Object.assign(run.out, { ok: r.ok && r.keyword === host.passes[agent], keyword: r.keyword ?? null, report: clipReport(r.text), ...(r.ok ? {} : { error: r.failure?.message ?? `${host.subject(agent)} could not run` }) });
    return run;
  }

  // One failed cycle per milestone and delivery, however many gates failed in the call.
  judgeGates(runs) {
    const { host } = this;
    const byMilestone = new Map();
    for (const run of runs) if (run.gate && run.result === 'failed') byMilestone.set(run.led, [...(byMilestone.get(run.led) ?? []), run]);
    for (const [led, failures] of byMilestone) {
      const reason = failures.length === 1
        ? `${host.subject(failures[0].agent)} reported [${failures[0].r.keyword ?? 'MISSING_KEYWORD'}]: ${summaryLine(failures[0].r.text)}`
        : `Gates failed: ${failures.map((run) => `${host.names[run.agent]} [${run.r.keyword ?? 'MISSING_KEYWORD'}]`).join(', ')}`;
      this.failCycle(led, reason, failures.length === 1 ? failures[0].r.text : failures.map((run) => `${host.names[run.agent]}:\n${run.r.text}`).join('\n\n'), true);
    }
  }

  view(run) {
    const { host } = this;
    const session = host.sessions.get(run.instanceId);
    const contextTokens = run.r?.contextTokens ?? null, contextWindow = run.r?.contextWindow ?? null;
    const files = run.agent === 'dwight' && host.worktrees && run.r ? host.worktrees.changedFiles({ milestoneId: run.led.m.id }) : null;
    return {
      agent: run.agent, milestone: run.led?.m.id ?? null, ...run.out,
      ...(run.agent === 'dwight' ? { changed: run.out.changed ?? null } : {}),
      ...(files ? { changedFiles: files.slice(0, 50), ...(files.length > 50 ? { changedFilesOmitted: files.length - 50 } : {}) } : {}),
      usage: { input: run.r?.usage?.input ?? 0, output: run.r?.usage?.output ?? 0 },
      session: { id: run.r ? session?.sessionId ?? null : null, mode: run.r?.sessionMode ?? null, contextTokens, contextWindow, contextPercent: contextTokens !== null && contextWindow ? Math.round(contextTokens / contextWindow * 100) : null },
      ...(run.led ? { milestoneTokens: host.milestoneTokens.get(run.led.m.id) ?? 0, failedCycles: run.led.failed, milestoneStatus: run.led.status } : {})
    };
  }

  async start(led) {
    const { host } = this;
    led.status = 'active';
    if (!host.worktrees) led.baseline = await sharedFingerprint(host.config.workspace, host.hive.dir);
    host.milestoneTokens.set(led.m.id, 0);
    host.emit('milestone_started', { milestoneId: led.m.id, index: led.index, total: this.plan.milestones.length, title: led.m.title });
  }

  async snapshot(led) {
    const { host } = this;
    let fingerprint, baseline;
    if (host.worktrees) {
      await host.worktrees.snapshotWorktree({ agent: 'dwight', milestoneId: led.m.id });
      const snapshot = host.worktrees.snapshots.get(led.m.id);
      fingerprint = snapshotFingerprint(snapshot.entries);
      baseline = snapshotFingerprint(snapshot.baseline);
    } else {
      fingerprint = await sharedFingerprint(host.config.workspace, host.hive.dir);
      baseline = led.baseline;
    }
    const previous = led.fingerprint ?? baseline ?? null;
    led.changed = fingerprint === null || previous === null ? null : fingerprint !== previous;
    led.fingerprint = fingerprint;
  }

  // Deterministic stall rules only: in lead mode the orchestrator itself judges progress.
  failCycle(led, reason, text, gate = false) {
    const { host } = this;
    const { maxStalledCycles, milestoneTokenBudget } = this.limits;
    if (led.cycleFailed === led.cycle) return;
    led.cycleFailed = led.cycle;
    led.failed += 1;
    host.emit('cycle_result', { milestoneId: led.m.id, cycle: led.cycle, result: 'failed', failedCycles: led.failed, reason });
    const rule = led.changed === false ? 'no_change' : led.history.length && normalizeFailure(text) === normalizeFailure(led.history.at(-1).text) ? 'repeat' : null;
    led.history.push({ cycle: led.cycle, text, changed: led.changed });
    led.lastFailure = { reason, text, gate };
    if (!rule) { led.stalled = 0; return; }
    led.stalled += 1;
    led.lastFailure.progress = clip(oneLine(rule === 'no_change' ? `${host.subject('dwight')} delivered no file changes` : 'The full failure repeats'), 300);
    host.emit('progress_check', { milestoneId: led.m.id, cycle: led.cycle, verdict: 'stalled', source: 'rule', rule, reason: led.lastFailure.progress, changed: led.changed, stalledCycles: led.stalled, maxStalledCycles, tokens: host.milestoneTokens.get(led.m.id) ?? 0, tokenBudget: milestoneTokenBudget });
  }

  resetWindow(led, notify = led.failed > 0 || led.stalled > 0) {
    const { maxFailedCycles, maxStalledCycles, milestoneTokenBudget } = this.limits;
    led.failed = 0; led.stalled = 0; led.history = [];
    this.host.milestoneTokens.set(led.m.id, 0);
    if (notify) this.host.emit('circuit_breaker', { milestoneId: led.m.id, state: 'reset', failedCycles: 0, maxFailedCycles, stalledCycles: 0, maxStalledCycles, tokens: 0, tokenBudget: milestoneTokenBudget });
  }

  // The circuit breaker stays in code: checked before every Developer task, exactly as in classic runs.
  async breaker(led) {
    const { host } = this;
    const { maxFailedCycles, maxStalledCycles, milestoneTokenBudget } = this.limits;
    const id = led.m.id, tokens = host.milestoneTokens.get(id) ?? 0;
    const cause = led.stalled >= maxStalledCycles ? 'stalled' : milestoneTokenBudget > 0 && tokens >= milestoneTokenBudget ? 'budget' : led.failed >= maxFailedCycles ? 'limit' : null;
    if (!cause) return {};
    host.emit('circuit_breaker', { milestoneId: id, state: 'tripped', failedCycles: led.failed, maxFailedCycles, cause, stalledCycles: led.stalled, maxStalledCycles, tokens, tokenBudget: milestoneTokenBudget });
    const last = led.lastFailure ?? { reason: '', text: '' };
    const title = cause === 'stalled' ? `No progress on ${id}: ${last.progress ?? clip(oneLine(last.reason), 300)}` : cause === 'budget' ? `${id} used ${tokens} tokens without passing` : `${id} reached the cycle limit (${maxFailedCycles})`;
    const choice = await host.askHuman({ milestoneId: id, title, reason: breakerReason(title, last.text), excerpt: last.text ? excerpt(last.text) : null, ...(last.gate ? { excerptLabel: 'Gate reports' } : {}) });
    if (choice.decision === 'abort') throw host.aborted(`Aborted by the human at ${id}`);
    this.resetWindow(led);
    if (choice.decision === 'skip') {
      this.close(led, 'skipped', 'The human skipped the milestone when the circuit breaker tripped');
      return { skipped: true, cause };
    }
    return { cause, ...(choice.decision === 'feedback' ? { feedback: choice.feedback ?? '' } : {}) };
  }

  close(led, status, reason) {
    led.status = status;
    this.host.emit('milestone_finished', { milestoneId: led.m.id, status, ...(reason ? { reason } : {}) });
    for (const role of ['dwight', ...this.gates]) this.host.finishChat(`${role}-${led.m.id}`);
  }

  // ---- milestone_finish ---------------------------------------------------------------------

  async finish({ milestone, status, reason }) {
    const { host } = this;
    if (!this.plan) return failure('There is no plan yet; publish milestones with plan_set first.');
    const led = this.ledger.get(milestone);
    if (!led) return failure(`Unknown milestone "${milestone}"; the plan has ${[...this.ledger.keys()].join(', ')}.`);
    if (CLOSED.has(led.status)) return failure(`${milestone} is already ${led.status}.`);
    if (status !== 'passed') {
      const why = clip(oneLine(reason ?? ''), 300);
      if (!why) return failure(`milestone_finish with status "${status}" needs a reason.`);
      this.close(led, status, why);
      return success({ milestone, status, reason: why, open: this.open().map((l) => l.m.id) });
    }
    if (!reviewable(led)) return failure(`${milestone} has no Developer delivery yet; delegate it to dwight, then to the gates.`);
    const missing = this.gates.filter((gate) => led.gatePasses.get(gate) !== led.delivery);
    if (missing.length) return failure(`${milestone} cannot pass yet: ${missing.map((gate) => `${host.names[gate]} (${gate})`).join(', ')} ${missing.length === 1 ? 'has' : 'have'} not passed on the Developer's latest delivery (delivery ${led.delivery}). Delegate ${missing.length === 1 ? 'that gate' : 'those gates'} first.`);
    let files = null;
    if (host.worktrees) {
      try {
        const integration = await host.worktrees.integrateToTarget({ milestoneId: milestone });
        if (integration?.ok === false || integration?.conflicts?.length) throw new Error(integration.reason ?? 'Integration conflict');
        for (const file of integration?.notRestorable ?? []) host.log('warn', `Not restorable: ${file.path} (${file.reason})`);
        files = integration?.files ?? [];
        host.emit('milestone_integrated', { milestoneId: milestone });
      } catch (error) {
        return failure(`Integration of ${milestone} failed: ${error.message}. The milestone stays active; have the Developer rework the delivery and re-run the gates, or ask_human.`);
      }
    }
    host.emit('cycle_result', { milestoneId: milestone, cycle: led.cycle, result: 'passed', failedCycles: 0, reason: `All gates passed: ${this.gates.map((id) => `${host.names[id]} [${host.passes[id]}]`).join(', ')}` });
    this.close(led, 'passed');
    return success({ milestone, status: 'passed', integrated: Boolean(host.worktrees), ...(files ? { files: files.slice(0, 50) } : {}), open: this.open().map((l) => l.m.id) });
  }

  // ---- ask_human and team_status ------------------------------------------------------------

  async askHuman({ question, milestone }) {
    const { host } = this;
    if (milestone !== undefined && !this.ledger.has(milestone)) return failure(`Unknown milestone "${milestone}".`);
    const text = String(question).trim();
    const choice = await host.askHuman({ milestoneId: milestone ?? null, title: `${host.subject('michael')} asks`, reason: clip(text, 300), excerpt: text.length > 300 ? text : null, excerptLabel: 'Question', feedbackTarget: roleInSentence('michael'), skipLabel: 'skip (the orchestrator decides what that means)' });
    if (choice.decision === 'abort') return failure('The human aborted the run. End your turn now.');
    return success({ decision: choice.decision, ...(choice.decision === 'feedback' ? { feedback: choice.feedback ?? '' } : {}) });
  }

  status() {
    const { host } = this;
    return success({
      planRevision: this.plan ? this.revision : null,
      plan: this.plan?.milestones ?? [],
      milestones: [...this.ledger.values()].map((led) => ({ id: led.m.id, status: led.status, cycle: led.cycle, failedCycles: led.failed, stalledCycles: led.stalled, delivery: led.delivery, reviewable: reviewable(led), gatesPassedOnLatest: reviewable(led) ? this.gates.filter((gate) => led.gatePasses.get(gate) === led.delivery) : [], tokens: host.milestoneTokens.get(led.m.id) ?? 0 })),
      sessions: [...host.sessions].map(([instance, s]) => ({ instance, agent: host.instances.get(instance)?.agent ?? instance, milestone: host.instances.get(instance)?.milestoneId ?? null, invocations: s.invocations, sessionId: s.sessionId, contextTokens: s.contextTokens, contextWindow: s.contextWindow, lastKeyword: s.lastKeyword, running: s.running })),
      limits: this.limits
    });
  }
}
