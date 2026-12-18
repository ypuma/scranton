import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { object } from '../credentials/store.js';
import { verifyIsolation } from '../code-mode/runner.js';
import { mcpFile, parseMcpConfig, publicMcpStatus, readMcpConfig, readMcpProfile } from './config.js';
import { createMcpClient } from './client.js';

const usage = message => { throw Object.assign(new Error(message), { status: 400 }); };

async function readEntry(stdin) {
  if (stdin.isTTY) usage('Pipe one MCP server definition as JSON to stdin.');
  const chunks = [];
  let length = 0;
  for await (const chunk of stdin) {
    length += Buffer.byteLength(chunk);
    if (length > 256 * 1024) usage('MCP server definition is too large');
    chunks.push(Buffer.from(chunk));
  }
  try {
    const entry = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (object(entry)) return entry;
  } catch {}
  usage('Expected one JSON server definition on stdin');
}

async function change(action, name, entry, env) {
  const file = mcpFile(env);
  const lock = file + '.lock', tmp = file + '.' + randomUUID();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const held = await fs.open(lock, 'wx', 0o600).catch(error => usage(error.code === 'EEXIST'
    ? 'MCP configuration is locked. Check for an active settings change before removing mcp.json.lock beside the file shown by scranton mcp path.'
    : 'Cannot open the personal MCP settings directory.'));
  try {
    const config = readMcpConfig(env);
    if (!object(config.mcpServers)) usage('Expected an mcpServers object');
    const servers = config.mcpServers, exists = Object.hasOwn(servers, name);
    if (action === 'add') {
      if (exists) usage('MCP server already exists');
      Object.defineProperty(servers, name, { value: entry, enumerable: true });
    } else {
      if (!exists) usage('Unknown MCP server');
      if (action === 'remove') delete servers[name];
      else servers[name].enabled = action === 'enable';
    }
    const profile = parseMcpConfig(config, env, { deferMissing: true });
    const issue = profile.status.find(server => server.name === name)?.issue;
    if (issue) usage('MCP configuration: ' + name + ' — ' + issue);
    const json = JSON.stringify(config, null, 2) + '\n';
    if (Buffer.byteLength(json) > 256 * 1024) usage('MCP configuration is too large');
    await fs.writeFile(tmp, json, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
    return profile;
  } finally {
    await held.close();
    await fs.unlink(tmp).catch(() => {});
    await fs.unlink(lock);
  }
}

export async function testMcp(profile, name, signal = AbortSignal.timeout(30000)) {
  const servers = profile.servers.filter(s => !name || s.name === name);
  const errors = profile.status.filter(s => s.issue && (!name || s.name === name)).map(s => s.name + ': ' + s.issue);
  if (!servers.length && errors.length) return { tools: [], errors };
  if (!servers.length) usage(name ? 'Unknown or disabled MCP server' : 'No enabled MCP servers');
  if (!await verifyIsolation()) usage('Code Mode isolation failed');
  const client = createMcpClient({ servers });
  try {
    const catalog = await client.discover(signal);
    return { tools: catalog.tools.map(t => t.name), errors: [...errors, ...catalog.errors] };
  } finally { await client.close(); }
}

export async function mcpCommand(args, { env, stdin, stdout, values }) {
  const [action = 'list', name] = args;
  const mutate = ['add', 'remove', 'enable', 'disable'].includes(action);
  if (Object.keys(values).some(key => key !== 'json') || args.length > 2 ||
      (mutate ? !name : action !== 'test' && (name || !['list', 'path'].includes(action)))) usage('See scranton help mcp');
  const write = (value, text) => stdout.write((values.json ? JSON.stringify(value) : text) + '\n');
  try {
    if (action === 'path') {
      write({ file: mcpFile(env) }, mcpFile(env));
      return 0;
    }
    const profile = mutate ? await change(action, name, action === 'add' ? await readEntry(stdin) : undefined, env) : readMcpProfile(env);
    if (action === 'test') {
      const result = await testMcp(profile, name);
      write(result, ['Code Mode · ' + result.tools.length + ' MCP tools', ...result.tools, ...result.errors].join('\n'));
      return result.errors.length ? 1 : 0;
    }
    const status = { ...publicMcpStatus(profile), supported: await verifyIsolation() };
    const lines = status.servers.map(s => [s.name, s.type, s.issue ?? (s.enabled ? 'enabled' : 'disabled'), s.autoApprove ? s.autoApprove + ' auto-approved' : 'ask each time'].join(' · '));
    write(status, [...(status.supported ? [] : ['Code Mode isolation unavailable']), ...lines].join('\n') || 'No MCP servers. See scranton help mcp.');
    return 0;
  } catch (error) {
    if (error.status) throw error;
    if (/^(MCP configuration:|Code Mode )/.test(error.message)) usage(error.message);
    usage('MCP operation failed. Check your personal settings and server.');
  }
}
