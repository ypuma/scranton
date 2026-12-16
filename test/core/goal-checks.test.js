import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './helpers.js';
import { GoalProgress, goalReportExcerpt, goalShellTrace, reviewGoalChecks } from '../../src/core/goal-progress.js';
import { nodeTestResults, testKey } from '../../src/core/agent/suite-results.js';

const qa = { id: 'angela', passKeyword: 'TEST_PASSED', failKeyword: 'TEST_FAILED' };
const review = { id: 'oscar', passKeyword: 'REVIEW_APPROVED', failKeyword: 'CHANGES_REQUESTED' };
const check = (id, status, evidence = 'node --test export.test.js') => ({ id, status, evidence });
const block = (...checks) => '```json\n' + JSON.stringify({ checks }) + '\n```';
const report = (body, keyword = qa.passKeyword) => ({ ok: true, keyword, text: `${body}\n[${keyword}]` });

test('test names exclude suite headings, pending tests, partial names and uncited commands', t => {
  const body = [
    '▶ export', '  \x1b[32m✔ export headers (3.2ms)\x1b[0m', '  ✔ export rows (0.18ms) # TODO',
    '  ﹣ export field (0.01ms) # SKIP', '✔ export (4ms)',
    'ℹ tests 3', 'ℹ suites 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 1'
  ].join('\r\n');
  const observed = nodeTestResults(body, true);
  assert.deepEqual(observed.testHashes, [testKey('export headers')]);
  assert.equal(nodeTestResults(body).testHashes, undefined);
  assert.equal(nodeTestResults(body + '\n' + body, true), undefined);
  const trace = goalShellTrace(false, 'r');
  for (const [seq, result] of [[5, observed], [6, {}]]) {
    trace.start({ seq, tool: 'bash' });
    trace.finish({ ...result, tool: 'bash', exitCode: 0 });
  }
  const goal = new GoalProgress(tempDir(t, 'named-', '.scratch/goal-mode'), {});
  const verify = (testRun, testName) => goal.reviewGate(null, qa, {
    ...report(block({ ...check('csv', 'passed'), testRun, testName })), shellTrace: trace
  });
  assert.equal(verify(1, 'export headers').keyword, 'TEST_PASSED');
  assert.equal(verify(2, 'export headers').keyword, 'BLOCKED');
  for (const name of ['headers', 'Export headers', 'export', 'export rows', 'export field'])
    assert.equal(verify(1, name).keyword, 'BLOCKED');
  goal.goal.expectedTests = [{ id: 'csv', name: 'export headers' }];
  const conflict = verify(1, 'another title');
  assert.equal(conflict.keyword, 'BLOCKED');
  assert.equal(conflict.checks[0].testMatched, false);
  assert.match(conflict.issue, /different test/i);
});

test('goal pass requires a report and a closing verdict outside its evidence', () => {
  for (const role of [qa, review]) {
    const pass = role.passKeyword;
    const bare = reviewGoalChecks(report('', pass), role);
    assert.equal(bare.keyword, 'BLOCKED');
    assert.match(bare.issue, /evidence/i);
    const quoted = report('The expected response would be', pass);
    quoted.text += '\nI could not run the suite.';
    assert.equal(reviewGoalChecks(quoted, role).keyword, 'BLOCKED');
    for (const text of [`Expected [${pass}]`, `[${pass}]\n[${pass}]`, 'No evidence yet\n```text\n[' + pass + ']']) {
      assert.equal(reviewGoalChecks({ ...quoted, text }, role).keyword, 'BLOCKED', text);
    }
    assert.equal(reviewGoalChecks(report('node --test passed all 15 tests.', pass), role).keyword, pass);
  }
});

test('goal review considers every checklist, including a blocker after a passing block', () => {
  const first = block(check('a', 'passed'));
  const failed = block(check('b', 'failed'));
  const blocked = block(check('c', 'blocked'));
  const prefix = '```sh\nnode --test\n```\n' + first + '\n';
  assert.equal(reviewGoalChecks(report(prefix + failed), qa).keyword, 'TEST_FAILED');
  const mixed = reviewGoalChecks(report(prefix + failed + '\n' + blocked), qa);
  assert.equal(mixed.keyword, 'BLOCKED');
  assert.deepEqual(mixed.checks.map(c => c.id), ['a', 'b', 'c']);
  assert.match(mixed.issue, /b, c/);
});

test('a trailing JSON checklist still counts when the model omits the fence', () => {
  const raw = JSON.stringify({ checks: [check('export', 'failed')] }, null, 2);
  const result = reviewGoalChecks(report('Summary\n' + block(check('list', 'passed')) + '\n' + raw), qa);
  assert.equal(result.keyword, 'TEST_FAILED');
  assert.deepEqual(result.checks.map(c => c.id), ['list', 'export']);
  assert.doesNotMatch(goalReportExcerpt(result), /"checks"/);
  assert.equal(reviewGoalChecks(report(raw.slice(0, -1)), qa).keyword, 'BLOCKED');
  const example = '```js\n' + raw + '\n```\nThe example above is a fixture. All tests passed.';
  assert.equal(reviewGoalChecks(report(example), qa).keyword, qa.passKeyword);
});

test('malformed structured evidence cannot become a pass or erase outstanding IDs', () => {
  const prior = [check('export', 'failed')];
  for (const text of [
    block(), block(check('export', 'passed', '   ')), block(check('export', 'ok')),
    block(check('export', 'passed'), check('export', 'failed')),
    block(check('export', 'passed')) + '\n' + block(check('export', 'passed')),
    '```json\n{"checks": [\n```', block(check('export', 'passed')).slice(0, -3),
    block(...Array.from({ length: 31 }, (_, i) => check('x' + i, 'passed'))),
  ]) {
    const invalid = reviewGoalChecks(report(text), qa, prior);
    assert.equal(invalid.keyword, 'BLOCKED', text);
    assert.match(invalid.issue, /invalid checklist/i);
    assert.deepEqual(invalid.checks, prior);
  }
});

test('each gate owns its unresolved IDs through checkpoint reloads', t => {
  const hive = tempDir(t, 'checks-', '.scratch/goal-mode');
  const open = new GoalProgress(hive, {});
  const failure = report(block(check('export', 'failed')), review.failKeyword);
  open.reviewGate('m1', review, failure);
  const resumed = new GoalProgress(hive, {});
  const prose = 'Review complete. All acceptance tests passed.';
  assert.equal(resumed.reviewGate('m1', qa, report(prose)).keyword, qa.passKeyword);
  assert.equal(resumed.reviewGate('m2', review, report(prose, review.passKeyword)).keyword, review.passKeyword);
  const omitted = resumed.reviewGate('m1', review, report(prose, review.passKeyword));
  assert.equal(omitted.keyword, 'BLOCKED');
  assert.match(omitted.issue, /export/);
  const verified = report(block(check('export', 'passed')), review.passKeyword);
  assert.equal(resumed.reviewGate('m1', review, verified).keyword, review.passKeyword);
  assert.deepEqual(new GoalProgress(hive, {}).milestone('m1').openChecks.oscar, []);
});

test('the next QA handoff includes both the current blocker and the previous check', () => {
  const result = reviewGoalChecks(report('Waiting for fixture.csv', 'BLOCKED'), qa, [check('export', 'failed')]);
  const summary = goalReportExcerpt(result);
  assert.match(summary, /Waiting for fixture.csv/);
  assert.match(summary, /export \[failed\]/);
  assert.doesNotMatch(summary, /\[BLOCKED\]|"checks"/);
});

test('final QA shell counts include all outcomes while only the last ten references are saved', () => {
  const trace = goalShellTrace(false);
  trace.start({ seq: 1, tool: 'read' });
  trace.finish({ tool: 'read', isError: false });
  for (let seq = 2; seq <= 12; seq++) {
    trace.start({ seq, tool: 'bash', command: 'private' });
    trace.finish({ tool: 'bash', isError: false, exitCode: 0 });
  }
  trace.start({ seq: 13, tool: 'bash' });
  trace.finish({ tool: 'bash', isError: true, exitCode: 7 });
  trace.start({ seq: 14, tool: 'powershell' });
  trace.finish({ tool: 'powershell', isError: true }); // denied before launch
  trace.start({ seq: 15, tool: 'bash' });
  trace.finish({ tool: 'bash', isError: true, uncertain: true });
  trace.start({ seq: 16, tool: 'powershell' });
  const { recent, ...totals } = trace.data;
  assert.deepEqual(totals, { scripted: false, ok: 11, error: 2, unknown: 2 });
  assert.equal(recent.length, 10);
  assert.deepEqual(recent[0], { seq: 7, tool: 'bash', status: 'ok', exitCode: 0 });
  assert.deepEqual(recent.slice(-4), [
    { seq: 13, tool: 'bash', status: 'error', exitCode: 7 },
    { seq: 14, tool: 'powershell', status: 'error', exitCode: null },
    { seq: 15, tool: 'bash', status: 'unknown', exitCode: null },
    { seq: 16, tool: 'powershell', status: 'unknown', exitCode: null }
  ]);
});

test('a passing final check cannot cite missing, failed, uncertain or empty test runs', t => {
  const goal = new GoalProgress(tempDir(t, 'citations-', '.scratch/goal-mode'), {});
  goal.begin('verification');
  const trace = goalShellTrace(false, 'verification');
  const tests = { total: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const [index, result] of [
    { isError: true, exitCode: 1 }, { uncertain: true }, { exitCode: 0, tests },
    { exitCode: 0, tests: { ...tests, total: 2, skipped: 2 } },
    { exitCode: 0, tests: { ...tests, total: 3, passed: 2, failed: 1 } },
    { isError: true }
  ].entries()) {
    trace.start({ seq: index + 10, tool: 'bash' });
    trace.finish({ tool: 'bash', ...result });
  }
  const verify = testRun => goal.reviewGate(null, qa, {
    ...report(block({ ...check('csv', 'passed'), testRun })), shellTrace: trace
  });
  for (const testRun of [1, 2, 3, 4, 5, 6, 7]) {
    const result = verify(testRun);
    assert.equal(result.keyword, 'BLOCKED', 'request ' + testRun);
    assert.equal(result.checks[0].status, 'blocked');
    assert.match(result.issue, /csv/);
    assert.match(result.issue, new RegExp('shell #' + testRun));
  }
  for (const invalid of [-1, 0, '1', 1.5, null]) assert.equal(verify(invalid).keyword, 'BLOCKED');
});

test('a report cannot invent a test name or pass a required test by inspection', t => {
  const goal = new GoalProgress(tempDir(t, 'named-', '.scratch/goal-mode'), { expectedTests: [{ id: 'csv', name: 'csv export' }] });
  const trace = goalShellTrace(false, 'r');
  trace.start({ seq: 10, tool: 'bash' });
  trace.finish({ tool: 'bash', exitCode: 0 });
  const verify = (...checks) => goal.reviewGate(null, qa, { ...report(block(...checks)), shellTrace: trace });
  const csv = check('csv', 'passed');
  for (const c of [check('math', 'passed'), csv, { ...csv, inspection: true }, { ...csv, testRun: 1, testMatched: true },
    { ...csv, testRun: 1, testName: 'math' }]) assert.equal(verify(c).keyword, 'BLOCKED');
  assert.equal(goal.reviewGate(null, qa, { ...report('All passed'), shellTrace: trace }).keyword, 'BLOCKED');
  const open = new GoalProgress(tempDir(t, 'open-', '.scratch/goal-mode'), {});
  const cited = report(block({ ...csv, testRun: 1, testName: 'csv export' }));
  assert.equal(open.reviewGate(null, qa, { ...cited, shellTrace: trace }).keyword, 'BLOCKED');
  assert.equal(verify({ ...csv, status: 'failed' }).keyword, 'TEST_FAILED');
});

test('a cited test run keeps its original journal identity even outside the last ten commands', t => {
  const hive = tempDir(t, 'citations-', '.scratch/goal-mode');
  const goal = new GoalProgress(hive, {});
  goal.begin('first');
  const trace = goalShellTrace(false, 'first');
  for (let seq = 11; seq <= 22; seq++) {
    trace.start({ seq, tool: 'powershell' });
    trace.finish({ tool: 'powershell', exitCode: seq === 11 ? 2 : 0, isError: seq === 11 });
  }
  const signed = (id, testRun) => ({ ...check(id, 'passed'), testRun });
  const first = goal.reviewGate(null, qa, {
    ...report(block(signed('csv', 1), signed('other', 2), check('docs', 'passed'))), shellTrace: trace
  });
  assert.equal(first.keyword, 'BLOCKED');
  assert.equal(first.shell.recent.length, 10);
  assert.equal(first.checks[1].status, 'passed');
  assert.equal(first.checks[1].testResult.seq, 12);
  assert.equal(first.checks[2].testResult, undefined);
  goal.finishQA(first, 'snapshot');
  const next = new GoalProgress(hive, {});
  next.begin('second');
  const later = goalShellTrace(false, 'second');
  later.start({ seq: 5, tool: 'bash' });
  later.finish({ tool: 'bash', exitCode: 0 });
  const skipped = next.reviewGate(null, qa, { ...report('All passed.'), shellTrace: later });
  assert.equal(skipped.keyword, 'BLOCKED');
  assert.equal(skipped.checks[0].testResult.runId, 'first');
  assert.equal(skipped.checks[0].testResult.seq, 11);
  const fixed = next.reviewGate(null, qa, { ...report(block(signed('csv', 1))), shellTrace: later });
  assert.equal(fixed.keyword, 'TEST_PASSED');
  assert.equal(fixed.checks[0].testResult.runId, 'second');
  assert.equal(fixed.checks[0].testResult.seq, 5);
});
