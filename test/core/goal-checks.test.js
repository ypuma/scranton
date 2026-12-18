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

test('a spec heading and an empty suite can have identical output to a parent test and its child', () => {
  const body = [
    '▶ export', '  \x1b[32m✔ export headers (3.2ms)\x1b[0m', '  ✔ export rows (0.18ms) # TODO',
    '  ﹣ export field (0.01ms) # SKIP', '✔ export (4ms)',
    'ℹ tests 3', 'ℹ suites 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 1'
  ].join('\r\n');
  const observed = nodeTestResults(body, true);
  assert.equal(observed.testHashes, undefined);
  assert.equal(observed.testReport, 'untyped');
  assert.equal(observed.tests.passed, 1);
  assert.equal(nodeTestResults(body).testHashes, undefined);
  assert.equal(nodeTestResults(body + '\n' + body), undefined);
  assert.deepEqual(nodeTestResults(body + '\n' + body, true), { testReport: 'multiple' });
});

test('test names exclude suite headings, pending tests, partial names and uncited commands', t => {
  const section = (name, type) => ['ok 1 - ' + name, '  ---', '  duration_ms: 0.1', "  type: '" + type + "'", '  ...'];
  const body = [
    ...section('export headers', 'test'), ...section('export rows # TODO', 'test'), ...section('export field # SKIP', 'test'),
    ...section('export', 'suite'), '# tests 3', '# suites 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 1', '# todo 1',
  ].join('\r\n');
  const observed = nodeTestResults(body, true);
  assert.deepEqual(observed.testHashes, [testKey('export headers')]);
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

function testVerdict(trace, { ok, title, tap = false }) {
  const num = trace.data.ok + trace.data.error + trace.data.unknown + 1;
  trace.start({ seq: num, tool: 'bash' });
  if (!title) return trace.finish({ tool: 'bash', isError: true, exitCode: 1 });
  const result = tap
    ? [(ok ? '' : 'not ') + 'ok 1 - ' + title, '  ---', '  duration_ms: 0.1', "  type: 'test'", '  ...',
      '# tests 1', '# suites 0', '# pass ' + Number(ok), '# fail ' + Number(!ok)]
    : [(ok ? '✔ ' : '✖ ') + title + ' (1.2ms)', 'ℹ tests 1', 'ℹ suites 0', 'ℹ pass ' + Number(ok), 'ℹ fail ' + Number(!ok)];
  trace.finish({ tool: 'bash', isError: !ok, exitCode: Number(!ok), ...nodeTestResults(result.join('\n'), true) });
}

for (const tap of [false, true]) test('a later failure invalidates only its matching title in ' + (tap ? 'TAP' : 'spec'), () => {
  const trace = goalShellTrace(false, 'verification');
  const required = [{ id: 'quotes', name: 'round trip' }];
  const verify = testRun => reviewGoalChecks(report(block({ ...check('quotes', 'passed'), testRun })), qa, [], trace, required);
  testVerdict(trace, { tap, ok: true, title: 'round trip' });
  testVerdict(trace, { tap, ok: false, title: 'other' });
  testVerdict(trace, { tap, ok: false });
  assert.equal(verify(1).keyword, 'TEST_PASSED');
  testVerdict(trace, { tap, ok: false, title: 'round trip' });
  const stale = verify(1);
  assert.equal(stale.keyword, 'BLOCKED');
  assert.equal(stale.checks[0].testMatched, false);
  assert.match(stale.issue, /shell #4/);
  testVerdict(trace, { tap, ok: true, title: 'round trip' });
  assert.equal(verify(1).keyword, 'BLOCKED');
  assert.equal(verify(5).keyword, 'TEST_PASSED');
  assert.doesNotMatch(JSON.stringify(trace.data), /round trip|other|Hashes/);
});

test('a later failed suite heading does not invalidate a passing test by that name', () => {
  const trace = goalShellTrace(false, 'verification');
  testVerdict(trace, { ok: true, title: 'round trip' });
  const result = nodeTestResults(['▶ round trip', '  ✖ other (1ms)', '✖ round trip (2ms)',
    'ℹ tests 1', 'ℹ suites 1', 'ℹ pass 0', 'ℹ fail 1'].join('\n'), true);
  assert.deepEqual(result.failedTestHashes, [testKey('other')]);
  trace.start({ seq: 2, tool: 'bash' });
  trace.finish({ ...result, tool: 'bash', isError: true, exitCode: 1 });
  assert.equal(trace.passed(1, 'round trip'), true);
});

test('a failed named test survives a blocked response and requires a new passing test', () => {
  const prior = [{ ...check('quotes', 'failed'), testName: 'round trip', testRun: 1, testMatched: false }];
  const trace = goalShellTrace(false, 'verification');
  const inspection = report(block({ ...check('quotes', 'passed'), inspection: true }));
  const pending = reviewGoalChecks(inspection, qa, prior, trace);
  assert.equal(pending.keyword, 'BLOCKED');
  assert.equal(reviewGoalChecks(inspection, qa, pending.checks, trace).keyword, 'BLOCKED');
  const skipped = reviewGoalChecks(report(block(check('quotes', 'blocked')), 'BLOCKED'), qa, prior, trace);
  assert.equal(reviewGoalChecks(inspection, qa, skipped.checks, trace).keyword, 'BLOCKED');
  testVerdict(trace, { ok: true, title: 'new title' });
  const proof = report(block({ ...check('quotes', 'passed'), testName: 'new title', testRun: 1 }));
  assert.equal(reviewGoalChecks(proof, qa, pending.checks, trace).keyword, 'TEST_PASSED');
  assert.equal(reviewGoalChecks(inspection, qa, [check('quotes', 'failed')], trace).keyword, 'TEST_PASSED');
});

test('new findings survive a full checklist with a missing previous finding', () => {
  const prior = [check('existing', 'failed')];
  const findings = Array.from({ length: 30 }, (_, i) => check('check-' + i, i < 2 ? 'failed' : 'passed'));
  const r = reviewGoalChecks(report(block(...findings)), qa, prior);
  assert.equal(r.keyword, 'BLOCKED');
  assert.deepEqual(r.checks.filter(c => c.status !== 'passed').map(c => c.id), ['existing', 'check-0', 'check-1']);
  assert.equal(reviewGoalChecks(report(block(check('existing', 'passed'))), qa, r.checks).keyword, 'BLOCKED');
});

test('a backlog larger than a single report is cleared in stages', () => {
  const prior = [check('existing', 'failed')];
  const names = Array.from({ length: 30 }, (_, i) => 'check-' + i);
  const review = (checks, previous) => reviewGoalChecks(report(block(...checks)), qa, previous);
  const more = review(names.map(id => check(id, 'failed')), prior);
  assert.equal(more.checks.length, 31);
  const partial = review(names.map(id => check(id, 'passed')), more.checks);
  assert.equal(partial.keyword, 'BLOCKED');
  assert.deepEqual(partial.checks.filter(c => c.status === 'passed').map(c => c.id), names);
  assert.equal(review([check('existing', 'passed')], partial.checks).keyword, 'TEST_PASSED');
});

for (const interruption of ['blocked', 'provider']) test('QA repair baseline survives ' + interruption + ' and reload', t => {
  const dir = tempDir(t, 'baseline-', '.scratch/goal-mode');
  const opts = { canAutoRetry: true };
  const initial = new GoalProgress(dir, opts);
  initial.begin('start');
  initial.setPlan({ milestones: [{ id: 'csv' }] });
  const qaResult = (goal, fingerprint, ...checks) => {
    const raw = checks.length ? report(block(...checks), 'TEST_FAILED')
      : interruption === 'blocked' ? report('Waiting', 'BLOCKED') : { ok: false, failure: { message: 'Unavailable' } };
    return goal.finishQA(goal.reviewGate(null, qa, { ...raw, shellTrace: goalShellTrace(false, 'r') }), fingerprint).kind;
  };
  assert.equal(qaResult(initial, 'f1'), 'qa_blocked');
  const resumed = new GoalProgress(dir, opts);
  assert.equal(qaResult(resumed, 'f1', check('a', 'failed'), check('b', 'failed')), 'qa_retry');
  assert.equal(qaResult(resumed, 'f2'), 'qa_blocked');
  const rechecked = new GoalProgress(dir, opts);
  assert.equal(qaResult(rechecked, 'f2', check('a', 'passed'), check('b', 'failed')), 'qa_retry');
  assert.equal(qaResult(rechecked, 'f3'), 'qa_blocked');
  const stalled = new GoalProgress(dir, opts);
  assert.equal(qaResult(stalled, 'f3', check('b', 'failed')), 'stalled');
});

test('a genuine parent test and its subtests count when Node reports zero suites', () => {
  const result = nodeTestResults(['▶ parent', '  ✔ nested (0.1ms)', '✔ parent (0.2ms)', 'ℹ tests 2', 'ℹ suites 0', 'ℹ pass 2', 'ℹ fail 0'].join('\n'), true);
  assert.deepEqual(result.testHashes, ['nested', 'parent'].map(testKey));
});

test('a piped failure, a clipped replay and chained reports supersede only the tests observed failing', () => {
  const tail = '✖ failing tests:\n\ntest at test.mjs:5:3\n✖ round trip (0.1ms)\n  Error: mismatch';
  const good = '✔ round trip (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\n';
  const bad = 'ℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\n\n' + tail;
  for (const [text, clipped] of [[tail, false], [bad, true], [bad + '\n' + good, false]]) {
    const trace = goalShellTrace(false, 'r');
    testVerdict(trace, { ok: true, title: 'round trip' });
    testVerdict(trace, { ok: true, title: 'elsewhere' });
    trace.start({ seq: 3, tool: 'bash' });
    const details = nodeTestResults(text, true, clipped);
    trace.finish({ ...details, truncated: clipped, tool: 'bash', exitCode: 0 });
    assert.equal(trace.passed(1, 'round trip'), false);
    assert.equal(trace.passed(2, 'elsewhere'), true);
    assert.equal(trace.passed(3, 'round trip'), false);
    const claim = report(block({ ...check('csv', 'passed'), testRun: 3 }));
    assert.equal(reviewGoalChecks(claim, qa, [], trace).keyword, 'BLOCKED');
    assert.doesNotMatch(JSON.stringify(trace.data), /round trip|Error|mismatch|Hashes/);
  }
  assert.equal(nodeTestResults(good + '\n✖ failing tests:\n\ntest at file.mjs:1:1\n⚠ pending (0.1ms) # TODO', true).testReport, undefined);
});

test('mixed spec output explains how to rerun a named test, with no restriction on inspection', () => {
  const trace = goalShellTrace(false, 'r');
  trace.start({ seq: 7, tool: 'bash' });
  const result = nodeTestResults('▶ export\n  ✔ row (1ms)\n✔ export (3ms)\nℹ tests 1\nℹ suites 1\nℹ pass 1\nℹ fail 0', true);
  trace.finish({ ...result, tool: 'bash', exitCode: 0 });
  const claim = report(block({ ...check('row', 'passed'), testRun: 1 }));
  const proof = reviewGoalChecks(claim, qa, [], trace, [{ id: 'row', name: 'row' }]);
  assert.equal(proof.keyword, 'BLOCKED');
  assert.match(proof.issue, /--test-reporter=tap/);
  assert.equal(reviewGoalChecks(claim, qa, [], trace).keyword, 'TEST_PASSED');
});

test('bare checklists stay in order around examples, closing braces in quotes and trailing prose', () => {
  const raw = JSON.stringify({ checks: [check('export', 'failed', 'cannot parse "}" or { and \\')] });
  const result = reviewGoalChecks(report(['Plan', raw, 'More detail', block(check('view', 'passed')), 'After'].join('\n')), qa);
  assert.equal(result.keyword, 'TEST_FAILED');
  assert.deepEqual(result.checks.map(c => c.id), ['export', 'view']);
  const tail = reviewGoalChecks(report(['Before', raw, 'After'].join('\n')), qa);
  assert.equal(tail.keyword, 'TEST_FAILED');
  assert.match(goalReportExcerpt(tail), /Before[\s\S]*After/);
  assert.doesNotMatch(goalReportExcerpt(tail), /"checks"/);
  assert.equal(reviewGoalChecks(report(raw + '\n' + raw), qa).keyword, 'BLOCKED');
  assert.equal(reviewGoalChecks(report(raw.slice(0, -1) + '\n' + block(check('view', 'passed'))), qa).keyword, 'BLOCKED');
});

test('a malformed failure is still a failure with a reason and the earlier unresolved checks', () => {
  const invalid = report('Broken selection.\n{"checks": [],}', 'TEST_FAILED');
  const prior = [check('prior', 'blocked')];
  const verdict = reviewGoalChecks(invalid, qa, prior);
  assert.equal(verdict.keyword, 'TEST_FAILED');
  assert.match(verdict.issue, /invalid checklist/i);
  assert.match(verdict.text, /Broken selection/);
  assert.deepEqual(verdict.checks, prior);
  assert.equal(verdict.incomplete, true);
  assert.equal(reviewGoalChecks(report('The app still crashes.', 'TEST_FAILED'), qa).issue, undefined);
});

test('a parent can fail alongside an unrelated suite and an interrupted request cannot establish a pass', () => {
  const trace = goalShellTrace(false, 'r');
  testVerdict(trace, { ok: true, title: 'export' });
  const result = nodeTestResults(['▶ export', '  ✖ quotes (1.2ms)', '✖ export (2ms)', '▶ other', '  ✔ rows (1ms)', '✔ other (2ms)',
    'ℹ tests 3', 'ℹ suites 1', 'ℹ pass 1', 'ℹ fail 2'].join('\n'), true);
  trace.start({ seq: 2, tool: 'bash' });
  trace.finish({ ...result, tool: 'bash', isError: true, uncertain: true });
  assert.equal(trace.passed(1, 'export'), false);
  assert.equal(trace.lastFailure('quotes'), 2);
  assert.equal(trace.passed(2, 'rows'), false);
  assert.equal(trace.request(2).status, 'unknown');
});

test('a real failure still explains why a second claimed pass is blocked', () => {
  const trace = goalShellTrace(false, 'r');
  trace.start({ seq: 10, tool: 'bash' });
  trace.finish({ tool: 'bash', exitCode: 0, testReport: 'untyped' });
  const result = reviewGoalChecks(report(block(check('qa', 'failed'), { ...check('csv', 'passed'), testRun: 1, testName: 'row' }),
    'TEST_FAILED'), qa, [], trace);
  assert.equal(result.keyword, 'TEST_FAILED');
  assert.match(result.issue, /--test-reporter=tap/);
  assert.match(goalReportExcerpt(result), /--test-reporter=tap/);
  assert.deepEqual(result.checks.map(c => c.status), ['failed', 'blocked']);
});
