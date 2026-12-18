import fs from 'node:fs';
import { excerpt, nowIso, writeFileAtomicSync } from './util.js';
import { createTeamJournal, emptyUsage, usageCounter } from './team-journal.js';
import { safePath } from './worktree.js';
import { checksImproved, goalChecks, outstanding, reviewGoalChecks } from './goal-evidence.js';

export { checksImproved, goalChecks, goalChecksInstruction, goalReportExcerpt, goalReportProse,
  goalShellTrace, reviewGoalChecks, validCheckId, validTestName } from './goal-evidence.js';

const addUsage = (a, b) => ({ used: a.used + b.used, missing: a.missing + b.missing });

function* journalFiles(hive, runId, current) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw Error('Invalid goal attempt ID');
  const archive = `runs/${runId}/events.jsonl`, live = 'events.jsonl';
  // A concurrent run can archive the file between the two probes.
  for (const relative of current ? [live, archive] : [archive, live, archive]) {
    yield safePath(hive, relative);
  }
}

function journalAttempt(files, runId, journal) {
  for (const file of files) {
    const view = journal(file, runId);
    if (view) return view.attempt;
  }
  return { tokens: 0, missing: 1 };
}

const repairId = 'm8';
const COMPACT_REPORT_LIMIT = 4000;

export class GoalProgress {
  #journals = new Map();

  constructor(hive, goal, journal = createTeamJournal()) {
    this.readJournal = journal;
    this.hive = hive;
    this.goal = goal;
    this.file = safePath(hive, 'control/goal-progress.json');
    try {
      this.state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (this.state?.v !== 1) throw Error('Unsupported goal checkpoint version');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.state = { v: 1, runId: null, earlierUsage: emptyUsage(), plan: null, milestones: {}, pause: null, finalQA: null };
    }
  }

  // Read each journal once per checkpoint snapshot. The budget and attempt list
  // should describe the same events even as a live run appends another line.
  #journal(runId) {
    if (!this.#journals.has(runId)) {
      const files = journalFiles(this.hive, runId, runId === this.goal.runId);
      this.#journals.set(runId, journalAttempt(files, runId, this.readJournal));
    }
    return this.#journals.get(runId);
  }

  // Capture each projection while it is hot. Large histories can exceed the
  // shared cache and a paused attempt may still live in the active file.
  async prepareHistory() {
    const { runId, attemptLog } = this.goal;
    const ids = new Set((attemptLog ?? []).filter(row => row.tokens == null).map(row => row.runId));
    if (!this.state.sealedUsage && (this.state.runId ?? runId)) ids.add(this.state.runId ?? runId);
    if (!attemptLog && runId) ids.add(runId);
    for (const id of ids) {
      let view;
      for (const file of journalFiles(this.hive, id, id === runId)) {
        view = await this.readJournal.warm(file, id);
        if (view) break;
      }
      this.#journals.set(id, view?.attempt ?? { tokens: 0, missing: 1 });
    }
  }

  get usage() {
    if (this.currentUsage) return addUsage(this.state.earlierUsage, this.currentUsage.value());
    if (this.state.sealedUsage) return addUsage(this.state.earlierUsage, this.state.sealedUsage);
    const runId = this.state.runId ?? this.goal.runId;
    if (!runId) return emptyUsage();
    const { tokens: used, missing } = this.#journal(runId);
    // Older goals recorded only the last attempt's identity.
    const earlier = this.state.runId ? this.state.earlierUsage : { used: 0, missing: Math.max(0, this.goal.attempts - 1) };
    return addUsage(earlier, { used, missing });
  }

  get budget() {
    const { used, missing } = this.usage;
    const limit = this.goal.tokenLimit ?? null;
    return { limit, used, missing, remaining: limit === null ? null : Math.max(0, limit - used) };
  }

  get attemptStats() {
    if (!this.currentUsage) return;
    const stats = this.currentUsage.summary();
    try { stats.hadBackup = fs.existsSync(safePath(this.hive, `restore-points/${this.state.runId}/manifest.json`)); }
    catch { /* A backup we cannot inspect must not obscure the terminal result. */ }
    return stats;
  }

  get history() {
    const { attemptLog, attempts, runId, status } = this.goal;
    const known = attemptLog ?? (runId ? [{ runId, number: attempts }] : []);
    return known.map(row => {
      const record = row.tokens == null ? { ...row, ...this.#journal(row.runId) } : row;
      const current = row.runId === runId && ['running', 'owned'].includes(status);
      return { ...record, status: record.status ?? (current ? status : 'interrupted') };
    });
  }

  get pendingInspection() { return this.inspectionFor(); }

  inspectionFor(instanceId) {
    const tools = Object.values(this.state.uncertainTools ?? {}).filter(tool => instanceId === undefined || tool.instanceId === instanceId);
    if (!tools.length) return null;
    return {
      kind: 'uncertain_tool',
      reason: `Interrupted tool outcome needs inspection: ${tools.map(t => `${t.instanceId} ${t.tool} ${t.detail}`).join(', ')}`,
      needed: 'Inspect the command, external path, or recipient, then resume with --acknowledge-uncertain and describe the outcome with --feedback.'
    };
  }

  get plan() {
    if (!this.state.plan) return null;
    return { milestones: [...this.state.plan.milestones, ...(this.state.repair ? [this.state.repair] : [])] };
  }

  get testRequirements() {
    const tests = this.goal.expectedTests;
    if (!tests?.length) return '';
    return '## Required final tests\n\nUse these exact check IDs and Node test titles. Each ID must cite a passing shell request during final QA.\n'
      + tests.map(({ id, name }) => `- ${id} = ${name}`).join('\n');
  }

  begin(runId) {
    this.state.earlierUsage = this.usage;
    this.state.runId = runId;
    delete this.state.sealedUsage;
    this.currentUsage = usageCounter();
    this.state.pause = null;
    if (!this.state.finalQA && this.goal.feedback) this.state.legacyFeedback = excerpt(this.goal.feedback, 60, COMPACT_REPORT_LIMIT);
    this.save();
  }

  seal() {
    if (this.currentUsage) {
      this.state.sealedUsage = this.currentUsage.value();
      this.save();
    }
  }

  save() {
    writeFileAtomicSync(this.file, JSON.stringify(this.state) + '\n');
  }

  observe(event) { this.currentUsage?.add(event); }

  progress(kind, reason) {
    this.state.lastProgress = { kind, reason, at: nowIso(), runId: this.state.runId };
  }

  pause(kind, reason, needed, milestoneId = null) {
    this.state.pause = { kind, reason, needed, milestoneId };
    this.save();
  }

  setPlan(plan) {
    this.state.plan = plan;
    this.progress('plan', 'Saved the milestone plan');
    this.save();
  }

  milestone(id) { return this.state.milestones[id] ??= {}; }

  reviewGate(id, role, result) {
    if (!id) {
      const { shellTrace, ...answer } = result;
      if (shellTrace) answer.shell = shellTrace.data;
      return reviewGoalChecks(answer, role, this.state.finalQA?.checks, shellTrace, this.goal.expectedTests);
    }
    const record = this.milestone(id);
    const open = record.openChecks ??= {};
    const previous = Object.hasOwn(open, role.id) ? open[role.id] : [];
    const reviewed = reviewGoalChecks(result, role, previous);
    const pending = outstanding(reviewed.checks);
    if (previous.length || pending.length) {
      open[role.id] = pending;
      this.save();
    }
    return reviewed;
  }

  prepare(fingerprint, policy, feedback) {
    const drift = !fingerprint || this.state.fingerprint !== fingerprint || this.state.policy !== policy;
    if (drift) {
      for (const m of Object.values(this.state.milestones)) if (m.evidence) m.revalidate = true;
      if (this.state.finalQA) this.state.finalQA.revalidate = true;
    }
    this.state.fingerprint = fingerprint;
    this.state.policy = policy;
    if (feedback) this.state.humanFeedback = feedback;
    if (feedback && this.state.finalQA?.keyword === 'TEST_FAILED'
        && (!this.state.repair || this.state.milestones[repairId]?.evidence)) this.scheduleRepair();
    this.save();
  }

  passed(id, evidence, fingerprint) {
    const milestone = this.milestone(id);
    Object.assign(milestone, { evidence, revalidate: !fingerprint, finding: null, checkout: null, tool: null });
    this.state.fingerprint = fingerprint;
    this.progress('milestone', `${id} passed all configured gates`);
    this.save();
  }

  finding(id, text, fingerprint) {
    const milestone = this.milestone(id);
    milestone.finding = { text: excerpt(text, 60, COMPACT_REPORT_LIMIT), checks: goalChecks(text), fingerprint };
    this.save();
  }

  scheduleRepair() {
    const { text, checks } = this.state.finalQA;
    this.state.repair = {
      id: repairId, title: 'Address final QA findings',
      description: 'Resolve the outstanding findings from the integrated-project verification. Preserve the completed work.',
      acceptanceCriteria: checks.filter(c => c.status !== 'passed').map(c => `${c.id} — ${c.evidence}`),
      dependsOn: this.state.plan.milestones.map(m => m.id)
    };
    this.state.milestones[repairId] = { finding: { text, checks } };
  }

  finishQA(result, fingerprint) {
    const previous = this.state.lastFailure ??
      (this.state.finalQA?.keyword === 'TEST_FAILED' ? this.state.finalQA : null);
    const checks = result.checks ?? goalChecks(result.text);
    const text = excerpt(result.text || result.failure?.message || 'QA returned no report', 60, COMPACT_REPORT_LIMIT);
    const keyword = result.ok ? result.keyword : null;
    this.state.finalQA = { keyword, text, checks, shell: result.shell, fingerprint, runId: this.state.runId, at: nowIso() };
    // A blocked or interrupted verifier did not assess the repair. Keep
    // the last failing snapshot even if this call hit a provider error.
    const baseline = keyword === 'TEST_FAILED' ? this.state.finalQA : previous;
    if (baseline) this.state.lastFailure = { fingerprint: baseline.fingerprint, checks: baseline.checks.map(({ id, status }) => ({ id, status })) };
    if (keyword === 'TEST_PASSED') {
      delete this.state.lastFailure;
      this.state.pause = null;
      this.progress('final_qa', 'QA verified the complete original objective');
    } else if (keyword === 'TEST_FAILED') {
      const improved = !result.incomplete && fingerprint && previous?.fingerprint && fingerprint !== previous.fingerprint && checksImproved(previous.checks, checks);
      if (!previous || improved) {
        if (improved) this.progress('final_qa', 'Final QA verified additional checks');
        this.scheduleRepair();
        if (this.goal.canAutoRetry) this.pause('qa_retry', text, 'Repair the outstanding findings and rerun final QA.');
        else this.pause('attempt_limit', 'Goal paused at the attempt limit.', 'Resume to repair the outstanding QA findings.');
      } else {
        this.pause('stalled', text, previous.checks.length && !result.incomplete
          ? 'Show that an outstanding check now passes, or supply guidance with --feedback.'
          : 'QA could not compare unresolved checks. Recheck the same IDs in a valid checklist or supply guidance with --feedback.');
      }
    } else {
      this.pause('qa_blocked', result.issue ?? text, 'Provide the input or verification evidence requested by QA.');
    }
    this.save();
    return this.state.pause;
  }

  get handoff() {
    const last = this.state.finalQA?.text ?? this.state.legacyFeedback ?? this.goal.feedback ?? this.goal.summary;
    return last ? `## Previous goal evidence\n\n${excerpt(last, 40, COMPACT_REPORT_LIMIT)}\n\nInspect the current workspace and address the outstanding objective.` : '';
  }

  get milestones() {
    return (this.plan?.milestones ?? []).map(m => {
      const record = this.state.milestones[m.id] ?? {};
      const active = this.goal.status === 'running' && record.checkout?.runId === this.goal.runId;
      const status = active ? 'active' : record.revalidate ? 'revalidate' : record.evidence ? 'passed' : record.checkout ? 'interrupted' : 'pending';
      const openChecks = Object.fromEntries(Object.entries(record.openChecks ?? {}).filter(([, checks]) => checks.length));
      return { id: m.id, title: m.title, status, acceptanceCriteria: m.acceptanceCriteria,
        evidence: record.evidence ?? null, openChecks, finding: record.finding?.text ?? null, recovery: record.checkout ?? null };
    });
  }
}
