// Run from the checkout with the engine test Python on PATH. Only disposable
// projects are used. --measure keeps disagreements for version comparison.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const pauseAtRename = `
import hashlib, json, os, sys, time
from pathlib import Path
from scranton_pipeline.tools import patches
from scranton_pipeline.tools.fs import PathPolicy

source, control, name, hold = sys.argv[1:]
source = Path(source).resolve()
run = Path(control)
work = run / "work"
work.mkdir()
(work / "shared").write_text(name)
original = os.replace
def replace(temp, target):
    if hold == "pause" and Path(target) == source / "shared":
        (run / "held").touch()
        until = time.monotonic() + 10
        while not (run / "release").exists():
            if time.monotonic() > until:
                raise TimeoutError
            time.sleep(.005)
    original(temp, target)
os.replace = replace
(run / "ready").touch()
result = patches.apply_to_source(workspace=work, source=source, changes=[("M","shared")],
    manifest={"shared":{"sha256":hashlib.sha256(b"start").hexdigest()}}, backup_dir=run/"backups",
    journal_path=run/"journal.json",policy=PathPolicy(source, (), ()))
(run / "outcome").write_text(json.dumps(bool(result.applied)))
`;
const scratch = path.resolve('.scratch/pipeline');
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(path.join(scratch, 'writers-'));
const tmp = path.join(folder, 'tmp');
fs.mkdirSync(tmp);
for (const k of ['TMPDIR', 'TMP', 'TEMP']) process.env[k] = tmp;
const target = pathToFileURL(path.resolve(process.env.SCRANTON_VERIFY_ROOT || '.', 'src/core/worktree.js')).href;
const { withWorkspaceLock } = await import(target);
const children = new Set();

async function waitFor(file) {
  const end = Date.now() + 12_000;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error('Barrier timed out at ' + path.basename(file));
    await wait(10);
  }
}

async function start(root, project, name, pause) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const control = key => path.join(dir, key);
  const child = spawn(process.env.PYTHON || 'python', ['-c', pauseAtRename, project, dir, name, pause ? 'pause' : 'go'],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  const exit = once(child, 'exit').then(status => { children.delete(child); return status; });
  await waitFor(control(pause ? 'held' : 'ready'));
  return {
    settled: () => fs.existsSync(control('outcome')),
    release: () => fs.writeFileSync(control('release'), ''),
    async stop() { child.kill('SIGKILL'); await exit; },
    async accepted() { assert.equal((await exit)[0], 0); return JSON.parse(fs.readFileSync(control('outcome'), 'utf8')); },
  };
}

async function scenario(first, second, crash, independent) {
  const root = fs.mkdtempSync(path.join(folder, 'race-'));
  const one = path.join(root, 'first'), other = path.join(root, 'other');
  const shared = dir => path.join(dir, 'shared');
  fs.mkdirSync(one);
  fs.writeFileSync(shared(one), 'start');
  if (independent) {
    fs.mkdirSync(other);
    fs.writeFileSync(shared(other), 'start');
  } else fs.symlinkSync(one, other, 'junction');
  const writer = (dir, name) => {
    if (fs.readFileSync(shared(dir), 'utf8') !== 'start') return false;
    fs.writeFileSync(shared(dir), name);
    return true;
  };
  let entered = false, proceed;
  const barrier = new Promise(resolve => { proceed = resolve; });
  const a = first === 'node' ? null : await start(root, one, 'alpha', true);
  const op = a ? null : withWorkspaceLock(one, async () => {
    fs.writeFileSync(path.join(root, 'held'), '');
    await barrier;
    return writer(one, 'alpha');
  });
  if (!a) await waitFor(path.join(root, 'held'));
  const b = second === 'node' ? null : await start(root, other, 'beta', false);
  const next = b ? b.accepted() : withWorkspaceLock(other, () => { entered = true; return writer(other, 'beta'); });
  await wait(200);
  const overlapped = b ? b.settled() : entered;
  const since = performance.now();
  if (crash) await a.stop();
  else if (a) a.release();
  else proceed();
  const accepted = [crash ? false : a ? await a.accepted() : await op, await next];
  const elapsed = Math.round(performance.now() - since);
  const values = [one, other].map(dir => fs.readFileSync(shared(dir), 'utf8'));
  const pass = overlapped === independent && accepted[0] === !crash && accepted[1] === (crash || independent)
    && values[0] === (crash ? 'beta' : 'alpha') && values[1] === (crash || independent ? 'beta' : 'alpha');
  return { first, second, crash, independent, pass, overlapped, accepted, values, releaseMs: elapsed };
}

try {
  const rows = [];
  for (const [first, second] of [['node','python'], ['python','node'], ['python','python']]) {
    rows.push(await scenario(first, second, false, false));
    rows.push(await scenario(first, second, false, true));
    if (first === 'python') rows.push(await scenario(first, second, true, false));
  }
  console.log(JSON.stringify({ cases: rows.length, pass: rows.filter(r => r.pass).length, rows }));
  assert.equal(rows.length, 8);
  if (!process.argv.includes('--measure')) assert.ok(rows.every(r => r.pass));
} finally {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(folder, { recursive: true, force: true });
}
