// Poll the production Node reader while four Python lanes reserve, settle,
// atomically replace usage.jsonl and append timeline events in a scratch run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
const scratch = path.join(repo, '.scratch/pipeline');
const root = path.resolve(process.argv[2] ?? repo);
const python = process.argv[3] ?? path.join(scratch, process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python');
fs.mkdirSync(scratch, { recursive: true });
const folder = fs.mkdtempSync(path.join(scratch, 'writer-'));
const env = { ...process.env };
for (const name of ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SCRANTON_CREDENTIALS_DIR', 'PI_CODING_AGENT_DIR']) {
  fs.mkdirSync(env[name] = path.join(folder, name));
}
env.PYTHONPATH = root === repo ? path.join(root, 'engine/src') : path.join(root, 'engine-runtime/site-packages');
env.PYTHONDONTWRITEBYTECODE = '1';
const { createPipelineSupervisor } = await import(pathToFileURL(path.join(root, 'src/core/pipeline-supervisor.js')));
const service = createPipelineSupervisor({ env, dataDir: folder, auth: {} });
const chat = { projectId: 'project', id: 'mychat' }, id = 'fixture1';
const run = path.join(folder, 'projects', chat.projectId, 'chats', chat.id, 'pipeline', 'runs', id);
const child = spawn(python, [path.join(repo, 'evidence/bench-pipeline-journal.py'), '--live', run],
  { cwd: folder, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '', detail = '', finished = false;
child.stdout.on('data', chunk => { log += chunk; });
child.stderr.on('data', chunk => { detail += chunk; });
const done = new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', code => { finished = true; resolve(code); });
});
const guard = setTimeout(() => child.kill('SIGKILL'), 30000);
let polls = 0, reservations = 0, cursor = 0, calls = 0, prior;
try {
  while (!finished && !fs.existsSync(path.join(run, 'status.json'))) await sleep(2);
  do {
    const view = await service.inspect(chat, id, cursor);
    polls++;
    assert.equal(view.stderrTail, '');
    for (const event of view.events) assert.equal(event.seq, ++cursor);
    assert.equal(view.lastSeq, cursor);
    const u = view.usage;
    assert.ok(u.calls >= cursor && u.calls >= calls, 'settled counts never go backwards or trail the call events');
    calls = u.calls;
    reservations += Number(u.reservedCalls > 0);
    assert.equal(u.tokens, calls * 130);
    assert.equal(u.cachedInput, calls * 80);
    assert.equal(u.reservedTokens, u.reservedCalls * 1200);
    assert.equal(u.budgetTokens, calls * 50 + u.reservedTokens);
    assert.ok(u.series.length <= 120);
    if (prior) assert.equal(prior.usage.calls, prior.calls);
    prior = { usage: u, calls };
    if (!finished) await sleep(1);
  } while (!finished);
  assert.equal(await done, 0, detail.slice(-1500));
  const tail = await service.inspect(chat, id, cursor);
  for (const event of tail.events) assert.equal(event.seq, ++cursor);
  assert.equal(cursor, 200);
  assert.equal(tail.usage.calls, 200);
  assert.equal(tail.usage.reservedTokens, 0);
  assert.equal(tail.usage.budgetTokens, 10000);
  assert.ok(polls > 10 && reservations > 0);
  console.log(JSON.stringify({ polls, reservations, events: cursor, charges: tail.usage.budgetTokens, writer: JSON.parse(log) }));
} finally {
  await done.catch(() => {});
  clearTimeout(guard);
  await service.close();
  fs.rmSync(folder, { force: true, recursive: true });
}
