import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseMcpConfig, readMcpProfile, publicMcpStatus } from '../../../src/core/mcp/config.js';
import { createMcpClient } from '../../../src/core/mcp/client.js';
import { scratch } from './setup.js';

test('only personal MCP settings can grant access, profiles expose no secrets or launch arguments', async t => {
  const { dir, env, server, profile } = await scratch(t);
  await fs.writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { repo: server } }));
  assert.equal((await readMcpProfile(env)).servers.length, 0);
  await fs.writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { 'sales-db': server, off: { ...server, enabled: false } } }), { mode: 0o600 });
  const config = await readMcpProfile(env);
  assert.deepEqual(config.servers.map(s => s.name), ['sales-db']);
  assert.equal(config.fingerprint, profile().fingerprint);
  assert.notEqual(config.fingerprint, profile({ autoApprove: ['get-item'] }).fingerprint);
  assert.notEqual(config.fingerprint, (await readMcpProfile({ ...env, TEST_SECRET: 'changed' })).fingerprint);
  assert.doesNotMatch(JSON.stringify(publicMcpStatus(config)), /1629|TEST_SECRET|fixture\.js|stdio\.jsonl/);
});

test('reject unsafe or ambiguous profiles before launching any server', async t => {
  const { env, server } = await scratch(t);
  for (const bad of [
    { url: 'http://example.org/' }, { url: 'https://name:secret@example.org/' },
    { url: 'https://example.org', headers: { 'Mcp-Method': 'get' } },
    { url: 'https://example.org', command: 'my-server' }, { command: './project-controlled' },
    { command: 'npx', args: 'a shell command' }, { ...server, env: { A: '${UNKNOWN_VAR}' } },
    { ...server, autoApprove: ['*'] }, { ...server, tools: 'bad' }, { ...server, enabled: 'true' },
  ]) assert.throws(() => parseMcpConfig({ mcpServers: { ledger: bad } }, env), /MCP/);
  assert.throws(() => parseMcpConfig({ mcpServers: { 'a._b': server, a: server } }, env), /ambiguous/i);
  assert.throws(() => parseMcpConfig({ mcpServers: { 'a-b': server, a_b: server } }, env), /ambiguous/i);
});

for (const mode of ['modern', 'legacy']) test('stdio ' + mode + ' uses lazy paginated discovery, exact names and filtered structured responses', async t => {
  const { server, requests, profile } = await scratch(t);
  const client = createMcpClient(profile({ args: [...server.args, mode] }));
  t.after(() => client.close());
  assert.deepEqual(await requests(), []);
  const catalog = await client.discover();
  assert.deepEqual(catalog.tools.map(tool => tool.name), ['mcp__sales_db__get_item', 'mcp__sales_db__fail', 'mcp__sales_db__hang', 'mcp__sales_db__crash']);
  await client.discover();
  const result = await client.call('mcp__sales_db__get_item', { id: 8 });
  assert.equal(result.structuredContent.amount, 80);
  assert.equal(result.structuredContent.env, '[redacted]');
  assert.equal(result.structuredContent.other, null);
  assert.equal((await client.call('mcp__sales_db__fail', {})).isError, true);
  await assert.rejects(client.call('mcp__sales_db__disabled', {}), /unknown|unavailable/i);
  await assert.rejects(client.call('mcp__sales_db__get_item', {}), /id/);
  const wire = await requests();
  assert.deepEqual(wire.map(r => r.method), ['server/discover', ...(mode === 'legacy' ? ['initialize', 'notifications/initialized'] : []), 'tools/list', 'tools/list', 'tools/call', 'tools/call']);
  assert.equal(wire.at(-2).params.name, 'get-item');
  assert.equal(wire.at(-2).params._meta?.['io.modelcontextprotocol/protocolVersion'], mode === 'modern' ? '2026-07-28' : undefined);
});

test('a repeating list cursor is bounded and does not hide a healthy server', async t => {
  const { env, server, requests } = await scratch(t);
  const client = createMcpClient(parseMcpConfig({ mcpServers: { broken: { ...server, args: [...server.args, 'bad'] }, good: server } }, env));
  t.after(() => client.close());
  const catalog = await client.discover();
  assert.equal(catalog.tools.length, 4);
  assert.match(catalog.errors[0], /broken.*cursor/i);
  assert.ok((await requests()).length < 15);
});

test('unknown, disabled and normalized collisions are dropped before approval', async t => {
  const { buildCatalog } = await import('../../../src/core/mcp/catalog.js');
  const records = ['a-b', 'a_b', 'other', 'OTHER', 'working', 'unsafe name'].map(name => ({ name, inputSchema: { type: 'object' } }));
  const result = buildCatalog({ name: 'local', type: 'stdio' }, records, true);
  assert.deepEqual(result.entries.map(e => e.spec.tool), ['working']);
  assert.ok(result.errors.length >= 2);
});

test('only the Assistant and Developer can see personal tools and pinned restrictions still apply', async () => {
  const { codeModeRole, runMcpProfile } = await import('../../../src/core/mcp/config.js');
  for (const id of ['pam', 'dwight']) {
    assert.equal(codeModeRole(id, {}), true);
    assert.equal(codeModeRole(id, { toolsPinned: true, tools: ['read'] }), false);
  }
  for (const id of ['michael', 'oscar', 'angela', 'hank', 'newgate']) assert.equal(codeModeRole(id, { tools: ['codemode'] }), false);
  for (const config of [{ execution: { simulated: true } }, { execution: { sandbox: { network: 'none' } } }, { scripted: {} }]) {
    assert.equal(await runMcpProfile(config, ['dwight'], {}), undefined);
  }
});

test('ordinary tool environments exclude MCP secrets including custom names', async t => {
  const { childEnv } = await import('../../../src/core/tools/environment.js');
  const { env } = await scratch(t);
  const source = { DEPT_PASS: 'private', MCP_SESSION: 'private', COLOR: 'dark', PATH: '/bin' };
  const profile = parseMcpConfig({ mcpServers: { office: {
    url: 'https://office.example', headers: { Authorization: 'Bearer ${DEPT_PASS}' } },
  } }, { ...env, ...source });
  assert.deepEqual(childEnv(source, { reserved: profile.privateEnv }), { COLOR: 'dark', PATH: '/bin' });
});

test('abort before dispatch is a known skip and no stdio request is sent', async t => {
  const { profile, requests } = await scratch(t);
  const client = createMcpClient(profile());
  t.after(() => client.close());
  await client.discover();
  const action = client.prepare('mcp__sales_db__get_item', { id: 2 });
  await assert.rejects(action.invoke(AbortSignal.abort()), { notSent: true });
  assert.equal((await requests()).filter(p => p.method === 'tools/call').length, 0);
});

test('relative server paths start in a private empty folder and explicit cwd is honored', async t => {
  const { dir, server, profile } = await scratch(t);
  const ops = { args: [...server.args, 'directory'] };
  const pathFor = async options => {
    const client = createMcpClient(profile({ ...ops, ...options }));
    try {
      await client.discover();
      const { structuredContent } = await client.call('mcp__sales_db__get_item', { id: 1 });
      return structuredContent;
    } finally { await client.close(); }
  };
  const { cwd, names } = await pathFor({});
  assert.notEqual(cwd, path.parse(cwd).root);
  assert.ok(cwd.startsWith(await fs.realpath(dir) + path.sep));
  assert.deepEqual(names, []);
  const custom = path.join(dir, 'trusted');
  await fs.mkdir(custom);
  await fs.writeFile(path.join(custom, 'only-this'), 'sample');
  const second = await pathFor({ cwd: custom });
  assert.equal(second.cwd, await fs.realpath(custom));
  assert.deepEqual(second.names, ['only-this']);
});
