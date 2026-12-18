// Exercise active Team control and goal reads with a simulated runner, entirely in scratch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setImmediate } from 'node:timers/promises';

const { values } = parseArgs({ options: {
  root: { type: 'string', default: '.' }, events: { type: 'string', default: '50000' }, samples: { type: 'string', default: '11' },
} });
const rows = Number(values.events), samples = Number(values.samples);
assert.ok([rows, samples].every(n => Number.isSafeInteger(n) && n > 0));
const root = resolve('.scratch/team-journal');
fs.mkdirSync(root, { recursive: true });
const dir = fs.mkdtempSync(join(root, 'read-'));
const hive = join(dir, 'hive'), workspace = join(dir, 'work');
for (const file of [hive, workspace]) fs.mkdirSync(file);
Object.assign(process.env, {
  HOME: dir, SCRANTON_CREDENTIALS_DIR: join(dir, 'credentials'), PI_CODING_AGENT_DIR: join(dir, 'pi'),
  SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy',
});
const load = name => import(pathToFileURL(resolve(values.root, 'src', name + '.js')));
const { createControl } = await load('server/control');
const { readRunLease, releaseRunLease } = await load('core/run-lease');
const { goalStatus, createGoalReader } = await load('core/goal-status');
const { listRuns } = await load('core/thread');
const status = createGoalReader?.() ?? goalStatus;
const child = Object.assign(new EventEmitter(), { pid: 123, killOwnsTree: true, exitCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
const control = createControl({ hive, workspace, runner: () => child, auth: { close() {} } });
const file = join(hive, 'events.jsonl');
const output = { rows, samples };
try {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ request: 'Explore a tool trace' }))]), {
    method: 'POST', socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-scranton-client': '1', 'content-type': 'application/json' },
  });
  const reply = { writeHead(code) { this.code = code; }, end(text) { this.text = text; } };
  await control.handle(request, reply, '/api/runs');
  assert.equal(reply.code, 202, reply.text);
  const { runId } = control.snapshot().run;
  const goal = { projectId: 'fixture', chatId: 'qa', runId, status: 'running', attempts: 1, objective: 'Benchmark' };
  let seq = 0, calls = 0, waiting = false, batch = '';
  function record(type, fields) {
    batch += JSON.stringify({ v: 1, runId, seq: ++seq, ts: '2026-01-05T05:06:07.000Z', type, ...fields }) + '\n';
  }
  function flush() { fs.appendFileSync(file, batch); batch = ''; }
  function use() { calls++; record('agent_usage', { agent: 'dwight', usage: { input: 500, output: 100 } }); }
  function change() {
    waiting = !waiting;
    record(waiting ? 'hitl_request' : 'hitl_response', waiting ? { milestoneId: 'm', options: ['retry'], reason: 'One check needs review' } : { decision: 'retry' });
    use();
    flush();
  }
  record('run_started', {});
  for (let i = 0; i < rows; i++) {
    if (i % 5 === 0) use();
    else record('agent_tool', { agent: 'dwight', tool: 'read', toolCallId: 'd-' + i, detail: 'Folder 📁 ' + i, targetFile: 'src/data/file' + i + '.ts' });
    if (i % 256 === 0) flush();
  }
  change();
  output.bytes = fs.statSync(file).size;
  const timings = {};
  async function measure(phase) {
    await setImmediate();
    const before = performance.now();
    const pending = control.snapshot().pendingHuman;
    const after = performance.now();
    assert.equal(pending?.requestSeq ?? null, waiting ? seq - 1 : null);
    // A cold read may take many turns of the server loop. Measure both
    // total time and the longest interval without a chance to process I/O.
    const ticks = [after];
    let heartbeat;
    function beat() { ticks.push(performance.now()); heartbeat = globalThis.setImmediate(beat); }
    heartbeat = globalThis.setImmediate(beat);
    let current;
    try { current = await status(goal, hive, dir); }
    finally { clearImmediate(heartbeat); }
    const time = performance.now();
    ticks.push(time);
    const stall = ticks.slice(1).reduce((max, t, i) => Math.max(max, t - ticks[i]), 0);
    if (output.bytes < 20 * 1024 * 1024) {
      const t = performance.now();
      assert.equal(listRuns(hive).at(-1)?.runId, runId);
      (timings[phase + 'Sidebar'] ??= []).push(performance.now() - t);
    }
    (timings[phase + 'GoalStall'] ??= []).push(stall);
    assert.equal(current.budget.used, calls * 600);
    assert.equal(current.history[0].calls, calls);
    (timings[phase + 'Control'] ??= []).push(after - before);
    (timings[phase + 'Goal'] ??= []).push(time - after);
  }
  await measure('cold');
  for (let n = 0; n < samples; n++) { await measure('idle'); change(); await measure('tail'); }
  for (const [phase, times] of Object.entries(timings))
    output[phase] = +times.sort((a, b) => a - b)[times.length >> 1].toFixed(3);
  output.peakKiB = process.resourceUsage().maxRSS;
  process.stdout.write(JSON.stringify(output) + '\n');
} finally {
  const lease = readRunLease(hive);
  if (lease) releaseRunLease(hive, lease.token);
  child.exitCode = 0;
  child.emit('close', 0);
  await control.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
