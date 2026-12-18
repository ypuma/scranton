import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

let initialized = false, active = 0;
const [log, mode = 'legacy'] = process.argv.slice(2);
const schema = { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'], additionalProperties: false };
function write(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
async function receive({ method, params, id }) {
  await fs.appendFile(log, JSON.stringify({ method, params, id }) + '\n');
  const reply = result => write({ id, result });
  if (method === 'server/discover' && mode === 'modern') {
    initialized = true;
    return reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'ledger', version: '1' } });
  }
  if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'ledger', version: '1' } });
  if (method === 'notifications/initialized') { initialized = true; return; }
  if (method === 'tools/list' && initialized) {
    if (mode === 'bad') return reply({ tools: [], nextCursor: 'loop' });
    if (params?.cursor) return reply({ tools: ['fail', 'hang', 'disabled', 'crash'].map(name => ({ name, inputSchema: { type: 'object' } })) });
    return reply({ tools: [{ name: 'get-item', description: 'Read one ledger entry.', inputSchema: schema,
      outputSchema: { type: 'object', properties: { amount: { type: 'number' } } } }], nextCursor: 'more' });
  }
  if (method === 'tools/call' && initialized) {
    const { name, arguments: args } = params;
    if (name === 'get-item' && args.id === 404) return write({ id, error: { code: -32602, message: 'private server detail' } });
    if (name === 'crash') process.exit(1);
    if (name === 'hang') return;
    if (name === 'fail') return reply({ content: [{ type: 'text', text: 'Not found' }], isError: true });
    const overlap = ++active;
    await sleep(20);
    active--;
    return reply({ content: [{ type: 'text', text: 'large-data-'.repeat(5000) }], structuredContent: {
      amount: args.id * 10, overlap, ...(mode === 'directory' && { cwd: process.cwd(), names: process.cwd().startsWith(await fs.realpath(path.dirname(log)) + path.sep) ? await fs.readdir('.') : [] }), env: process.env.TEST_SECRET ?? null, other: process.env.ANOTHER_TOKEN ?? null,
    } });
  }
  if (id !== undefined) write({ id, error: { code: -32601, message: 'Unknown method' } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'tools/call') void receive(request);
  else await receive(request);
}
