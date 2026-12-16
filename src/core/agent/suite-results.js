import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

// Keep arbitrary test titles out of callbacks, status and the goal checkpoint.
export const testKey = name => createHash('sha256').update(name).digest('hex');

function passingNames(body, tap) {
  const names = [], headings = new Set();
  const lines = body.split('\n');
  for (const [i, line] of lines.entries()) {
    if (tap) {
      const match = /^\s*ok \d+ - (.+)$/.exec(line);
      if (!match || / # (SKIP|TODO)\b/i.test(match[1])) continue;
      // Node labels a describe block "ok" too. Check the record's type.
      if (lines[i + 1]?.trim() !== '---' || !/^\s*type: ['"]test['"]$/.test(lines[i + 3] ?? '')) continue;
      names.push(match[1].replace(/\\([\\#])/g, '$1'));
    } else {
      const parent = /^(\s*)▶ (.+)$/.exec(line);
      if (parent) headings.add(parent[1] + parent[2]);
      const test = /^(\s*)✔ (.+) \([\d.]+ms\)$/.exec(line);
      if (test && !headings.delete(test[1] + test[2])) names.push(test[2]);
    }
  }
  return names;
}

// A single consistent Node spec or TAP summary supplies counts. Only final QA
// needs the identities, and ambiguous or truncated output cannot prove a name.
export function nodeTestResults(content, identify = false) {
  if (typeof content !== 'string' || !content.includes('tests ')) return;
  const text = stripVTControlCharacters(content).replaceAll('\r\n', '\n');
  const summaries = [...text.matchAll(/^(#|ℹ) tests (\d+)\n(?:\1 suites \d+\n)?\1 pass (\d+)\n\1 fail (\d+)(?:\n\1 cancelled (\d+)\n\1 skipped (\d+)\n\1 todo (\d+))?$/gm)];
  if (summaries.length !== 1) return;
  const [summary] = summaries;
  const [total, passed, failed, cancelled, skipped, todo] = summary.slice(2).map(n => Number(n ?? 0));
  if (!Number.isSafeInteger(total) || total !== passed + failed + cancelled + skipped + todo) return;
  const result = { tests: { total, passed, failed, cancelled, skipped, todo } };
  if (identify && passed) {
    const names = passingNames(text.slice(0, summary.index), summary[1] === '#');
    if (names.length <= passed) result.testHashes = names.map(testKey);
  }
  return result;
}
