import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

// Keep arbitrary test titles out of callbacks, status and the goal checkpoint.
export const testKey = name => createHash('sha256').update(name).digest('hex');

function summary(match) {
  const [total, suites, passed, failed, cancelled, skipped, todo] = match.slice(2).map(n => Number(n ?? 0));
  if (!Number.isSafeInteger(total) || total !== passed + failed + cancelled + skipped + todo) return;
  return { tap: match[1] === '#', suites, tests: { total, passed, failed, cancelled, skipped, todo } };
}

function titles(text, report) {
  const ok = [], failed = new Set(), headings = new Set(), failedParents = [];
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (!report || report.tap) {
      const row = /^\s*(not )?ok \d+ - (.+)$/.exec(line);
      if (row && !/ # (SKIP|TODO)\b/i.test(row[2]) && lines[i + 1]?.trim() === '---'
          && /^\s*type: ['"]test['"]$/.test(lines[i + 3] ?? '')) {
        const name = row[2].replace(/\\([\\#])/g, '$1');
        if (row[1]) failed.add(name);
        else ok.push(name);
      }
    }
    if (report?.tap) continue;
    // The failure appendix can be all that survives a pipe or a clipped tail.
    // Its header alone also appears for a failing TODO and is not a verdict.
    const replay = line.startsWith('✖ ') && /^test at .+:\d+:\d+$/.test(lines[i - 1] ?? '');
    if (replay) {
      failed.add(line.slice(2).replace(/ \([\d.]+ms\)$/, ''));
      continue;
    }
    const parent = /^(\s*)▶ (.+)$/.exec(line);
    if (parent) headings.add(parent[1] + parent[2]);
    const row = /^(\s*)(✔|✖|﹣|⚠) (.+?) \([\d.]+ms\)( # .*)?$/.exec(line);
    if (!row) continue;
    const heading = headings.delete(row[1] + row[3]);
    if (row[4]) continue;
    if (row[2] === '✔') ok.push(row[3]);
    if (row[2] === '✖') {
      if (heading) failedParents.push(row[3]);
      else failed.add(row[3]);
    }
  }
  // Spec omits a parent from the failure appendix if only its children
  // failed. Unaccounted failures may therefore belong to that parent.
  if (!report || report.suites === 0 || failed.size < report.tests.failed + report.tests.cancelled) {
    for (const name of failedParents) failed.add(name);
  }
  return { ok, failed };
}

// Ordinary tool callbacks only receive a single consistent summary. For final
// QA, distinguish a missing name from a report that cannot establish identity.
export function nodeTestResults(content, identify = false, clipped = false) {
  if (typeof content !== 'string' || (!content.includes('tests ') && !(identify && /✖ |not ok /.test(content)))) return;
  const text = stripVTControlCharacters(content).replaceAll('\r\n', '\n');
  const reports = [...text.matchAll(/^(#|ℹ) tests (\d+)\n(?:\1 suites (\d+)\n)?\1 pass (\d+)\n\1 fail (\d+)(?:\n\1 cancelled (\d+)\n\1 skipped (\d+)\n\1 todo (\d+))?$/gm)].map(summary);
  const report = reports.length === 1 ? reports[0] : null;
  if (!identify) return report ? { tests: report.tests } : undefined;
  const { ok, failed } = titles(text, report);
  const result = {};
  if (failed.size) result.failedTestHashes = [...failed].map(testKey);
  if (!report) {
    if (failed.size || reports.some(r => r?.tests.failed || r?.tests.cancelled)) result.testReport = 'failed';
    else if (reports.length && reports.every(r => r?.tests.passed === 0)) result.testReport = 'empty';
    else if (reports.length > 1) result.testReport = 'multiple';
    else return;
  } else {
    result.tests = report.tests;
    // A passing empty suite and a test with subtests print the exact same
    // spec rows as a passing test and an enclosing suite. TAP has type fields.
    if (!clipped && report.tests.passed) {
      if ((report.tap || report.suites === 0) && ok.length === report.tests.passed) result.testHashes = ok.map(testKey);
      else result.testReport = 'untyped';
    }
  }
  return result;
}

export function qaTestResults(content, clipped, interrupted = false) {
  const result = nodeTestResults(content, true, clipped || interrupted);
  if (!interrupted) return result;
  // A killed process may have printed a regression before it stopped.
  if (result?.failedTestHashes) return { failedTestHashes: result.failedTestHashes };
}

// Give final QA a chance to obtain better evidence before writing its verdict.
// Advice never starts a command or changes the result of the shell request.
export function qaAdvice(result, clipped) {
  const hint = {
    untyped: 'This report cannot identify individual tests. To cite a test name, use a focused run with --test-reporter=tap.',
    multiple: 'Multiple reports cannot verify a named test. Use one test command per request.',
    empty: 'These reports show no passing tests. This request cannot verify a pass.',
    failed: 'The output shows test failures. This request cannot verify a pass.',
  }[result?.testReport];
  if (hint) return '[' + hint + ']\n';
  if (result?.tests?.passed === 0 && !result.tests.failed && !result.tests.cancelled)
    return '[No passing tests. Check the selection and skips before citing this request.]\n';
  if (clipped && result?.tests) return '[Truncated output cannot verify a test name. Use a narrower selection.]\n';
  return '';
}
