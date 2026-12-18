// Interpret the verifier's evidence without reading the workspace or writing progress.
import { excerpt } from './util.js';
import { testKey } from './agent/suite-results.js';

// The journal already holds command text. Keep only the event number and observed outcome here.
export function goalShellTrace(scripted, runId) {
  const data = { scripted, ok: 0, error: 0, unknown: 0, recent: [] };
  // The verifier can cite an early command after running many more. Persist only
  // the cited results and the last ten requests.
  const requests = [], titles = new Map(), failures = new Map();
  let pending;
  return {
    data,
    request: number => ({ runId, ...(requests[number - 1] ?? { status: 'missing' }) }),
    passed(number, name) {
      const key = testKey(name);
      return Boolean(titles.get(number)?.includes(key)) && (failures.get(key) ?? 0) < number;
    },
    lastFailure: name => failures.get(testKey(name)),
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
      if (!result.uncertain && !result.staleAfter) {
        data.unknown--;
        pending.status = result.isError ? 'error' : 'ok';
        pending.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
        if (result.truncated) pending.truncated = true;
        if (result.tests) pending.tests = result.tests;
        if (result.testReport) pending.testReport = result.testReport;
        if (!result.truncated && result.testHashes) titles.set(requests.length, result.testHashes);
        data[pending.status]++;
      }
      for (const key of result.failedTestHashes ?? []) failures.set(key, requests.length);
      pending = null;
    }
  };
}

export const validCheckId = id => typeof id === 'string' && /^[\w.:-]{1,120}$/.test(id);
export const validTestName = name => typeof name === 'string' && name.trim().length > 0 && name.length <= 240 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name);
export const goalChecksInstruction = `Include a fenced json block with {"checks":[{"id":"stable-check-id","status":"passed","evidence":"test name, result, or missing evidence"}]}. Report 1 to 30 unique checks. Use 1 to 120 letters (A-Z, a-z), digits, underscores, dots, colons or hyphens per ID. Each status must be passed, failed, or blocked. Recheck all earlier unresolved findings under the same IDs and include any new findings. Give specific evidence for each check. Put the verdict keyword alone on the last line.`;

const fences = /```([^\r\n]*)\r?\n([\s\S]*?)(```|$)/g;
const checklistLanguage = language => /^(json)?$/i.test(language.trim());

// An unfenced checklist can sit between paragraphs. Strings can contain
// brackets, escaped quotes and JSON fragments copied from test output.
function endOfObject(source, start) {
  let quoted = false, depth = 1;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '{') depth++;
    else if (!quoted && ch === '}' && --depth === 0) return i + 1;
  }
  return source.length; // JSON.parse will reject the unfinished block.
}

function reportParts(text) {
  const content = String(text ?? '').trim().replace(/(^|\n)[ \t]*\[[A-Z][A-Z0-9_]*\]$/, '$1');
  const blocks = [], prose = [];
  let closed = true, after = 0;
  function plain(source) {
    const raw = /^[ \t]*\{\s*"checks"\s*:/gm;
    let offset = 0, match;
    while ((match = raw.exec(source))) {
      const end = endOfObject(source, raw.lastIndex);
      prose.push(source.slice(offset, match.index));
      blocks.push(source.slice(match.index, end));
      offset = raw.lastIndex = end;
    }
    prose.push(source.slice(offset));
  }
  for (const match of content.matchAll(fences)) {
    const [block, language, body, end] = match;
    plain(content.slice(after, match.index));
    after = match.index + block.length;
    if (!end) closed = false;
    if (checklistLanguage(language)) blocks.push(body);
    if (!checklistLanguage(language) || !/"checks"\s*:/.test(body)) prose.push(block);
  }
  plain(content.slice(after));
  return { blocks, closed, prose: prose.join('').trim() };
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

export const outstanding = checks => checks.filter(c => c.status !== 'passed');

function testIssue({ status, exitCode, tests, testReport }) {
  if (status === 'missing') return 'is missing';
  if (status === 'unknown') return 'has an unknown outcome';
  if (status !== 'ok' || exitCode !== 0) return exitCode == null ? 'did not complete successfully' : `failed with exit code ${exitCode}`;
  if (testReport === 'failed' || tests?.failed || tests?.cancelled) return 'reported failed or cancelled tests';
  if (testReport === 'empty' || tests?.passed === 0) return 'reported no passing tests';
}

export function reviewGoalChecks(result, role, previous = [], trace, expectedTests = []) {
  const prior = outstanding(previous);
  if (!result.ok) return { ...result, checks: prior };
  const reported = parseChecks(result.text, trace);
  const required = new Map(expectedTests.map(({ id, name }) => [id, name]));
  const conflicts = [];
  const previousTests = new Map(prior.filter(c => c.testName).map(c => [c.id, c.testName]));
  for (const check of reported ?? []) {
    const expected = required.get(check.id);
    required.delete(check.id);
    const different = expected && check.testName && expected !== check.testName;
    // A named test cannot become inspection-only on the next attempt.
    // Unpinned tests can be renamed, provided the new title is cited.
    if (expected) check.testName = expected;
    else if (!check.testName && previousTests.has(check.id)) check.testName = previousTests.get(check.id);
    if (check.testName) check.testMatched = !different && Boolean(trace?.passed(check.testRun, check.testName));
    if (check.status !== 'passed') continue;
    const problem = check.testResult && testIssue(check.testResult);
    if (problem || check.testMatched === false) {
      check.status = 'blocked';
      if (problem) conflicts.push(`${check.id} cites shell #${check.testRun}, which ${problem}.`);
      else if (different) conflicts.push(`Check "${check.id}" names a different test. Cite "${check.testName}" with its passing shell request.`);
      else if (!check.testRun) conflicts.push(`Check "${check.id}" must cite a shell request for the test "${check.testName}".`);
      else if (trace?.lastFailure?.(check.testName) > check.testRun)
        conflicts.push(`Check "${check.id}" cites shell #${check.testRun}, but "${check.testName}" failed later in shell #${trace.lastFailure(check.testName)}. Rerun it and cite the passing result.`);
      else if (check.testResult?.truncated) conflicts.push(`Check "${check.id}" cites shell #${check.testRun}, whose output was truncated. Run a narrower selection that shows "${check.testName}" passing.`);
      else if (check.testResult?.testReport === 'multiple')
        conflicts.push(`Shell #${check.testRun} includes multiple reports. Run a single test command for "${check.testName}" and cite it.`);
      else if (check.testResult?.testReport === 'untyped')
        conflicts.push(`Shell #${check.testRun} cannot distinguish test titles from other output. Run node --test --test-reporter=tap with a narrow selection for "${check.testName}" and cite the result.`);
      else conflicts.push(`Check "${check.id}" cites shell #${check.testRun}, which did not report a passing test named "${check.testName}".`);
    }
  }
  const missing = prior.filter(old => !reported?.some(c => c.id === old.id));
  // Thirty is a per-report limit. Keep every unresolved ID. A large
  // backlog can be discharged across several reports, never by omission.
  const checks = [...missing, ...(reported ?? [])];
  const invalid = 'Invalid checklist. Close code fences and supply unique check IDs, valid statuses and nonempty evidence. Any testRun must be a positive integer.';
  if (result.keyword !== role.passKeyword) {
    const issue = reported ? conflicts.join(' ') : invalid;
    return { ...result, checks, incomplete: !reported || missing.length > 0,
      ...(issue && { issue, text: issue + '\n\n' + result.text }) };
  }
  const pending = outstanding(checks);
  const verdict = `[${role.passKeyword}]`;
  const text = String(result.text ?? '').trim();
  const body = text.endsWith(verdict) ? text.slice(0, -verdict.length).trimEnd() : text;
  const decisions = [verdict, `[${role.failKeyword}]`, '[BLOCKED]'];
  const earlierVerdict = body.replace(fences, '').split('\n').some(line => decisions.includes(line.trim()));
  let issue, keyword = 'BLOCKED';
  if (!reported) issue = invalid;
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
  const pending = outstanding(report.checks);
  const recent = [...pending, ...report.checks.filter(c => c.status === 'passed')].slice(0, 30);
  const checks = recent.map(check => `- ${check.id} [${check.status}]${check.testName ? ' test ' + JSON.stringify(check.testName) : ''} ${check.evidence.slice(0, 120)}`);
  if (pending.length > 30) checks.push(`Resolve this batch first. ${pending.length - 30} more unresolved checks follow.`);
  return [context, ...checks].filter(Boolean).join('\n');
}
