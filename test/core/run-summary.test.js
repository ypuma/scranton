import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCost, formatRunSummary, quotePathArgument, reportNotes } from '../../src/core/run-summary.js';

test('path argument quoting escapes control characters without changing ordinary paths', () => {
  for (const platform of ['win32', 'linux']) {
    const value = 'path\r\n\t\x00\x1b[2J\x7f\x9b\u2028\u202e';
    const quoted = quotePathArgument(value, platform);
    assert.doesNotMatch(quoted, /[\x00-\x1f\x7f-\x9f\u2028\u202e]/);
    assert.match(quoted, /path\\u000d\\u000a\\u0009\\u0000\\u001b/);
  }
  assert.equal(quotePathArgument('C:\\project folder\\hive', 'win32'), '"C:\\project folder\\hive"');
  assert.equal(quotePathArgument("project's hive", 'linux'), "'project'\\''s hive'");
});

test('recorded cost is rounded to readable dollars', () => {
  assert.equal(formatCost(0.019200000000000002), '$0.0192');
  assert.equal(formatCost(0), '$0.00');
  assert.equal(formatCost(12.3456), '$12.35');
  assert.equal(formatCost(undefined), 'unknown');
});

test('gate Notes reach the run summary; other reports and note-less gates do not', () => {
  assert.equal(reportNotes('PASS x\n\n**Notes:** Shortage prints a\x1b[2J stack trace.\n\n[TEST_PASSED]'), 'Shortage prints a [2J stack trace.');
  assert.equal(reportNotes('PASS\n## Notes\n- one\n- two\n[TEST_PASSED]'), '- one - two');
  assert.equal(reportNotes('PASS, see notes.txt\n[TEST_PASSED]'), null);
  const reports = new Map([['angela-m1', 'PASS\n**Notes:** Stack trace on shortage.\n[TEST_PASSED]'], ['angela-m2', 'PASS\n[TEST_PASSED]'], ['dwight-m1', 'Done.\n**Notes:** developer aside\n[TASK_COMPLETE]']]);
  const run = { rec: { state: { milestones: [] } }, reports, gates: ['angela'], config: { hiveDir: 'hive' } };
  const text = formatRunSummary(run, { status: 'success' }, 0);
  assert.match(text, /Notes from the gates \(did not fail a milestone\):\n  angela-m1: Stack trace on shortage\.\n/);
  assert.doesNotMatch(text, /angela-m2|developer aside/);
  assert.doesNotMatch(formatRunSummary({ ...run, reports: new Map() }, { status: 'success' }, 0), /Notes from/);
});
