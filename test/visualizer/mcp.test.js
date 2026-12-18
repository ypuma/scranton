import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpStore, serverDefinition } from '../../visualizer/public/js/mcp-store.js';
import { callView, parseApprovals, approvalKey } from '../../visualizer/public/js/approvals.js';
import { toolActivity } from '../../visualizer/public/js/tool-activity.js';

test('only the desktop can manage personal MCP servers, with no free-form command bridge', async () => {
  assert.equal(createMcpStore(null), null);
  const calls = [];
  const store = createMcpStore({ core: { async invoke(command, args) {
    calls.push([command, args]);
    if (args.action === 'test') return { tools: ['mcp__office__issues'], errors: [] };
    if (args.action === 'remove') return { cancelled: true };
    return { supported: true, servers: args.action === 'list' ? [] : [{ name: 'office', enabled: true, type: 'http', autoApprove: 0 }] };
  } } });
  await store.refresh();
  assert.equal(store.snapshot().servers.length, 0);
  assert.equal(await store.add('office', { url: 'https://office.example/mcp' }), true);
  assert.equal(store.snapshot().servers.length, 1);
  assert.doesNotMatch(JSON.stringify(store.snapshot()), /office\.example/);
  await store.manage('test', 'office');
  assert.deepEqual(store.snapshot().check.tools, ['mcp__office__issues']);
  await store.manage('remove', 'office');
  assert.equal(store.snapshot().servers.length, 1);
  assert.ok(calls.every(([name]) => name === 'mcp_manage'));
  assert.deepEqual(calls.map(([, { action }]) => action), ['list', 'add', 'test', 'remove']);
});

test('server definitions support HTTP, stdio without shell interpretation, or a single JSON record', () => {
  assert.deepEqual(serverDefinition('http', ' https://example.com/mcp ', 'EXAMPLE_TOKEN'), {
    url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' },
  });
  assert.deepEqual(serverDefinition('stdio', '/bin/example', '["--name", "a b"]'), { command: '/bin/example', args: ['--name', 'a b'] });
  assert.deepEqual(serverDefinition('json', '{"command":"test","tools":["one"]}'), { command: 'test', tools: ['one'] });
  for (const fields of [['json', '{}'], ['json', '{"command":"abc","autoApprove":["one"]}'], ['stdio', 'foo', 'not-an-array'], ['http', 'https://example.com/', 'secret!']]) {
    assert.throws(() => serverDefinition(...fields));
  }
});

test('pending MCP calls preserve exact identity, show real server names and render JSON arguments as data', () => {
  const request = { workflowId: 'w', callId: 'i', step: 'tool:3:0:mcp:1', args: { path: '/also-data', title: '<details>' },
    tool: 'mcp__shop_a__new_item', mcp: { parent: 'a', server: 'shop-a', tool: 'new-item' } };
  const [item] = parseApprovals({ approvals: [request] });
  assert.equal(approvalKey(item), approvalKey(request));
  assert.deepEqual(callView(item), { title: 'shop-a · new-item', label: 'MCP arguments', text: JSON.stringify(item.args, null, 2) });
  const { rows } = toolActivity([{ type: 'agent_tool', runId: 'r', seq: 1, agent: 'pam', tool: request.tool, detail: 'shop-a · new-item' }], {}, true);
  assert.equal(rows[0].name, 'MCP');
  assert.equal(rows[0].detail, 'shop-a · new-item');
});

test('MCP settings identify missing variables on individual servers without displaying headers', async () => {
  const issue = 'missing environment variable LEDGER_TOKEN';
  const store = createMcpStore({ core: { invoke: async () => ({ supported: true, servers: [
    { name: 'ledger', type: 'http', enabled: true, issue, headers: { Authorization: 'private' } },
  ] }) } });
  await store.refresh();
  assert.equal(store.snapshot().servers[0].issue, issue);
  assert.doesNotMatch(JSON.stringify(store.snapshot()), /private/);
});

test('a later MCP approval can carry an earlier unknown outcome warning', () => {
  const [item] = parseApprovals({ approvals: [{ workflowId: 'w', callId: 'next', step: 'tool:4:0:mcp:0',
    tool: 'mcp__office__reserve', mcp: { server: 'office', tool: 'reserve', priorUnknown: true } }] });
  assert.equal(item.mcp.priorUnknown, true);
});
