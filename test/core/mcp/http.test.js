import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createMcpClient } from '../../../src/core/mcp/client.js';
import { parseMcpConfig } from '../../../src/core/mcp/config.js';

async function setup(t, respond, options = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let source = '';
    for await (const chunk of req) source += chunk;
    const packet = source ? JSON.parse(source) : {};
    requests.push({ ...packet, verb: req.method, headers: req.headers });
    const json = (result, extra = {}) => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result }));
    };
    respond(res, packet, json);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const client = createMcpClient(parseMcpConfig({ mcpServers: { shop: { url, headers: { Authorization: 'Bearer ${DEMO_TOKEN}' }, ...options } } }, { DEMO_TOKEN: 'offline-1234' }));
  t.after(async () => { await client.close(); server.closeAllConnections(); server.close(); });
  return { requests, client };
}
const tools = [{ name: 'price', inputSchema: { type: 'object', properties: { country: { type: 'string', 'x-mcp-header': 'Zone' } } } }];

test('modern HTTP sends request metadata and reads only the matching SSE result, even if split', async t => {
  const { requests, client } = await setup(t, (res, packet, json) => {
    if (packet.method === 'server/discover') return json({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
    if (packet.method === 'tools/list') return json({ tools });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
    res.write('event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' + packet.id + ',"res');
    res.write('ult":{"content":[{"type":"text","text":"€ offline-1234"}]}}\r\n\r\n');
  });
  await client.discover();
  assert.equal((await client.call('mcp__shop__price', { country: 'CH' })).content[0].text, '€ [redacted]');
  const { params, headers } = requests.at(-1);
  assert.equal(params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.equal(headers.authorization, 'Bearer offline-1234');
  assert.equal(headers['mcp-method'], 'tools/call');
  assert.equal(headers['mcp-protocol-version'], '2026-07-28');
  assert.equal(headers['mcp-name'], 'price');
  assert.equal(headers['mcp-param-zone'], 'CH');
});

test('legacy Streamable HTTP negotiates once, passes session ID, and ends the session', async t => {
  const { requests, client } = await setup(t, (res, packet, json) => {
    if (packet.method === 'server/discover') return res.writeHead(400).end('initialize first');
    if (packet.method === 'initialize') return json({ protocolVersion: '2025-11-25', capabilities: { tools: {} } }, { 'Mcp-Session-Id': 'one' });
    if (packet.method === 'tools/list') return json({ tools });
    if (packet.method === 'tools/call') return json({ content: [] });
    res.writeHead(202).end();
  });
  await client.discover();
  await client.call('mcp__shop__price', {});
  await client.close();
  assert.deepEqual(requests.map(r => r.method ?? r.verb), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE']);
  for (const { headers } of requests.slice(2)) {
    assert.equal(headers['mcp-session-id'], 'one');
    assert.equal(headers['mcp-protocol-version'], '2025-11-25');
  }
});

test('reject HTTP redirects and incompatible modern versions without forwarding credentials', async t => {
  for (const type of ['version', 'redirect', 'denied']) {
    const { client, requests } = await setup(t, (res, packet, json) => {
      if (type === 'redirect') return res.writeHead(307, { location: '/elsewhere' }).end();
      if (type === 'denied') return res.writeHead(403).end('offline-1234');
      json({ supportedVersions: ['2099-01-01'] });
    });
    const catalog = await client.discover();
    assert.equal(requests.length, 1);
    assert.equal(catalog.tools.length, 0);
    assert.doesNotMatch(catalog.errors[0], /offline-1234/);
    assert.match(catalog.errors[0], /version|307|403/i);
  }
});

test('an expired HTTP session is replaced on the next script without replaying the lost call', async t => {
  let session = 0;
  const { requests, client } = await setup(t, (res, packet, json) => {
    if (packet.method === 'initialize') return json({ protocolVersion: '2025-11-25', capabilities: { tools: {} } }, { 'Mcp-Session-Id': String(++session) });
    if (packet.method === 'tools/list') return json({ tools });
    if (packet.method === 'tools/call') return session === 1 ? res.writeHead(404).end() : json({ content: [] });
    res.writeHead(202).end();
  }, { protocol: 'legacy' });
  await client.discover();
  await assert.rejects(client.call('mcp__shop__price', {}), /404/);
  assert.equal(requests.filter(r => r.method === 'tools/call').length, 1);
  await client.discover();
  await client.call('mcp__shop__price', { country: 'CH' });
  assert.equal(session, 2);
  assert.deepEqual(requests.filter(r => r.method === 'tools/call').map(r => r.headers['mcp-session-id']), ['1', '2']);
});

test('legacy HTTP SSE handles ping and declines sampling without forwarding it to a model', async t => {
  const { requests, client } = await setup(t, (res, packet, json) => {
    if (packet.method === 'initialize') return json({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
    if (packet.method === 'tools/list') return json({ tools });
    if (packet.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [id, method] of [[501, 'ping'], [502, 'sampling/createMessage']]) {
        res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n\n');
      }
      return res.end('data: ' + JSON.stringify({ jsonrpc: '2.0', id: packet.id, result: { content: [] } }) + '\n\n');
    }
    res.writeHead(202).end();
  }, { protocol: 'legacy' });
  await client.discover();
  await client.call('mcp__shop__price', {});
  assert.deepEqual(requests.find(r => r.id === 501).result, {});
  assert.equal(requests.find(r => r.id === 502).error.code, -32601);
});

test('a failed discovery is cached briefly and server messages are kept private', async t => {
  const { client, requests } = await setup(t, res => res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
    jsonrpc: '2.0', id: 1, error: { code: -32022, message: 'private text', data: { supported: [] } },
  })));
  const catalog = await client.discover();
  assert.ok(catalog.errors.length);
  assert.doesNotMatch(catalog.errors.join(''), /private text/);
  await client.discover();
  assert.equal(requests.length, 1);
});

test('explicit HTTP authorization and rate-limit rejections differ from ambiguous service errors', async t => {
  let status = 401;
  const { requests, client } = await setup(t, (res, packet, json) => {
    if (packet.method === 'server/discover') return json({ supportedVersions: ['2026-07-28'] });
    if (packet.method === 'tools/list') return json({ tools });
    res.writeHead(status).end();
  });
  await client.discover();
  for (status of [401, 403, 429, 503]) {
    await assert.rejects(client.call('mcp__shop__price', {}), error => error.status === status && Boolean(error.rejected) === (status !== 503));
  }
  assert.equal(requests.filter(p => p.method === 'tools/call').length, 4);
});
