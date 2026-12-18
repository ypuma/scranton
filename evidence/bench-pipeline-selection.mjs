// Run from the checkout with one or more checkout roots. Only synthetic history is read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const roots = process.argv.length > 2 ? process.argv.slice(2) : ['.'];
const rows = Number(process.env.RUNS ?? 500);
const samples = Number(process.env.SAMPLES ?? 5);
assert.ok(Number.isInteger(rows) && rows >= 5 && rows <= 5000);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 25);
const variants = await Promise.all(roots.map(async root => {
  const { buildPipelineHistory } = await import(pathToFileURL(resolve(root, 'src/core/pipeline-history.js')));
  return { root, buildPipelineHistory };
}));
const parent = resolve('.scratch/pipeline/selection');
fs.mkdirSync(parent, { recursive: true });
const dataDir = fs.mkdtempSync(join(parent, 'run-'));
const projectId = 'project', chatId = 'chat';
const dir = join(dataDir, 'projects', projectId, 'chats', chatId, 'pipeline/runs');
const id = n => 'run' + String(n).padStart(6, '0');
const write = (n, name, data) => fs.writeFileSync(join(dir, id(n), name), JSON.stringify(data));
const plan = n => {
  fs.mkdirSync(join(dir, id(n), 'artifacts'));
  write(n, 'artifacts/plan.json', { summary: 'Plan ' + n, steps: [{ id: 'check', title: 'Run checks', files: [] }] });
};
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
function measure(build) {
  const allocate = Buffer.alloc, open = fs.openSync;
  let allocated = 0, requests = 0;
  Buffer.alloc = (size, ...args) => { allocated += size; return allocate(size, ...args); };
  fs.openSync = (file, ...args) => {
    if (basename(file) === 'run.json') requests++;
    return open(file, ...args);
  };
  try {
    const start = performance.now();
    const result = build({ dataDir, projectId, chatId });
    const ms = performance.now() - start;
    const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    return { ms, allocated, requests, digest, selected: result.runs.map(r => r.run_id) };
  } finally { fs.openSync = open; Buffer.alloc = allocate; }
}

const cases = [];
try {
  for (let n = 0; n < rows; n++) {
    fs.mkdirSync(join(dir, id(n)), { recursive: true });
    write(n, 'status.json', { run_id: id(n), status: 'succeeded', created_at: id(n), reply: { text: 'Follow-up ' + n } });
    write(n, 'run.json', { task: 'Request ' + n, demo: false, cross_run_history: { ignored: 'x'.repeat(16000) } });
  }
  for (const scenario of ['noPlan', 'oldPlan', 'recentPlan', 'samples']) {
    if (scenario === 'oldPlan') plan(0);
    if (scenario === 'recentPlan') plan(rows - 1);
    if (scenario === 'samples') for (let n = rows - 3; n < rows; n++) write(n, 'run.json', { task: 'Private sample', demo: true });
    const records = variants.map(() => []);
    const end = rows - (scenario === 'samples' ? 3 : 0);
    const expected = [end - 3, end - 2, end - 1].map(id);
    if (scenario === 'oldPlan' || scenario === 'samples') expected.unshift(id(0));
    for (let round = 0; round <= samples; round++) for (let j = 0; j < variants.length; j++) {
      const i = (j + round) % variants.length;
      const result = measure(variants[i].buildPipelineHistory);
      if (i === variants.length - 1) assert.deepEqual(result.selected, expected);
      if (round) records[i].push(result);
    }
    const reference = records.at(-1)[0].digest;
    cases.push({ scenario, variants: records.map((trials, i) => {
      const { allocated, requests, digest } = trials[0];
      assert.ok(trials.every(t => t.digest === digest));
      return { root: roots[i], allocated, requests, exact: digest === reference,
        medianMs: median(trials.map(t => t.ms)), observationsMs: trials.map(t => t.ms) };
    }) });
  }
  console.log(JSON.stringify({ rows, samples, cases }, null, 2));
} finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
