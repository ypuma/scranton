import path from 'node:path';
import fs from 'node:fs';
import { createProjectRegistry, defaultDataDir, derivedChatTitle } from './projects.js';
import { findWorkspaceProject, workspaceProject } from './pipeline-cli.js';
import { goalStatus, goalUndoPreview } from './goal-status.js';
import { safeTerminal } from './cli-live.js';
import { cliRecoveryStatus } from './run-lease.js';
import { goalReportProse, validCheckId, validTestName } from './goal-progress.js';
import { ROLE_NAMES } from './workflow.js';
import { oneLine } from './util.js';

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const scopeFlags = ['workspace', 'project', 'data', 'ascii'];
const runFlags = ['attempts', 'gates', 'parallel', 'trusted-host', 'sandbox', 'sandbox-image', 'sandbox-network',
  'permissions', 'approve', 'approval-timeout', 'max-cycles', 'max-stalled', 'milestone-tokens', 'timeout-min', 'on-breaker', 'verbose', 'quiet'];
const savedFlags = runFlags.filter(key => !['attempts', 'quiet', 'verbose'].includes(key));

function tokenCount(value, flag) {
  if (value === undefined) return null;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw fail(`--${flag} needs a positive integer`);
  return n;
}

function expectedTests(values = []) {
  const ids = new Set();
  if (values.length > 30) throw fail('Use --expect-test at most 30 times, once per required check ID');
  return values.map(value => {
    const split = value.indexOf('=');
    const id = value.slice(0, split).trim(), name = value.slice(split + 1).trim();
    if (split < 1 || !validCheckId(id) || ids.has(id) || !validTestName(name))
      throw fail('Use --expect-test "ID=TEST NAME" with a unique check ID and one test name of 1 to 240 characters');
    ids.add(id);
    return { id, name };
  });
}

function mergeOptions(saved, overrides) {
  const options = { ...saved };
  // An explicit mode replaces the previous selection. Conflicts in this command
  // still go through normal config validation.
  if (overrides['trusted-host'] || overrides.sandbox !== undefined) {
    delete options.sandbox;
    delete options['trusted-host'];
    if (overrides.sandbox !== 'docker') delete options['sandbox-image'];
  }
  return { ...options, ...overrides };
}

const roleName = agent => Object.hasOwn(ROLE_NAMES, agent) ? ROLE_NAMES[agent] : agent;
const checkLine = check => `[${check.status}] ${check.id} - ${oneLine(check.evidence)}`;

function shellLine(label, { seq, status, exitCode, tests, truncated, testReport }) {
  const outcome = exitCode == null ? status : `${status === 'error' ? 'error, ' : ''}exit ${exitCode}`;
  const counts = !tests ? 'test count unknown' : !tests.total ? 'no tests discovered' : [
    `${tests.passed}/${tests.total} ${tests.total === 1 ? 'test' : 'tests'} passed`,
    ...['failed', 'cancelled', 'skipped', 'todo'].filter(key => tests[key]).map(key => `${tests[key]} ${key}`)
  ].join(', ');
  const report = { untyped: 'ambiguous titles, use --test-reporter=tap', multiple: 'multiple test reports',
    failed: 'test failures observed', empty: 'no passing tests observed' }[testReport];
  return [label, seq != null && `event ${seq}`, outcome, counts, report, truncated && 'output truncated'].filter(Boolean).join(' | ');
}

function finalReport(report) {
  const origin = report.runId ? ` in ${report.runId}` : '';
  const lines = [`Final QA [${report.keyword ?? 'no verdict'}]${origin}${report.revalidate ? ' (needs revalidation)' : ''}`];
  const results = new Map();
  if (report.shell) {
    const { scripted, ok, error, unknown, recent } = report.shell;
    const total = ok + error + unknown;
    const source = scripted ? ' (scripted run)' : '';
    lines.push(total ? `Shell requests${source}: ${total} | ${ok} OK | ${error} error${error === 1 ? '' : 's'} | ${unknown} unknown`
      : `No shell requests recorded for final QA${source}.`);
    recent.forEach((request, i) => {
      if (request.tests) results.set(`shell #${total - recent.length + i + 1}`, request);
    });
  }
  const prose = goalReportProse(report.text);
  if (prose) lines.push(prose);
  for (const check of report.checks) {
    let ref = '';
    if (check.testResult) {
      const { runId } = check.testResult;
      ref = `shell #${check.testRun}` + (runId === report.runId ? '' : ` in ${runId}`);
      results.set(ref, check.testResult);
    }
    const source = ref || (check.inspection ? 'inspection only' : 'report only');
    lines.push(`  ${checkLine(check)} (${source})`);
    if (check.testName) lines.push(`    ${check.testMatched ? 'Matched' : 'Unmatched'} test: ${check.testName}`);
  }
  for (const [label, request] of results) lines.push(`  ${shellLine(label, request)}`);
  return lines.join('\n');
}

function totals(goal) {
  const passed = goal.milestones.filter(m => m.status === 'passed').length;
  const progress = goal.milestones.length ? `${passed}/${goal.milestones.length} passed` : 'no saved plan';
  const { limit, used, missing, remaining } = goal.budget;
  return [
    `Attempts: ${goal.attempts} | Milestones: ${progress} | Chat: ${goal.chatId}`,
    `Goal tokens: ${used} recorded${limit === null ? '' : ` of ${limit} | ${remaining} remaining`}${missing ? ` | ${missing} missing or incomplete usage record(s)` : ''}`
  ];
}

function show(goal, stdout, json) {
  if (json) { stdout.write(JSON.stringify(goal, null, 2) + '\n'); return; }
  if (!goal) { stdout.write('No goal in this project.\n'); return; }
  const lines = [`Goal (${goal.status}): ${goal.objective}`, ...totals(goal)];
  if (goal.history.length > 1) {
    for (const row of goal.history.slice(-5))
      lines.push(`Attempt ${row.number} [${row.status}] ${row.runId} | ${row.tokens} tokens${row.missing ? ' (incomplete)' : ''}`);
    if (goal.history.length > 5) lines.push('Use --json for all attempts.');
  }
  if (goal.historyMissing) lines.push(`Earlier attempts without a recorded run ID: ${goal.historyMissing}`);
  for (const { id, name } of goal.expectedTests) lines.push(`Required test for ${id}: ${name}`);
  if (goal.summary && goal.summary !== goal.pause?.reason && goal.finalQA?.runId !== goal.runId) lines.push(goal.summary);
  const verified = new Map();
  for (const m of goal.milestones) {
    lines.push(`- ${m.id} ${m.title} [${m.status}]`);
    if (m.status === 'passed' && m.evidence?.gates.length) {
      const gates = m.evidence.gates.map(g => `${roleName(g.agent)} [${g.keyword}]`).join(', ');
      const key = `${gates} in ${m.evidence.runId}`;
      if (!verified.has(key)) verified.set(key, []);
      verified.get(key).push(m.id);
    }
    if (m.status !== 'passed') {
      const finding = m.finding !== goal.feedback && goalReportProse(m.finding);
      if (finding) lines.push(`  ${finding}`);
      for (const [agent, checks] of Object.entries(m.openChecks)) {
        for (const check of checks) lines.push(`  ${roleName(agent)} ${checkLine(check)}`);
      }
    }
    if (m.recovery?.worktree) lines.push(`  Retained checkout: ${m.recovery.worktree}`);
  }
  for (const [gates, ids] of verified) lines.push(`${ids.join(', ')} | Verified by ${gates}`);
  if (goal.lastProgress) lines.push(`Last progress: ${goal.lastProgress.at} | ${goal.lastProgress.reason}`);
  if (goal.finalQA) lines.push(finalReport(goal.finalQA));
  else if (goal.feedback && goal.feedback !== goal.pause?.reason) lines.push(goal.feedback);
  if (goal.pause) {
    if (!goal.finalQA?.text.startsWith(goal.pause.reason)) lines.push(`Paused: ${goal.pause.reason}`);
    lines.push(`Needed: ${goal.pause.needed}`);
  }
  if (goal.recoverCommand) lines.push(`Check ownership: ${goal.recoverCommand}`);
  if (goal.continueCommand) lines.push(`Continue: ${goal.continueCommand}`);
  stdout.write(safeTerminal(lines.join('\n')) + '\n');
}

function showPreview(preview, stdout, json) {
  if (json) { stdout.write(JSON.stringify(preview, null, 2) + '\n'); return; }
  const lines = ['Preview only. No files changed. Undo works one run at a time, newest first.'];
  if (preview.historyMissing) lines.push(`Earlier attempts without a recorded run ID: ${preview.historyMissing}`);
  if (!preview.attempts.length) lines.push('No attempts yet.');
  for (const row of preview.attempts) {
    lines.push(`Attempt ${row.number} | ${row.runId} [${row.status}]`);
    if (row.reason) lines.push('  ' + row.reason);
    if (row.blockedBy.length) lines.push('  Resolve newer runs first: ' + row.blockedBy.join(', '));
    if (row.outsideWrites) lines.push(`  Outside writes beyond undo: ${row.outsideWrites}`);
    for (const file of row.files) lines.push(`  [${file.action}] ${file.path}${file.reason ? ' - ' + file.reason : ''}`);
  }
  stdout.write(safeTerminal(lines.join('\n')) + '\n');
}

export async function cmdGoal(args, values, io, runAttempt) {
  const { stdout, stderr, cwd, env } = io;
  const [first, ...rest] = args;
  const action = ['status', 'resume', 'abandon', 'start', 'undo-preview'].includes(first) ? first : args.length ? 'start' : 'status';
  const objective = (first === 'start' ? rest : args).join(' ').trim();
  const running = action === 'start' || action === 'resume';
  if (running && env.SCRANTON_PARENT_GUARD === '1') throw fail('A goal needs to acquire a separate run lease for each attempt');
  const controls = action === 'start' ? ['goal-tokens', 'expect-test'] : action === 'resume' ? ['extend-tokens', 'feedback', 'acknowledge-uncertain'] : [];
  const allowed = [...scopeFlags, ...(running ? runFlags : ['json']), ...controls];
  for (const key of Object.keys(values)) if (!allowed.includes(key)) throw fail(`--${key} is not valid for goal ${action}`);
  if (action !== 'start' && rest.length) throw fail(`goal ${action} takes no objective`);
  if (action === 'start' && (!objective || objective.length > 32768)) throw fail('A goal needs an objective of 1 to 32768 characters');
  if (values.project && values.workspace) throw fail('Choose --workspace or --project');
  const limit = Number(values.attempts ?? 3);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw fail('--attempts must be an integer from 1 to 10');
  const tokenLimit = tokenCount(values['goal-tokens'], 'goal-tokens');
  const required = expectedTests(values['expect-test']);
  const extendBy = tokenCount(values['extend-tokens'], 'extend-tokens');
  const feedback = values.feedback?.trim();
  if (values.feedback !== undefined && (!feedback || feedback.length > 4000)) throw fail('--feedback needs 1 to 4000 characters');
  const options = Object.fromEntries(savedFlags.filter(key => values[key] !== undefined).map(key => [key, values[key]]));

  const data = path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env));
  if (action === 'undo-preview' && !fs.existsSync(data)) { show(null, stdout, values.json); return 0; }
  const dir = path.resolve(cwd, values.workspace ?? '.');
  const team = { data, 'no-conversation': true, 'no-lead': true };
  if (action === 'start') io.validateGoalStart({ ...values, ...team, workspace: dir });
  const registry = createProjectRegistry({ dataDir: data });
  const project = values.project ? registry.getProject(values.project, { requireWorkspace: action === 'start' })
    : action === 'start' ? workspaceProject(registry, dir, stderr) : findWorkspaceProject(registry, dir).project;
  const created = action === 'start' && registry.createChat(project.id, { title: derivedChatTitle(objective), goalOptions: { tokenLimit, options, expectedTests: required } }, objective);
  let goal = project && registry.projectGoal(project.id);
  if (created && goal?.chatId !== created.id) throw fail('Goal changed before starting');
  if (action === 'abandon' && goal) goal = registry.abandonGoal(project.id, goal.chatId);
  if (!goal) {
    if (running) throw fail('No goal to resume in this project');
    show(null, stdout, values.json);
    return 0;
  }
  const chat = registry.getChat(project.id, goal.chatId);
  const { hiveDir } = chat;
  if (action === 'undo-preview') {
    showPreview(await goalUndoPreview(registry, project, goal, hiveDir), stdout, values.json);
    return 0;
  }
  const inspect = (goal) => goalStatus(goal, hiveDir, data, env.SCRANTON_SESSION === '1' && !values.json);
  if (!running || goal.status === 'complete') { show(inspect(goal), stdout, values.json); return 0; }
  if (!['ready', 'paused'].includes(goal.status) && !(goal.status === 'owned' && cliRecoveryStatus(hiveDir).automatic)) {
    show(inspect(goal), stderr);
    throw fail(`Cannot run a goal that is ${goal.status}`);
  }
  if (extendBy !== null && goal.tokenLimit === null) throw fail('This goal has no token limit to extend');
  const newLimit = extendBy === null ? goal.tokenLimit : goal.tokenLimit + extendBy;
  if (newLimit !== null && !Number.isSafeInteger(newLimit)) throw fail('The extended token limit is too large');
  const before = inspect(goal);
  if (extendBy === null && newLimit !== null && newLimit <= before.budget.used) { show(before, stderr); return 1; }
  io.onGoalChat?.(chat);

  goal = { ...goal, options: mergeOptions(goal.options, options), tokenLimit: newLimit,
    humanFeedback: feedback, acknowledgeUncertain: values['acknowledge-uncertain'] === true };
  const flags = { ...goal.options, ...values, ...team, workspace: undefined, project: project.id, chat: goal.chatId };
  for (let attempt = 1; attempt <= limit; attempt++) {
    stderr.write(`Goal attempt ${goal.attempts + 1}: ${safeTerminal(goal.objective)}\n`);
    const outcome = await runAttempt({ ...goal, canAutoRetry: attempt < limit }, flags);
    const latest = registry.projectGoal(project.id);
    if (latest?.chatId !== goal.chatId) throw fail('Goal changed before inspection');
    const status = inspect(latest);
    if (outcome.code === 0) {
      stdout.write(safeTerminal(['Goal complete.', ...totals(status)].join('\n')) + '\n');
      if (status.finalQA) stdout.write(safeTerminal(finalReport(status.finalQA)) + '\n');
      else if (outcome.verification) stdout.write(safeTerminal(outcome.verification) + '\n');
      return 0;
    }
    const retry = outcome.retry && status.pause?.kind === 'qa_retry' && status.budget.remaining !== 0;
    if (retry && attempt < limit && latest.runId === outcome.runId && latest.status === 'paused') {
      goal = latest;
      continue;
    }
    show(status, stderr);
    return outcome.code;
  }
}
