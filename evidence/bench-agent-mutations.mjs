// Guarded file-tool execution on a new private fixture. Compare a flush
// failure, interrupted commit and success via the tests, timings here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = path.resolve(import.meta.dirname, '..');
const source = path.resolve(process.argv[2] || repo), samples = Number(process.argv[3] ?? 9);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 100);
const scratch = path.join(repo, '.scratch/mutation-benchmark');
fs.mkdirSync(scratch, { recursive: true });

async function measure(operation, size) {
  const parent = fs.mkdtempSync(path.join(scratch, 'bench-'));
  for (const name of ['HOME', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR', 'TMPDIR']) fs.mkdirSync(process.env[name] = path.join(parent, name));
  const tools = name => import(pathToFileURL(path.join(source, 'src/core/tools', name + '.js')));
  const { runTool } = await tools('index');
  const { planMutation, reviewTarget, fileKey } = await tools('files');
  const review = process.env.BENCH_REVIEW === '1';
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const target = path.join(root, 'sample');
  const seed = Buffer.from('before\n'), block = Buffer.alloc(Math.min(size, 64 * 1024), 65);
  const ctx = { root, allow: [operation] };
  const args = { path: 'sample', ...(operation === 'edit' ? { edits: [{ oldText: 'before', newText: 'after' }] } : { content: 'after\n' }) };
  const expected = createHash('sha256').update('after\n');
  if (operation === 'edit') for (let n = 0; n < size; n += block.length) expected.update(block);
  const digest = expected.digest('hex');
  if (review) {
    const seen = createHash('sha256').update(seed);
    for (let n = 0; n < size; n += block.length) seen.update(block);
    ctx.canRead = true;
    ctx.reads = new Map([[fileKey(target), seen.digest('hex')]]);
  }
  const elapsed = [], preparation = [], stalls = [];
  try {
    for (let i = 0; i <= samples; i++) {
      const fd = fs.openSync(target, 'w');
      fs.writeSync(fd, seed);
      for (let n = 0; n < size; n += block.length) fs.writeSync(fd, block);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      await delay(6);
      let last = performance.now(), peak = 0;
      const tick = () => { const now = performance.now(); peak = Math.max(peak, now - last); last = now; };
      const timer = setInterval(tick, 2);
      const start = performance.now();
      const preflight = review ? await reviewTarget(operation, args, ctx) : {};
      assert.ok(!preflight.error, preflight.error);
      const mutationIntent = await planMutation(operation, args, { ...ctx, ...preflight });
      const planned = performance.now();
      const result = await runTool(operation, args, { ...ctx, mutationIntent });
      const ms = performance.now() - start;
      tick(); clearInterval(timer);
      assert.equal(result.isError, false, result.content);
      assert.equal(result.details.files[0].after, digest);
      const actual = createHash('sha256');
      for await (const chunk of fs.createReadStream(target)) actual.update(chunk);
      assert.equal(actual.digest('hex'), digest);
      assert.deepEqual(fs.readdirSync(root), ['sample']);
      if (i) {
        elapsed.push(+ms.toFixed(3));
        preparation.push(+(planned - start).toFixed(3));
        stalls.push(+peak.toFixed(3));
      }
    }
    const percentile = (a, q) => a.toSorted((x, y) => x - y)[Math.ceil(a.length * q) - 1];
    console.log(JSON.stringify({ operation, size, samples, review, p50: percentile(elapsed, .5), p95: percentile(elapsed, .95),
      planMs: percentile(preparation, .5), stallMs: percentile(stalls, .5),
      peakMiB: Math.round(process.resourceUsage().maxRSS / 1024), digest, elapsed }));
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
}

if (process.argv[4]) await measure(process.argv[4], Number(process.argv[5]));
else for (const [operation, size] of [['write', 512], ['edit', 512], ['edit', 2 * 1024 ** 2], ['write', 64 * 1024 ** 2]]) {
  const args = [import.meta.filename, source, samples, operation, size];
  process.stdout.write(execFileSync(process.execPath, args, { encoding: 'utf8' }));
}
