import fs from 'node:fs';
import { excerpt, nowIso, withFsRetry, writeFileAtomicSync } from './util.js';
import { amount } from './usage.js';
import { safePath } from './worktree.js';
import { testKey } from './agent/suite-results.js';

const emptyUsage = () => ({ used: 0, missing: 0 });
const addUsage = (a, b) => ({ used: a.used + b.used, missing: a.missing + b.missing });
const tokens = (usage) => amount(usage?.input) + amount(usage?.output);

function usageCounter() {
  const total = emptyUsage(), active = new Map();
  const attempt = { calls: 0, outsideWrites: 0 };
  return {
    add(event) {
      if (event.type === 'run_started') {
        attempt.startedAt = event.ts;
        attempt.isolation = event.execution?.isolation;
      }
      if (event.type === 'outside_write') attempt.outsideWrites++;
      if (event.type === 'run_finished') {
        attempt.status = event.status;
        attempt.summary = String(event.summary ?? '').slice(0, 600);
        attempt.endedAt = event.ts;
      }
      const id = event.instanceId ?? event.agent;
      if (event.type === 'instance_started') active.set(id, { used: 0, missing: 0 });
      if (event.type === 'agent_usage' || event.type === 'agent_usage_missing') {
        attempt.calls++;
        const usage = active.get(id) ?? { used: 0, missing: 0 };
        total.used += tokens(event.usage);
        usage.used += tokens(event.usage);
        if (event.type === 'agent_usage_missing') { total.missing++; usage.missing++; }
        active.set(id, usage);
      }
      if (event.type === 'agent_finished') {
        const recorded = active.get(id) ?? emptyUsage();
        const used = tokens(event.usage);
        total.used += Math.max(0, used - recorded.used);
        if (!recorded.missing && !used && !recorded.used) total.missing++;
        active.delete(id);
      }
    },
    value: () => ({ ...total, missing: total.missing + active.size }),
    summary: () => ({ ...attempt, tokens: total.used, missing: total.missing + active.size })
  };
}

// The journal already holds command text. Keep only the event number and observed outcome here.
export function goalShellTrace(scripted, runId) {
  const data = { scripted, ok: 0, error: 0, unknown: 0, recent: [] };
  // The verifier can cite an early command after running many more. Persist only
  // the cited results and the last ten requests.
  const requests = [], titles = new Map();
  let pending;
  return {
    data,
    request: number => ({ runId, ...(requests[number - 1] ?? { status: 'missing' }) }),
    passed: (number, name) => titles.get(number)?.includes(testKey(name)) ?? false,
    start({ seq, tool }) {
      if (tool !== 'bash' && tool !== 'powershell') return;
      pending = { seq, tool, status: 'unknown', exitCode: null };
      requests.push(pending);
      data.unknown++;
      data.recent.push(pending);
      if (data.recent.length > 10) data.recent.shift();
    },
    finish(result) {
      if (!pending || result?.tool !== pending.tool) return;
      if (!result.uncertain) {
        data.unknown--;
        pending.status = result.isError ? 'error' : 'ok';
        pending.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
        if (result.truncated) pending.truncated = true;
        if (result.tests) pending.tests = result.tests;
        if (result.testHashes) titles.set(requests.length, result.testHashes);
        data[pending.status]++;
      }
      pending = null;
    }
  };
}

function journalAttempt(hive, runId) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw Error('Invalid goal attempt ID');
  const counter = usageCounter();
  let found = false;
  // The recorder may archive the current journal during a concurrent status read.
  for (const relative of ['events.jsonl', `runs/${runId}/events.jsonl`]) {
    let events;
    try { events = withFsRetry(() => fs.readFileSync(safePath(hive, relative), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const line of events.slice(0, events.lastIndexOf('\n') + 1).split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.runId !== runId) continue;
      found = true;
      counter.add(event);
    }
    if (found) break;
  }
  return found ? counter.summary() : { tokens: 0, missing: 1 };
}

const repairId = 'm8';
const COMPACT_REPORT_LIMIT = 4000;
export const validCheckId = id => typeof id === 'string' && /^[\w.:-]{1,120}$/.test(id);
export const validTestName = name => typeof name === 'string' && name.trim().length > 0 && name.length <= 240 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name);
export const goalChecksInstruction = `Include a fenced json block with {"checks":[{"id":"stable-check-id","status":"passed","evidence":"test name, result, or missing evidence"}]}. Report 1 to 30 unique checks. Use 1 to 120 letters (A-Z, a-z), digits, underscores, dots, colons or hyphens per ID. Each status must be passed, failed, or blocked. Recheck all earlier unresolved findings under the same IDs and include any new findings. Give specific evidence for each check. Put the verdict keyword alone on the last line.`;

const fences = /```([^\r\n]*)\r?\n([\s\S]*?)(```|$)/g;
const checklistLanguage = language => /^(json)?$/i.test(language.trim());

function reportParts(text) {
  const content = String(text ?? '').trim().replace(/(^|\n)[ \t]*\[[A-Z][A-Z0-9_]*\]$/, '$1');
  const blocks = [];
  let closed = true, after = 0;
  let prose = content.replace(fences, (block, language, body, end, offset) => {
    after = offset + block.length;
    if (!end) closed = false;
    if (!checklistLanguage(language)) return block;
    blocks.push(body);
    return /"checks"\s*:/.test(body) ? '' : block;
  });
  // Some providers omit the fence. Recognize a checklist after any code examples.
  const tail = content.slice(after);
  const start = tail.search(/(?:^|\n)[ \t]*\{\s*"checks"\s*:/);
  if (start >= 0) {
    const body = tail.slice(start);
    blocks.push(body);
    prose = prose.slice(0, -body.length);
  }
  return { blocks, closed, prose: prose.trim() };
}

// A prose-only report is valid. An invalid checklist cannot support a pass.
function parseChecks(text, trace) {
  const { blocks, closed } = reportParts(text);
  if (!closed) return null;
  const checks = [], ids = new Set();
  for (const body of blocks) {
    let report;
    try { report = JSON.parse(body); }
    catch {
      if (/"checks"\s*:/.test(body)) return null;
      continue;
    }
    if (!report || !Object.hasOwn(report, 'checks')) continue;
    if (!Array.isArray(report.checks) || !report.checks.length || checks.length + report.checks.length > 30) return null;
    for (const check of report.checks) {
      if (!validCheckId(check?.id) || ids.has(check.id)
          || !['passed', 'failed', 'blocked'].includes(check.status) || typeof check.evidence !== 'string' || !check.evidence.trim()) return null;
      ids.add(check.id);
      const parsed = { id: check.id, status: check.status, evidence: check.evidence.trim().slice(0, 500) };
      if (trace && check.inspection === true) {
        if (Object.hasOwn(check, 'testRun') || Object.hasOwn(check, 'testName')) return null;
        parsed.inspection = true;
      }
      if (trace && Object.hasOwn(check, 'testName')) {
        if (!validTestName(check.testName)) return null;
        parsed.testName = check.testName.trim();
      }
      if (trace && Object.hasOwn(check, 'testRun')) {
        if (!Number.isSafeInteger(check.testRun) || check.testRun < 1) return null;
        parsed.testRun = check.testRun;
        parsed.testResult = trace.request(check.testRun);
      }
      checks.push(parsed);
    }
  }
  return checks;
}

export function goalReportProse(text) {
  return reportParts(text).prose;
}

export function goalChecks(text) {
  return parseChecks(text) ?? [];
}

const outstanding = checks => checks.filter(c => c.status !== 'passed');

function testIssue({ status, exitCode, tests }) {
  if (status === 'missing') return 'is missing';
  if (status === 'unknown') return 'has an unknown outcome';
  if (status !== 'ok' || exitCode !== 0) return exitCode == null ? 'did not complete successfully' : `failed with exit code ${exitCode}`;
  if (tests?.failed || tests?.cancelled) return 'reported failed or cancelled tests';
  if (tests?.passed === 0) return 'reported no passing tests';
}

export function reviewGoalChecks(result, role, previous = [], trace, expectedTests = []) {
  const prior = outstanding(previous);
  if (!result.ok) return { ...result, checks: prior };
  const reported = parseChecks(result.text, trace);
  const required = new Map(expectedTests.map(({ id, name }) => [id, name]));
  const conflicts = [];
  for (const check of reported ?? []) {
    const expected = required.get(check.id);
    required.delete(check.id);
    const different = expected && check.testName && expected !== check.testName;
    if (expected) check.testName = expected;
    if (check.testName) check.testMatched = !different && Boolean(trace?.passed(check.testRun, check.testName));
    if (check.status !== 'passed') continue;
    const problem = check.testResult && testIssue(check.testResult);
    if (problem || check.testMatched === false) {
      check.status = 'blocked';
      if (problem) conflicts.push(`${check.id} cites shell #${check.testRun}, which ${problem}.`);
      else if (different) conflicts.push(`Check "${check.id}" names a different test. Cite "${check.testName}" with its passing shell request.`);
      else if (!check.testRun) conflicts.push(`Check "${check.id}" must cite a shell request for the test "${check.testName}".`);
      else if (check.testResult.truncated) conflicts.push(`Check "${check.id}" cites shell #${check.testRun}, whose output was truncated. Run a narrower selection that shows "${check.testName}" passing.`);
      else conflicts.push(`Check "${check.id}" cites shell #${check.testRun}, which did not report a passing test named "${check.testName}".`);
    }
  }
  const missing = prior.filter(old => !reported?.some(c => c.id === old.id));
  // Keep the unresolved IDs within the next report's capacity, even after repeated omissions.
  const checks = missing.length + (reported?.length ?? 0) > 30 ? prior : [...missing, ...(reported ?? [])];
  if (result.keyword !== role.passKeyword) return { ...result, checks, incomplete: missing.length > 0 };
  const pending = outstanding(checks);
  const verdict = `[${role.passKeyword}]`;
  const text = String(result.text ?? '').trim();
  const body = text.endsWith(verdict) ? text.slice(0, -verdict.length).trimEnd() : text;
  const decisions = [verdict, `[${role.failKeyword}]`, '[BLOCKED]'];
  const earlierVerdict = body.replace(fences, '').split('\n').some(line => decisions.includes(line.trim()));
  let issue, keyword = 'BLOCKED';
  if (!reported) issue = 'Invalid checklist. Close code fences and supply unique check IDs, valid statuses and nonempty evidence. Any testRun must be a positive integer.';
  else if (missing.length) issue = `Missing verification for earlier checks: ${missing.map(c => c.id).join(', ')}.`;
  else if (required.size) issue = `Missing required test checks: ${[...required.keys()].join(', ')}.`;
  else if (!body || earlierVerdict || text.slice(text.lastIndexOf('\n') + 1).trim() !== verdict)
    issue = 'Provide verification evidence followed by a single verdict on its own final line.';
  else if (conflicts.length) issue = conflicts.join(' ');
  else if (pending.length) {
    issue = `Unresolved checks: ${pending.map(c => c.id).join(', ')}.`;
    if (pending.every(c => c.status === 'failed')) keyword = role.failKeyword;
  } else return { ...result, checks };
  return { ...result, checks, keyword, issue, text: [issue, body, `[${keyword}]`].filter(Boolean).join('\n\n') };
}

export function checksImproved(before, after) {
  const old = before.filter(c => c.status !== 'passed');
  const current = new Map(after.map(c => [c.id, c.status]));
  return old.length > 0 && old.every(c => current.has(c.id)) && old.some(c => current.get(c.id) === 'passed')
    && after.filter(c => c.status !== 'passed').length < old.length;
}

export function goalReportExcerpt(report) {
  if (!report?.checks?.length) return excerpt(report?.text, 40, 3500);
  const context = excerpt(goalReportProse(report.text), 12, 1000);
  const checks = report.checks.map(check => `- ${check.id} [${check.status}] ${check.evidence.slice(0, 120)}`);
  return [context, ...checks].filter(Boolean).join('\n');
}

export class GoalProgress {
  #journals = new Map();

  constructor(hive, goal) {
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
    if (!this.#journals.has(runId)) this.#journals.set(runId, journalAttempt(this.hive, runId));
    return this.#journals.get(runId);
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

  get pendingInspection() {
    const tools = Object.values(this.state.uncertainTools ?? {});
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
    const previous = this.state.finalQA;
    const checks = result.checks ?? goalChecks(result.text);
    const text = excerpt(result.text || result.failure?.message || 'QA returned no report', 60, COMPACT_REPORT_LIMIT);
    const keyword = result.ok ? result.keyword : null;
    this.state.finalQA = { keyword, text, checks, shell: result.shell, fingerprint, runId: this.state.runId, at: nowIso() };
    if (keyword === 'TEST_PASSED') {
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
        this.pause('stalled', text, 'Show that an outstanding check now passes, or supply guidance with --feedback.');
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
