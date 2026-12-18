// Compare project Git adapters on identical local, synthetic repositories.
// No imports of project configuration, credentials or hooks are needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  before: { type: 'string' }, alternate: { type: 'string' }, samples: { type: 'string', default: '11' },
  sizes: { type: 'string', default: '100,10000,50000' }, dirty: { type: 'boolean' }
} });
const samples = Number(values.samples), sizes = values.sizes.split(',').map(Number);
assert.ok(Number.isInteger(samples) && samples > 0);
assert.ok(sizes.every(n => Number.isInteger(n) && n >= 5 && n <= 100000));
const repo = path.resolve(import.meta.dirname, '..'), scratch = path.join(repo, '.scratch/project-git');
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(path.join(scratch, 'measure-'));
for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR', 'TMP', 'TEMP']) {
  fs.mkdirSync(process.env[key] = path.join(folder, key));
}
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k];
const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const load = async root => (await import(pathToFileURL(path.resolve(root, 'src/core/project-git.js')))).projectGit;
const variants = [['current', await load(repo)]];
if (values.before) variants.push(['previous', await load(values.before)]);
if (values.alternate) variants.push(['alternate', await load(values.alternate)]);
const rows = [];
const hash = data => createHash('sha256').update(data).digest('hex');
const quantile = (a, q) => a.slice().sort((x, y) => x - y)[Math.ceil(a.length * q) - 1];
const round = ms => Math.round(ms * 100) / 100;

async function measure(n) {
  const work = path.join(folder, String(n));
  fs.mkdirSync(work);
  const git = (...args) => execFileSync('git', ['-C', work, '-c', 'core.hooksPath=' + path.join(folder, 'hooks'), ...args],
    { env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'gc.auto', '0');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'core.hooksPath', path.join(folder, 'hooks'));
  const files = [];
  for (let i = 0; i < n; i++) {
    const dir = path.join(work, 'group-' + Math.floor(i / 500));
    if (i % 500 === 0) fs.mkdirSync(dir);
    files.push(path.join(dir, 'example-' + i + '.txt'));
    fs.writeFileSync(files.at(-1), 'base\n');
  }
  git('add', '--all');
  git('commit', '-qm', 'Fixture');
  fs.writeFileSync(files[0], 'reviewed\n');
  git('add', '--', files[0]);
  fs.writeFileSync(files[0], 'working\n');
  fs.writeFileSync(files[2], 'unrelated\n');
  fs.writeFileSync(path.join(work, 'untracked.txt'), 'untracked\n');
  if (values.dirty) for (const f of files.slice(3)) fs.utimesSync(f, 1000000000, 1000000000);
  for (const action of ['status', 'diff', 'commit']) {
    const timings = Object.fromEntries(variants.map(([name]) => [name, []]));
    const outcomes = new Set();
    for (let iteration = -1; iteration < samples; iteration++) {
      const offset = (iteration + variants.length) % variants.length;
      const order = [...variants.slice(offset), ...variants.slice(0, offset)];
      for (const [name, run] of order) {
        const invoke = (verb, ...args) => run(work, verb, args, { env });
        let args = action === 'diff' ? ['staged'] : [];
        if (action === 'commit') {
          fs.writeFileSync(files[0], 'new ' + iteration + ' ' + name + '\n');
          git('add', '--', files[0]);
          const status = await invoke('status');
          args = ['Bench', ...(status.snapshot ? [status.snapshot] : [])];
        }
        const start = performance.now();
        const result = await invoke(action, ...args);
        const elapsed = performance.now() - start;
        if (action === 'status') {
          assert.equal(result.files.length, 3);
          outcomes.add(hash(JSON.stringify([result.branch, result.files])));
        } else if (action === 'diff') {
          assert.match(result.text, /\+reviewed/);
          assert.doesNotMatch(result.text, /working|unrelated/);
          outcomes.add(hash(result.text));
        } else {
          assert.equal(git('show', 'HEAD:group-0/example-0.txt'), 'new ' + iteration + ' ' + name + '\n');
          outcomes.add('verified');
        }
        if (iteration >= 0) timings[name].push(elapsed);
      }
    }
    assert.equal(outcomes.size, 1);
    for (const [variant, ms] of Object.entries(timings)) {
      const row = { n, action, variant, checksum: [...outcomes][0], p50_ms: round(quantile(ms, .5)), p95_ms: round(quantile(ms, .95)) };
      console.error(n, action, variant, row.p50_ms, row.p95_ms);
      rows.push({ ...row, samples_ms: ms });
    }
  }
  fs.rmSync(work, { recursive: true });
}
try {
  for (const n of sizes) await measure(n);
  console.log(JSON.stringify({ samples, sizes, dirty: Boolean(values.dirty), rows }, null, 2));
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}
