// Read-only Pipeline inspection on disposable, deterministic JSONL histories.
// Run once per source tree. Use identical sizes and samples, then compare the
// page digest and the work per poll. Reads count event bytes, not OS cache hits.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: {
  root: { type: 'string', default: repo }, sizes: { type: 'string', default: '1000,10000,100000' },
  samples: { type: 'string', default: '11' }, child: { type: 'string' },
} });
const n = Number(values.samples);
assert.ok(Number.isInteger(n) && n > 0 && n <= 1000);

function record(seq) {
  const role = 'implementer', step = 'step:' + Math.floor(seq / 1000);
  let type = 'check', data = { exit_code: 0, output_tail: 'Report 🛠\n' + 'OK '.repeat(84) };
  if (seq % 1000 === 1) { type = 'procedure'; data = { role, scope: step }; }
  if (seq % 1000 === 2) { type = 'route'; data = { from: 'verify', to: 'select_step' }; }
  if (seq % 100 === 0) { type = 'llm_call'; data = { role, input_tokens: 1200, output_tokens: 30, cached_input_tokens: 610, budget_tokens: 620, ok: true }; }
  return JSON.stringify({ seq, ts: new Date(1700000000000 + seq).toISOString(), run_id: 'testrun1', node: 'verify', type, data }) + '\n';
}

async function measure(size, dataDir) {
  const { createPipelineSupervisor } = await import(pathToFileURL(path.resolve(values.root, 'src/core/pipeline-supervisor.js')));
  const id = 'testrun1', chat = { projectId: 'project', id: 'mychat' };
  const run = path.join(dataDir, 'projects', chat.projectId, 'chats', chat.id, 'pipeline', 'runs', id);
  fs.mkdirSync(run, { recursive: true });
  const eventsFile = path.join(run, 'events.jsonl');
  for (let seq = 1; seq <= size;) {
    let block = '';
    for (let i = 0; i < 500 && seq <= size; i++) block += record(seq++);
    fs.appendFileSync(eventsFile, block);
  }
  fs.writeFileSync(path.join(run, 'status.json'), JSON.stringify({ schema: 1, run_id: id, status: 'suspended', progress: { steps_done: size / 1000 } }));
  const fileBytes = fs.statSync(eventsFile).size;
  const supervisor = createPipelineSupervisor({ dataDir, auth: { listAccounts: async () => [] }, env: {} });
  const stream = fs.createReadStream;
  let bytes = 0;
  fs.createReadStream = function(file, ...args) {
    const s = stream.call(this, file, ...args);
    if (file === eventsFile) s.on('data', chunk => { bytes += Buffer.byteLength(chunk); });
    return s;
  };
  const digest = createHash('sha256');
  const times = {};
  async function poll(label, after) {
    const startBytes = bytes, before = process.cpuUsage(), start = performance.now();
    const view = await supervisor.inspect(chat, id, after);
    const ms = performance.now() - start, { user, system } = process.cpuUsage(before);
    (times[label] ??= []).push({ ms, cpuMs: (user + system) / 1000, bytes: bytes - startBytes });
    assert.equal(view.usage.calls, Math.floor((label === 'append' ? after + 1 : size) / 100));
    assert.equal(view.stepsDone.length, size / 1000 + (label === 'append' ? 1 + Math.floor((after - size) / 1000) : 0)
      - (label === 'append' && after % 1000 === 0 ? 1 : 0));
    return view;
  }
  try {
    assert.equal((await poll('first', size)).events.length, 0);
    for (let i = 0; i < n; i++) assert.equal((await poll('idle', size)).events.length, 0);
    let cursor = 0;
    while (cursor < size) {
      const view = await poll('page', cursor);
      for (const e of view.events) assert.equal(e.seq, ++cursor);
      assert.ok(view.events.length && view.lastSeq === cursor);
      digest.update(JSON.stringify(view.events));
    }
    for (let i = 1; i <= n; i++) {
      fs.appendFileSync(eventsFile, record(size + i));
      const view = await poll('append', size + i - 1);
      assert.equal(view.events.length, 1);
      assert.equal(view.events[0].seq, size + i);
    }
    const round = x => Math.round(x * 1000) / 1000;
    const summarize = items => {
      const sorted = items.map(i => i.ms).sort((a, b) => a - b);
      const q = f => round(sorted[Math.ceil(sorted.length * f) - 1]);
      return { samples: items.length, p50: q(0.5), p95: q(0.95),
        totalMs: round(items.reduce((a, b) => a + b.ms, 0)), cpuMs: round(items.reduce((a, b) => a + b.cpuMs, 0)),
        eventBytes: items.reduce((a, b) => a + b.bytes, 0) };
    };
    return { size, fileBytes, digest: digest.digest('hex'), peakMiB: round(process.resourceUsage().maxRSS / 1024),
      ...Object.fromEntries(Object.entries(times).map(([k, v]) => [k, summarize(v)])) };
  } finally { fs.createReadStream = stream; await supervisor.close(); }
}

if (values.child) {
  const base = path.join(repo, '.scratch/pipeline/bench-inspect');
  fs.mkdirSync(base, { recursive: true });
  const data = fs.mkdtempSync(path.join(base, 'view-'));
  try { console.log(JSON.stringify(await measure(Number(values.child), data))); }
  finally { fs.rmSync(data, { force: true, recursive: true }); }
} else {
  const rows = values.sizes.split(',').map(Number).map(size => {
    assert.ok(size % 1000 === 0 && size >= 1000 && size <= 100000);
    const raw = execFileSync(process.execPath, [import.meta.filename, '--child', String(size), '--root', values.root, '--samples', String(n)]);
    return JSON.parse(raw);
  });
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, rows }, null, 2));
}
