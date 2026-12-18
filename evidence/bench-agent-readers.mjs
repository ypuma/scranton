// Real SQLite readers and HTTP route handlers with an in-memory response sink.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createDurableClient } from '../src/core/durable/index.js';
import { encode } from '../src/core/durable/shared.js';
import { agentHiveScopePrefix } from '../src/core/agent/identity.js';
import { createAgentRoutes } from '../src/server/agent-routes.js';

const samples = Number(process.argv[2] ?? 9);
if (!Number.isSafeInteger(samples) || samples < 1) throw Error('Expected positive sample count');
const root = resolve('.scratch/durable-benchmark');
mkdirSync(root, { recursive: true });

async function measure(old, messages, inputBytes = 0) {
  const hiveDir = mkdtempSync(join(root, 'readers-'));
  const config = { hiveDir, env: {} };
  const prefix = agentHiveScopePrefix(hiveDir);
  const writer = await createDurableClient(config);
  const insert = writer.db.prepare('INSERT INTO workflows (id,name,args,executor,version,status) VALUES (?,?,?,?,?,?)');
  const append = writer.db.prepare('INSERT INTO streams (workflow,key,offset,value,closed) VALUES (?,?,?,?,?)');
  const blob = encode([]), input = inputBytes ? encode(['x'.repeat(inputBytes)]) : blob;
  const own = prefix + 'current/dev/';
  writer.transaction(() => {
    for (let i = 0; i < old; i++) insert.run(prefix + 'old-' + i + '/dev/one', 'scranton.agent.v1', input, 'job-' + i, '1', 'SUCCESS');
    insert.run(prefix + 'current/qa/one', 'scranton.agent.v1', blob, 'live', '1', 'PENDING');
    for (const n of [0, 1]) {
      const id = own + n;
      insert.run(id, 'scranton.agent.v1', blob, 'live', '1', 'SUCCESS');
      for (let i = 0; i < messages; i++) append.run(id, 'output', i, encode({ step: 'llm:0', attempt: 1, delta: 'x'.repeat(256), seq: i, call: n }), 0);
      append.run(id, 'output', messages, blob, 1);
    }
  });
  const reader = async () => createDurableClient(config);
  const routes = createAgentRoutes({ createClient: reader });
  const runs = [];
  try {
    for (const test of ['approvals', 'executor', 'reconnect']) {
      const times = [], delays = [];
      let checksum;
      for (let n = 0; n <= samples; n++) {
        const res = new EventEmitter();
        let data = '';
        res.writeHead = status => { assert.equal(status, 200); res.headersSent = true; };
        res.write = text => { data += text; return true; };
        res.flushHeaders = () => {};
        res.end = text => { data += text || ''; };
        const start = performance.now();
        const delay = new Promise(resolve => setImmediate(() => resolve(performance.now() - start)));
        if (test === 'approvals') await routes.approvals({ method: 'GET' }, res, hiveDir);
        else if (test === 'reconnect') {
          const req = { url: '/stream', headers: { 'last-event-id': String(2 * messages - 3) } };
          await routes.stream(req, res, hiveDir, 'current', 'dev');
        } else {
          const client = await reader();
          try {
            const rows = await client.listWorkflows({ executorId: 'live' });
            data = JSON.stringify(rows.map(row => row.workflowId.slice(prefix.length)));
          } finally { await client.shutdown(); }
        }
        const elapsed = performance.now() - start;
        const blocked = await delay;
        if (n) { times.push(elapsed); delays.push(blocked); }
        if (test === 'approvals') assert.deepEqual(JSON.parse(data), { approvals: [] });
        if (test === 'executor') assert.deepEqual(JSON.parse(data), ['current/qa/one', 'current/dev/0', 'current/dev/1']);
        if (test === 'reconnect') {
          assert.deepEqual([...data.matchAll(/^id: (\d+)/gm)].map(m => Number(m[1])), [2 * messages - 2, 2 * messages - 1]);
          assert.match(data, /event: end\ndata: {"status":"SUCCESS"}/);
        }
        const digest = createHash('sha256').update(data).digest('hex');
        if (checksum) assert.equal(digest, checksum);
        checksum = digest;
      }
      const ordered = times.toSorted((a, b) => a - b);
      runs.push({ test: test + '-' + old, old, messages, inputBytes, checksum, medianMs: ordered[Math.floor(samples / 2)],
        p95Ms: ordered[Math.ceil(0.95 * samples) - 1], times, delays });
    }
  } finally {
    routes.close();
    await writer.shutdown();
    rmSync(hiveDir, { recursive: true, force: true });
  }
  return runs;
}

const runs = [...await measure(20, 32), ...await measure(5000, 10000)];
if (process.argv.includes('--large')) runs.push(...await measure(128, 1000, 1024 * 1024));
console.log(JSON.stringify({ node: process.version, samples, runs }, null, 2));
