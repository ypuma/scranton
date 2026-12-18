// An isolated experiment, never the agent's dispatch path. Compare adjacent,
// approved read-only work in stable trees. Do not infer safety for mixed batches.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDurableRuntime } from '../src/core/durable/index.js';
import { createOwnedDirectory, createSandbox } from '../src/core/sandbox-native/index.js';
import { runTool } from '../src/core/tools/index.js';
import { resolveBinaries } from '../src/core/tools/binaries.js';

const samples = Number(process.argv[2] ?? 7);
if (!Number.isInteger(samples) || samples < 1) throw Error('Expected a positive sample count');
const base = resolve('.scratch/schedule-benchmark');
mkdirSync(base, { recursive: true });
const inputs = { small: 1024, medium: 1024 ** 2, large: 8 * 1024 ** 2, grep: 1024 ** 2 };
const native = process.argv.includes('--native');
const policies = { ordered: [1, 1], grouped: [4, 1], two: [2, 2], four: [4, 4], individual: [4, 4] };
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const p95 = values => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

async function measure(kind, count, policy) {
  const container = mkdtempSync(join(base, 'run-'));
  const root = createOwnedDirectory(join(container, 'worktree'));
  const [batch, limit] = policies[policy];
  const size = inputs[kind];
  const tool = kind === 'grep' ? 'grep' : 'read';
  const ctx = { root, allow: [tool], binaries: resolveBinaries() };
  const tempDir = native && kind === 'grep' ? createOwnedDirectory(join(container, 'tmp')) : null;
  const sandbox = tempDir ? createSandbox({ worktree: root, tempDir, network: false }) : null;
  const names = Array.from({ length: count }, (_, n) => 'input-' + n + '.txt');
  const line = 'a'.repeat(62) + '!\n';
  const row = 'sample'.padEnd(63) + '\n';
  const run = async () => {
    const databasePath = join(root, 'db.sqlite');
    const runtime = await createDurableRuntime({ env: {}, databasePath });
    const output = [];
    let stepMs = 0;
    try {
      runtime.registerWorkflow('inspect', async wf => {
        for (let first = 0; first < count; first += batch) {
          const files = names.slice(first, first + batch);
          for (const file of files) await wf.setTimedEvent('agent_state', { phase: 'tool_call', detail: { tool, file } });
          const one = path => runTool(tool, kind === 'grep' ? { path, pattern: 'sample', limit: 1 } : { path, limit: 3 }, ctx);
          // SQLite-only prototype. Reserve individual positions in order before
          // awaiting. A real dispatcher must also coordinate callbacks and gates.
          const begin = performance.now();
          const results = policy === 'individual'
            ? await Promise.all(files.map((file, i) => wf.runStep(() => one(file), { name: 'inspect:' + (first + i) })))
            : await wf.runStep(async () => {
              const results = [];
              for (let j = 0; j < files.length; j += limit) results.push(...await Promise.all(files.slice(j, j + limit).map(one)));
              return results;
            }, { name: 'inspect:' + first });
          stepMs += performance.now() - begin;
          for (const [j, result] of results.entries()) {
            assert.equal(result.isError, false, result.content);
            const index = first + j;
            assert.ok(result.content.includes('sample-' + index), 'identity or order changed');
            const receipt = { tool, index, content: result.content };
            await wf.writeStream('history', receipt);
            await wf.runStep(() => output.push(receipt), { name: 'end:' + index });
          }
        }
        return count;
      });
      await runtime.launch();
      const begin = performance.now();
      const handle = await runtime.startWorkflow('inspect', { workflowId: 'w' });
      assert.equal(await handle.getResult(), count);
      const ms = performance.now() - begin;
      const history = await Array.fromAsync(runtime.readStream('w', 'history'));
      assert.deepEqual(history.map(e => e.value), output);
      assert.equal(await (await runtime.startWorkflow('inspect', { workflowId: 'w' })).getResult(), count);
      const operations = runtime.db.prepare('SELECT COUNT(*) AS n FROM operations').get().n;
      return { ms, stepMs, operations, databaseBytes: statSync(databasePath).size + statSync(databasePath + '-wal').size,
        sha256: createHash('sha256').update(JSON.stringify(output)).digest('hex') };
    } finally {
      await runtime.shutdown();
      rmSync(databasePath, { force: true });
    }
  };
  try {
    if (sandbox) { await sandbox.prepare(); ctx.spawn = sandbox.spawn.bind(sandbox); }
    names.forEach((name, i) => writeFileSync(join(root, name), row.replace('sample   ', ('sample-' + i).padEnd(9)) + line.repeat(size / 64 - 1)));
    const ref = await run(), values = [];
    for (let i = 0; i < samples; i++) {
      const current = await run();
      assert.equal(current.sha256, ref.sha256);
      values.push(current);
    }
    return { kind, count, policy, bytesPerFile: size, ms: median(values.map(v => v.ms)), p95: p95(values.map(v => v.ms)),
      stepMs: median(values.map(v => v.stepMs)), operations: ref.operations, databaseBytes: ref.databaseBytes,
      maxRSSKiB: process.resourceUsage().maxRSS, sha256: ref.sha256 };
  } finally {
    await sandbox?.dispose();
    rmSync(container, { force: true, recursive: true });
  }
}

if (process.argv[3] && process.argv[3] !== '--native') {
  console.log(JSON.stringify(await measure(process.argv[3], Number(process.argv[4]), process.argv[5])));
} else {
  const results = [], rg = !!resolveBinaries().rg;
  let turn = 0;
  for (const kind of native ? ['grep'] : Object.keys(inputs)) {
    if (native && !rg) throw Error('Native benchmark needs rg');
    if (kind === 'grep' && !rg) continue;
    for (const count of [1, 4, 16]) {
      const options = Object.keys(policies);
      const offset = turn++ % options.length;
      const ordered = count === 1 ? ['ordered'] : [...options.slice(offset), ...options.slice(0, offset)];
      const runs = ordered.map(policy => JSON.parse(execFileSync(process.execPath, [
        fileURLToPath(import.meta.url), String(samples), kind, String(count), policy, ...(native ? ['--native'] : [])], { encoding: 'utf8' })));
      assert.equal(new Set(runs.map(r => r.sha256)).size, 1);
      results.push(...runs);
    }
  }
  console.log(JSON.stringify({ node: process.version, rg, native, samples, results }, null, 2));
}
