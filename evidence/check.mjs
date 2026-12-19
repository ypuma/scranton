// Optional, sequential offline gates. No benchmark or live model is a gate.
import assert from 'node:assert/strict';
import { desktopEnv, identifyBundle } from './mac-bundle.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

const [profile, target] = process.argv.slice(2);
const root = resolve(import.meta.dirname, '..');
const app = profile === 'mac' && target && resolve(target);
const reference = profile === 'parity' && target ? resolve(target) : '';
const source = app ? join(app, 'Contents/Resources/app') : root;
const node = app ? join(app, 'Contents/MacOS/scranton-node') : process.execPath;
const python = app ? join(source, 'engine-runtime/python/bin/python3') : join(root, '.scratch/pipeline/venv/bin/python');
const sha = value => createHash('sha256').update(value).digest('hex');
const sum = rows => Object.values(rows).reduce((n, r) => n + r.passed, 0);
const delivered = r => r.cuts === 41 && r.cases === 238 && r.counts.pass === 238 && !r.failures.length &&
  (r.frozen_ctime ? r.frozen_stamps?.worker > 0 && r.frozen_stamps?.replay > 0 : r.frozen_stamps === null);

// Every entry must supply a non-empty result. The scripts check semantics
// against their own oracles. These checks also reject missing work.
const suites = {
  engine: [
    ['read-coverage.mjs', [source], r => r.sequences === 637420 && r.parts.sequences === 837930 && r.retirements.paths === 81000 &&
      r.dual.decisions === 16 && r.distinction.decisions === 1048576 && r.distinction.classes === 729 && r.distinction.distinguishedPairs === 265356],
    ['read-pages.mjs', [source], r => r.requests === 3420],
    ['diagnostic-windows.mjs', [source], r => r.checked === 6680700 && r.labelled === 16545],
    ['reflection.mjs', [], r => r.enumerated === 4194304 && r.requests === 256],
    ['context-turns.mjs', [], r => r.paths === 207 && r.succeeded === 80 && r.failed === 127 &&
      r.writes === 40 && r.recovered === 12 && r.requests === 1081],
    ['goal-reports.mjs', [source], r => r.decisions >= 1500 && r.ambiguous >= 32],
    ['team-control.mjs', [source], r => sum(r.cases) === 1200 && r.idle.ticks === 10000],
  ],
  recovery: [
    ['run-lease.mjs', [], r => r.cuts > 12 && r.recovered + r.empty === r.cuts],
    ['provider-wait.mjs', [], r => r.hardExits === 2 && r.replay === 'identical'],
    ['agent-checkpoints.mjs', ['--rescue'], r => r.rescue && r.commits > 90 && r.matched === r.commits],
    ['workspace-writers.mjs', [], r => r.pass === 8],
    ['source-delivery.py', ['--extended'], r => !r.bundled && !r.frozen_ctime && delivered(r)],
    ['skill-history.py', ['--stride', '31'], r => r.pass === r.total && r.total > 6],
    ['pipeline-recovery.py', ['--extended'], r => r.passed === 62],
  ],
  extended: [
    ['agent-checkpoints.mjs', ['--retire'], r => r.retire && r.commits > 80 && r.matched === r.commits],
    ['context-writes.mjs', ['1000', '--readers'], r => r.merges === 2000 && r.competing === 100 &&
      r.interrupted === 8 && r.readers.reads > 0 && !r.readers.failedFreshReads],
    ['pipeline-journal.mjs', [source, python], r => r.events === 200 && r.charges === 10000],
    ['pipeline-cancel.mjs', [source, '--slow-handoff'], r => r.summary.live === 60 && r.summary.total === 3 && r.slow.attempts > 1],
    ['allocations.py', process.platform === 'darwin' ? ['--native'] : [], r => r.cases === (process.platform === 'darwin' ? 114 : 51)],
    ['probe-policy.py', [], r => r.trials_per_rate === 100000 && r.rows.length > 1],
    ['check-comparison.py', [], r => Object.keys(r.scores).length === 4],
    ['dreaming.mjs', [], (_, rows) => rows.length === 7 && rows.filter(row => row.cuts && row.cuts === row.passed).length === 5],
    ['removal.mjs', [source], r => r.report.worker.after === 1 &&
      ['chat', 'project', 'mixed', 'task', 'desktop', 'private'].every(name => r.report[name]?.before && r.report[name].after)],
  ],
  parity: [
    ['agent-globs.mjs', [reference, root], r => r.checks === 6632472],
    ['replay.mjs', [reference], r => r.demo.prefixes > 0 && r.mixed.prefixes > 4000 && r.busy.prefixes === 5000],
    // The label comparison is descriptive. Routing invariants and fixture
    // completeness are checked separately from the classification score.
    ['engine-routing.mjs', [join(root, 'evidence/routing-examples.json'),
      'before=' + join(reference, 'visualizer/public/js/engine-selection.js')],
    r => r.total === 144 && r.summary.before && r.summary.current],
  ],
  mac: [
    ...(app ? [['desktop-macos.mjs', [app], r => r.timing.length === 3 && r.rejected === 2 && r.projectChecks === 4 && r.pipeline === 'delivered']] : []),
    ['agent-search.mjs', [source, source, ...(app ? ['--bundled'] : [])], r => r.count === 462 &&
      r.differences === 0 && r.backends.rg === 372 && r.backends.fd === 90 && (!app || r.bundled)],
    ['team-macos.mjs', app ? [app] : [], r => r.status === 'success' && r.undo === 'verified'],
    ['pipeline-macos.mjs', app ? [app] : [], (_, rows) => rows.filter(r => r.verifiedCleanup && r.applied).length === 10 &&
      rows.flatMap(r => r.applied ?? []).length === 10],
    ['pipeline-providers.mjs', app ? [app] : [], (_, rows) => rows.length === 2 && rows.every(r => r.refused && r.validRotation)],
    ...(app ? [['source-delivery.py', ['--extended', '--freeze-ctime', '--bundled'],
      r => r.bundled && r.frozen_ctime && delivered(r)]] : []),
  ],
};

assert.ok(Object.hasOwn(suites, profile) && (!target || app || reference) && (profile !== 'parity' || reference) && process.argv.length <= 4,
  'Usage: node evidence/check.mjs engine | recovery | extended | parity TRUSTED_ROOT | mac [path/to/Scranton.app]');
if (profile === 'mac') assert.equal(process.platform, 'darwin', 'mac requires macOS');
if (profile === 'recovery' || profile === 'extended') {
  assert.ok(process.platform !== 'win32' && existsSync(python), 'This profile needs POSIX and .scratch/pipeline/venv');
}

const bundle = app && identifyBundle(app);
if (bundle && process.env.SCRANTON_EXPECTED_BUNDLE_SHA256) {
  assert.equal(bundle.sha256, process.env.SCRANTON_EXPECTED_BUNDLE_SHA256, 'Bundle differs from the verified build');
}

const base = join(root, '.scratch/pipeline');
mkdirSync(base, { recursive: true });
const out = mkdtempSync(join(base, 'evidence-'));
const results = [];
console.log('Results in ' + out);

function run(file, args, complete) {
  const script = join(import.meta.dirname, 'verify-' + file);
  const local = join(out, file + '.work');
  const home = join(local, 'home');
  const tmp = join(local, 'tmp');
  const env = {
    ...(app ? desktopEnv(app, home) : { PATH: [dirname(node), join(source, 'tools/bin'), process.env.PATH].join(delimiter) }),
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, LANG: 'en_US.UTF-8',
    SCRANTON_CREDENTIALS_DIR: join(local, 'credentials'), PI_CODING_AGENT_DIR: join(local, 'pi'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    PYTHONDONTWRITEBYTECODE: '1',
    ...(!app && { PYTHON: python, PYTHONPATH: join(root, 'engine/src') }),
    ...(args.includes('--native') && {
      SCRANTON_PIPELINE_NATIVE_COMMAND: JSON.stringify([node, join(source, 'tools/pipeline-sandbox.js')]),
    }),
  };
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
  }
  for (const dir of [home, tmp, env.SCRANTON_CREDENTIALS_DIR, env.PI_CODING_AGENT_DIR]) mkdirSync(dir, { recursive: true });
  const start = performance.now();
  const py = file.endsWith('.py');
  // Python fault fixtures belong under the checkout, never inside a signed app.
  const flags = py && app ? ['-I', '-B'] : [];
  const child = spawnSync(py ? python : node, [...flags, script, ...args],
    { cwd: py ? root : source, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const ms = Math.round(performance.now() - start);
  const result = { file, args, scriptHash: sha(readFileSync(script)), ms, status: child.status, signal: child.signal, pass: false };
  results.push(result);
  writeFileSync(join(out, file + '.out'), child.stdout ?? '');
  writeFileSync(join(out, file + '.err'), child.stderr ?? '');
  if (child.error) throw child.error;
  assert.equal(child.status, 0, file + ' failed. See ' + out);
  const text = child.stdout.trim();
  let rows;
  try { rows = [JSON.parse(text)]; }
  catch { rows = text.split('\n').map(line => JSON.parse(line)); }
  assert.ok(complete(Object.assign({}, ...rows), rows), file + ' returned an incomplete result');
  if (file === 'source-delivery.py') {
    const { cases, cuts, frozen_ctime, frozen_stamps, bundled } = rows[0];
    result.delivery = { cases, cuts, frozen_ctime, frozen_stamps, bundled };
  }
  result.pass = true;
  rmSync(local, { recursive: true, force: true });
  console.log('Passed ' + file + ' in ' + ms + ' ms');
}

try {
  for (const entry of suites[profile]) run(...entry);
  if (app) assert.deepEqual(identifyBundle(app), bundle, 'Bundle changed while testing');
} finally {
  const report = { profile, node, ...(app && { bundle }), platform: process.platform, arch: process.arch, driver: process.version, results,
    passed: results.filter(r => r.pass).length, required: suites[profile].length };
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
