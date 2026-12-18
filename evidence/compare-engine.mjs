// Compare trusted commits from a single checkout. Both sides use this checkout's fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [reference, candidate = 'HEAD', count = '6', ...extra] = process.argv.slice(2);
const pairs = Number(count);
assert.ok(reference && !extra.length && Number.isInteger(pairs) && pairs >= 4 && pairs <= 20 && pairs % 2 === 0,
  'Usage: node evidence/compare-engine.mjs TRUSTED_REFERENCE [TRUSTED_CANDIDATE] [EVEN_PAIRS_4_TO_20]');
assert.ok(['darwin', 'linux'].includes(process.platform), 'Linux or macOS required');

const repo = path.resolve(import.meta.dirname, '..');
const scratch = path.join(repo, '.scratch', 'compare');
const inputs = ['src', 'agents', 'bin', 'tools', 'visualizer/public', 'package.json',
  'package-lock.json', 'scranton.config.json', 'tools-lock.json', 'voice-models.lock.json'];
const harness = ['evidence/verify-code-mode.mjs', 'evidence/mac-bundle.mjs',
  'evidence/bench-agent-workflow.mjs', 'test/core/mcp/fixture.js'];
const digest = value => createHash('sha256').update(value).digest('hex');
const ms = n => +n.toFixed(2);
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(path.join(scratch, 'p-'));
// Leave enough room for Scranton's 200-byte Git metadata path limit.
const snapshotPath = side => path.join(folder, side === 'reference' ? 'a' : 'b');
const env = {
  HOME: path.join(folder, 'home'), TMPDIR: path.join(folder, 'tmp'),
  PATH: path.dirname(fs.realpathSync(process.execPath)) + ':/usr/bin:/bin',
  LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
};
const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();

function snapshot(side, ref) {
  const sha = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  const files = git('ls-tree', '-r', '-z', sha, '--', ...inputs);
  assert.ok(files.includes('\tsrc/core/code-mode/runner.js\0'), 'Both commits need MCP Code Mode');
  const entries = files.split('\0').filter(Boolean);
  assert.ok(entries.every(s => /^100(644|755) blob /.test(s)), 'Expected ordinary source files');
  const names = entries.map(s => s.slice(s.indexOf('\t') + 1));
  for (const input of inputs) {
    assert.ok(names.some(name => name === input || name.startsWith(input + '/')), side + ' lacks ' + input);
  }
  const cwd = snapshotPath(side);
  const archive = cwd + '.tar';
  fs.mkdirSync(cwd);
  git('archive', '--format=tar', '--output=' + archive, sha, '--', ...inputs);
  execFileSync('tar', ['-xf', archive], { cwd, env });
  for (const file of harness) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(cwd, file));
  }
  return { sha, inputDigest: digest(files), lock: digest(fs.readFileSync(path.join(cwd, 'package-lock.json'))) };
}

function measure(side) {
  const cwd = snapshotPath(side);
  const session = fs.mkdtempSync(path.join(folder, 's-'));
  const childEnv = { ...env };
  for (const key of ['HOME', 'TMPDIR', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR']) {
    fs.mkdirSync(childEnv[key] = path.join(session, key), { mode: 0o700 });
  }
  const run = name => JSON.parse(execFileSync(process.execPath, ['evidence/' + name + '.mjs'], {
    env: childEnv, cwd, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
  }));
  const mcp = run('verify-code-mode');
  const agent = run('bench-agent-workflow');
  fs.rmSync(session, { recursive: true, force: true });
  assert.equal(mcp.serverCalls, 4);
  assert.deepEqual(mcp.results.map(r => [r.role, r.network]), [['pam', 'allow'], ['dwight', 'allow'], ['dwight', 'none']]);
  assert.equal(mcp.results[2].advertised, false);
  assert.deepEqual(agent.runs.map(r => r.name), ['inspect', 'revise', 'finish']);
  assert.equal(agent.samples, 15);
  const metrics = { assistant: mcp.results[0].elapsedMs, developer: mcp.results[1].elapsedMs };
  for (const run of agent.runs) metrics[run.name] = run.medianMs;
  for (const value of Object.values(metrics)) assert.ok(Number.isFinite(value) && value > 0);
  const checks = {
    calls: mcp.serverCalls, roles: mcp.results.map(({ elapsedMs, ...result }) => result),
    workflows: agent.runs.map(({ name, checksum, calls }) => ({ name, checksum, calls })),
  };
  return { metrics, checks };
}

function summary(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const i = sorted.length / 2;
  return { medianMs: ms((sorted[i - 1] + sorted[i]) / 2), minMs: sorted[0], maxMs: sorted.at(-1), samplesMs: values };
}

try {
  for (const key of ['HOME', 'TMPDIR']) fs.mkdirSync(env[key], { mode: 0o700 });
  const a = snapshot('reference', reference);
  const b = snapshot('candidate', candidate);
  const lock = digest(fs.readFileSync(path.join(repo, 'package-lock.json')));
  assert.ok(a.lock === lock && b.lock === lock, 'Use separate prepared checkouts to compare dependency changes');
  const { checks } = measure('reference');
  assert.deepEqual(measure('candidate').checks, checks, 'Warm-up outcomes differ');
  const trials = { reference: [], candidate: [] };
  for (let i = 0; i < pairs; i++) {
    for (const side of i % 2 ? ['candidate', 'reference'] : ['reference', 'candidate']) {
      const row = measure(side);
      assert.deepEqual(row.checks, checks, 'Changed outcome in ' + side + ' pair ' + (i + 1));
      trials[side].push(row.metrics);
    }
  }
  const metrics = {};
  for (const key of Object.keys(trials.reference[0])) {
    const before = summary(trials.reference.map(item => item[key]));
    const after = summary(trials.candidate.map(item => item[key]));
    metrics[key] = { reference: before, candidate: after, changePercent: ms(100 * (after.medianMs / before.medianMs - 1)) };
  }
  const scripts = Object.fromEntries([...harness, 'evidence/compare-engine.mjs'].map(file => [file, digest(fs.readFileSync(path.join(repo, file)))]));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, pairs, scripts,
    reference: a, candidate: b, identicalInputs: a.inputDigest === b.inputDigest,
    trialUnits: { assistant: 'workflow', developer: 'workflow', inspect: 'median of 15', revise: 'median of 15', finish: 'median of 15' },
    checks, metrics }, null, 2));
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}
