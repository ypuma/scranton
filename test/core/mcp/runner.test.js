import test from 'node:test';
import assert from 'node:assert/strict';
import { canRunScripts, scratch } from './setup.js';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { createScript, isolateCommand } from '../../../src/core/code-mode/runner.js';
import { catalogApi } from '../../../src/core/code-mode/api.js';
import { codeOptions, formatResult } from '../../../src/core/code-mode/options.js';

const isolated = (name, fn) => test(name, { skip: !canRunScripts }, fn);
const catalog = {
  namespaces: [{ name: 'sales-db', instructions: 'Query the catalog' }], errors: [],
  tools: [{ name: 'mcp__sales_db__get_item', description: 'Read one ledger entry.', tool: 'get-item', server: 'sales-db',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } }],
};
async function run(code, { values = [], reply, signal = AbortSignal.timeout(3000) } = {}) {
  const script = createScript({ code, values, catalog });
  try {
    let frame = await script.advance([], signal);
    while (frame.calls) frame = await script.advance(await reply(frame.calls), signal);
    return frame;
  } finally { await script.close(); }
}

test('Pi-style options are bounded and apply only on the first line', () => {
  const args = codeOptions({ code: '// @options: {"timeout_ms":8000,"max_output_tokens":30}\ntext(1)' });
  assert.equal(args.timeoutMs, 8000);
  assert.equal(args.maxOutputTokens, 30);
  for (const code of ['', ' ', 'text(1)\n// @options: {}', '// @options: {"time":200}\nreturn 1', '// @options: nope\nreturn 1']) {
    assert.throws(() => codeOptions({ code }));
  }
  assert.throws(() => codeOptions({ code: 'return 1', timeout_ms: -1 }));
  const result = formatResult({ output: 'start' + 'x'.repeat(8000) + 'end' }, args);
  assert.equal(result.details.truncated, true);
  assert.match(result.content, /start.*omitted.*end/s);
});

test('unsupported platforms have no direct execution fallback', () => {
  assert.throws(() => isolateCommand('win32'), /unavailable/);
  const mac = isolateCommand('darwin');
  assert.equal(mac.command, '/usr/bin/sandbox-exec');
  assert.match(mac.args.join('\n'), /\(deny default\)/);
  assert.equal(isolateCommand('linux').command, '/usr/bin/bwrap');
  assert.ok(isolateCommand('linux').args.includes('--unshare-all'));
});

isolated('discover MCP tools in the script and send only the selected summaries', async () => {
  const frame = await run(`
    text(ALL_TOOLS);
    text((await searchTools("ledger", {namespace:"sales-db"}))[0].name);
    text(await api("sales-db.get-item"));
    text((await describeNamespace("sales-db")).instructions);
    text((await describeTool("mcp__sales_db__get_item")).declaration);
    const results = await Promise.all([2,4].map(id => tools.mcp__sales_db__get_item({id})));
    const sum = results.reduce((n, r)=>n+r.structuredContent.amount,0);
    store("sum",sum);console.log("done",sum);return sum;`, {
    reply: calls => {
      assert.deepEqual(calls, [2, 4].map(id => ({ name: 'mcp__sales_db__get_item', args: { id } })));
      return calls.map(c => ({ result: { structuredContent: { amount: c.args.id * 10 }, content: [{ text: 'irrelevant' }] } }));
    },
  });
  assert.ifError(frame.error);
  assert.match(frame.output, /mcp__sales_db__get_item.*id: number.*Query the catalog.*done 60.*60/s);
  assert.doesNotMatch(frame.output, /irrelevant/);
  assert.equal((await run('return load("sum")', frame)).output, '60');
});

isolated('success, exit, failure, unawaited calls and store rollback are distinct', async () => {
  const ok = await run('store("x", {a:1}); text("first"); exit(); text("unreachable")');
  assert.equal(ok.output, 'first');
  assert.deepEqual((await run('store("x", undefined)', ok)).values, []);
  const fail = await run('store("x", 2);text("kept");throw Error("bad")', ok);
  assert.match(fail.error, /bad/);
  assert.equal(fail.output, 'kept');
  assert.equal(fail.values, undefined);
  assert.match((await run('store("x", "x".repeat(90000))')).error, /limit/i);
  assert.equal((await run('tools.mcp__sales_db__get_item({id:1});return "finished"')).output, 'finished');
  assert.match((await run('return {')).error, /syntax/i);
});

isolated('scripts see no host objects, node imports, network, timers, native tools or dynamic compilation', async () => {
  assert.equal((await run('return [typeof process,typeof require,typeof fetch,typeof setTimeout,typeof tools.bash,typeof Buffer,typeof WebAssembly].join(",")')).output, Array(7).fill('undefined').join(','));
  for (const code of ['return import("node:fs")', 'return Function("return process")()', 'return this.constructor.constructor("return process")()', 'return text.constructor("return process")()']) {
    assert.ok((await run(code)).error, code);
  }
  await assert.rejects(run('while(true){}', { signal: AbortSignal.timeout(100) }), /timed out|cancel/i);
  await assert.rejects(run('for(;;) await Promise.resolve()', { signal: AbortSignal.timeout(100) }), /timed out|cancel/i);
});

test('Mac OS policy alone denies a project read, a write and a loopback connection',
  { skip: process.platform !== 'darwin', timeout: 15000 }, checkBoundary);
test('Linux Code Mode isolates the project directory and the parent loopback listener without Node permissions',
  { skip: process.platform !== 'linux' || (!canRunScripts && process.env.SCRANTON_REQUIRE_POSIX_SANDBOX !== '1'),
    timeout: 15000 }, checkBoundary);

async function checkBoundary(t) {
  assert.ok(canRunScripts, 'Code Mode isolation is required for this check');
  const { dir } = await scratch(t);
  const input = path.join(dir, 'input'), output = path.join(dir, 'output');
  fs.writeFileSync(input, 'visible');
  let connections = 0;
  const server = net.createServer(socket => {
    connections++;
    socket.end();
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: AbortSignal.timeout(2000) });
  const port = String(server.address().port);

  // Both children run plain Node, without the script realm or --permission.
  const code = `
    const fs = require('node:fs');
    const [input, output, port] = process.argv.slice(1);
    const result = {};
    try { result.read = fs.readFileSync(input, 'utf8'); } catch (e) { result.read = e.code; }
    try { fs.writeFileSync(output, 'written'); result.write = 'ok'; } catch (e) { result.write = e.code; }
    const socket = require('node:net').connect(Number(port), '127.0.0.1');
    socket.setTimeout(2000, () => process.exit(2));
    socket.once('connect', () => { result.connect = 'ok'; });
    socket.once('error', e => { result.connect ??= e.code; });
    socket.once('close', () => console.log(JSON.stringify(result)));
  `;
  async function probe({ command, args }) {
    const { stdout } = await promisify(execFile)(command, [...args, '-e', code, input, output, port],
      { cwd: '/', env: {}, timeout: 5000, killSignal: 'SIGKILL' });
    return JSON.parse(stdout);
  }

  assert.deepEqual(await probe({ command: process.execPath, args: [] }),
    { read: 'visible', write: 'ok', connect: 'ok' });
  assert.equal(fs.readFileSync(output, 'utf8'), 'written');
  assert.equal(connections, 1);
  fs.unlinkSync(output);

  const denied = await probe(isolateCommand());
  if (process.platform === 'darwin') {
    assert.deepEqual(denied, { read: 'EPERM', write: 'EPERM', connect: 'EPERM' });
  } else {
    assert.equal(denied.read, 'ENOENT');
    assert.equal(denied.write, 'ENOENT');
    assert.match(denied.connect, /^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EPERM|EACCES)$/);
  }
  assert.equal(fs.existsSync(output), false);
  assert.equal(connections, 1);
}

test('tool search ranks rare terms, recognizes camel case, server descriptions and exact namespaces', () => {
  const sources = [
    { name: 'store-front', description: 'Merchandise catalog' },
    { name: 'storefront', description: 'Logistics' },
  ];
  const entries = [
    ['store-front', 'getItem', 'Search one product'], ['store-front', 'search', 'Search many products'],
    ['storefront', 'search', 'Search shipments for a container'], ['storefront', 'inspect', 'Inventory'],
  ].map(([server, tool, description]) => ({ name: 'mcp__' + server.replace('-', '_') + '__' + tool,
    server, tool, description, inputSchema: { type: 'object' } }));
  const { searchTools, describeNamespace, tools, api } = catalogApi({ tools: entries, namespaces: sources, errors: [] }, name => name);
  assert.equal(searchTools('search container')[0].name, entries[2].name);
  assert.equal(searchTools('merchandise item')[0].name, entries[0].name);
  assert.deepEqual(searchTools('logistics', { namespace: 'store-front' }), []);
  assert.equal(describeNamespace('mcp__storefront').tools.length, 2);
  assert.equal(describeNamespace('store-front').tools[1].name, entries[1].name);
  assert.match(api({ namespace: 'store-front' }), /Merchandise/);
  assert.doesNotMatch(api({ namespace: 'store-front' }), /shipments/);
  assert.equal(tools.MCP__STORE_FRONT__GET_ITEM(), entries[0].name);
  assert.equal(tools.mcp__store__front__search, undefined);
});

isolated('memory-hungry binary constructors are unavailable in the JSON script realm', async () => {
  const result = await run('return [typeof ArrayBuffer, typeof SharedArrayBuffer, typeof Uint8Array, typeof DataView].join(",")');
  assert.equal(result.output, 'undefined,undefined,undefined,undefined');
});
