// Real Node reporters, with no external providers or project fixtures.
// Pass an alternate checkout (or packaged Resources/app) to compare implementations.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const path = resolve(process.argv[2] || '.', 'src/core');
const { nodeTestResults, qaTestResults } = await import(pathToFileURL(join(path, 'agent/suite-results.js')));
// Prior tool-dispatch suppressed all title extraction when the output was clipped.
const summarize = qaTestResults ?? ((text, clipped) => nodeTestResults(text, !clipped));
const { goalShellTrace, reviewGoalChecks } = await import(pathToFileURL(join(path, 'goal-progress.js')));
const base = resolve('.scratch/goal-mode');
fs.mkdirSync(base, { recursive: true });
const folder = fs.mkdtempSync(join(base, 'reports-'));
const env = { ...process.env };
for (const k of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NO_COLOR']) delete env[k];
const role = { passKeyword: 'TEST_PASSED', failKeyword: 'TEST_FAILED' };

const results = {
  node: process.version, processes: 0, decisions: 0, accepted: 0, rejected: 0,
  falseAccepts: 0, falseBlocks: 0, ambiguous: 0, ambiguityBlocked: 0, examples: [],
};
const reports = [];
function run(fixture, reporter, color = false, fail = false, extra = []) {
  fs.writeFileSync(join(folder, 'subject.mjs'), "import { test, suite } from 'node:test';\n" +
    "const ok = () => {}, fail = () => { throw Error('mismatch') };\n" + fixture);
  const p = spawnSync(process.execPath, ['--test', '--test-reporter=' + reporter, ...extra, 'subject.mjs'], {
    env: { ...env, FORCE_COLOR: color ? '1' : '0' }, cwd: folder, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(p.status, Number(fail), p.stderr || p.stdout);
  reports.push(p.stdout);
  results.processes++;
  return p.stdout;
}

function check(label, logs, name, wanted, cite = 1) {
  const trace = goalShellTrace(false, 'test');
  for (const [i, { text, status = 0, clipped = false }] of logs.entries()) {
    trace.start({ seq: i + 1, tool: 'bash' });
    trace.finish({ ...summarize(text, clipped), truncated: clipped, tool: 'bash', isError: status !== 0, exitCode: status });
  }
  const sample = { checks: [{ id: 'target', evidence: 'tested', status: 'passed', testRun: cite }] };
  const reviewed = reviewGoalChecks({ ok: true, keyword: role.passKeyword, text: JSON.stringify(sample) + '\n[TEST_PASSED]' },
    role, [], trace, name ? [{ id: 'target', name }] : []);
  const pass = reviewed.keyword === role.passKeyword;
  results.decisions++;
  results[pass ? 'accepted' : 'rejected']++;
  // These are genuine passing tests but cannot be identified in the untyped report.
  if (wanted === 'ambiguous') {
    results.ambiguous++;
    results.ambiguityBlocked += Number(!pass);
    return;
  }
  if (pass === wanted) return;
  results[pass ? 'falseAccepts' : 'falseBlocks']++;
  if (results.examples.length < 12) results.examples.push({ label, name, pass, issue: reviewed.issue });
}

const flat = "test('records', ok);";
const parent = "test('export', async t => { await t.test('quotes', ok) });";
const suite = "suite('export', () => { test('quotes', ok) });";
const empty = "suite('records', () => {});";
const twinA = "test('export',async t=>{await suite('records',()=>{});await t.test('row',{todo:true},ok);await t.test('field',{skip:true},ok)})";
const twinB = "suite('export',()=>{test('records',ok);test('row',{todo:true},ok);test('field',{skip:true},ok)})";
const censor = text => text.replace(/[\d.]+ms/g, 'TIME').replace(/duration_ms [\d.]+/g, 'duration_ms TIME');

try {
  const retry = [];
  for (const reporter of ['spec', 'tap']) for (const color of [false, true]) {
    const typed = reporter === 'tap';
    const cases = [
      ['flat', flat, ['records']],
      ['parent', parent, ['export', 'quotes']],
      ['suite', suite, ['quotes'], true],
      ['empty', empty, [], true],
      ['combined A', empty + parent, ['export', 'quotes'], true],
      ['combined B', flat + suite, ['records', 'quotes'], true],
      ['nested A', twinA, ['export'], true],
      ['nested B', twinB, ['records'], true],
      ['skip', flat + "test('quotes',{skip:true},ok);test('export',{todo:true},fail)", ['records']],
      ['todo', "test('quotes',{todo:true},fail)", []],
      ['todo parent', "test('export',{todo:true},async t=>{await t.test('row',ok)});test('export',ok);", ['export']],
      ['special', "test('log # SKIP here',ok);test('Übersetzung',ok);test('example (1.2ms)',ok)", ['log # SKIP here', 'Übersetzung', 'example (1.2ms)']],
      ['extra display', flat + "console.log('✔ quotes (0.12ms)')", ['records'], !typed],
    ];
    const outputs = new Map();
    for (const [kind, fixture, passed, mixed] of cases) {
      const text = run(fixture, reporter, color);
      outputs.set(kind, text);
      for (const line of ['lf', 'crlf']) {
        const input = line === 'lf' ? text : text.replace(/\r?\n/g, '\r\n');
        const key = [kind, reporter, color, line].join(' ');
        const guesses = [...new Set(['export', 'quotes', 'row', 'records', 'field', 'other', ...passed])];
        for (const name of guesses) {
          const ambiguous = passed.includes(name) && mixed && !typed;
          check(key, [{ text: input }], name, ambiguous ? 'ambiguous' : passed.includes(name));
          if (ambiguous) retry.push({ kind, color, line, name, input });
          if (typed) {
            for (const old of retry.filter(v => v.kind === kind && v.color === color && v.line === line && v.name === name)) {
              check(key + ' retry', [{ text: old.input }, { text: input }], name, true, 2);
            }
          }
          check(key + ' clipped', [{ text: input, clipped: true }], name, false);
        }
        check(key, [{ text: input }], null, passed.length > 0);
      }
    }
    if (!typed && !color) {
      for (const prefix of ['combined', 'nested']) assert.equal(censor(outputs.get(prefix + ' A')), censor(outputs.get(prefix + ' B')));
    }
    const original = outputs.get('flat');
    const fail = run("test('records',fail)", reporter, color, true);
    const unrelated = run("test('other',fail)", reporter, color, true);
    const key = [reporter, color].join(' ');
    const parentFailure = run("test('records', async t => { await t.test('quotes', fail) });" + suite, reporter, color, true);
    const noMatches = run(flat, reporter, color, false, ['--test-isolation=none', '--test-name-pattern=missing']);
    check(key + ' empty selection', [{ text: noMatches }], null, false);
    check(key + ' zero exit with failed subtests', [{ text: parentFailure }], null, false);
    for (const clipped of [true, false]) {
      for (const status of [0, 1]) for (const out of [fail, unrelated]) {
        const bad = { text: out, clipped, status };
        check(key + ' failed', [bad], null, false);
        check(key + ' regression', [{ text: original }, bad], 'records', out === unrelated);
        check(key + ' fresh success', [bad, { text: original }], 'records', true, 2);
      }
      check(key + ' parent regression', [{ text: original }, { text: parentFailure, clipped, status: 1 }], 'records', false);
      check(key + ' parent fresh', [{ text: parentFailure, clipped, status: 1 }, { text: original }], 'records', true, 2);
      check(key + ' merged', [{ text: fail + original, clipped }], null, false);
      check(key + ' double', [{ text: original + original, clipped }], 'records', false);
    }
    if (!typed && !color) {
      const tail = fail.slice(fail.indexOf('✖ failing tests:'));
      assert.ok(tail.includes('test at '));
      check('piped failure', [{ text: tail }], null, false);
      check('piped stale evidence', [{ text: original }, { text: tail }], 'records', false);
      const todo = outputs.get('todo');
      check('todo and pass', [{ text: run(flat + "test('other',{todo:true},fail)", reporter) }], 'records', true);
      assert.ok(todo.includes('✖ failing tests:'));
    }
  }
  assert.ok(reports.length > 0 && results.accepted > 0 && results.rejected > 0);
  assert.ok(results.decisions >= 1500 && results.ambiguous >= 32);
  results.retryDecisions = retry.length;
  const times = [];
  for (let i = 0; i < 13; i++) {
    const start = performance.now();
    for (let j = 0; j < 20; j++) for (const content of reports) summarize(content, false);
    if (i) times.push((performance.now() - start) * 1000 / (20 * reports.length));
  }
  results.medianUs = +times.sort((a, b) => a - b)[5].toFixed(2);
  console.log(JSON.stringify(results, null, 2));
  process.exitCode = results.falseAccepts || results.falseBlocks || results.ambiguous !== results.ambiguityBlocked ? 1 : 0;
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}
