import { object } from '../credentials/store.js';
import { buildCatalog, cleanJson, prepareArguments } from './catalog.js';
import { stdioTransport } from './stdio.js';
import { httpTransport } from './http.js';
import { rpc, unwrap, aborted, notSent } from './wire.js';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const clientInfo = { name: 'scranton', version: '1' };
const metadata = {
  'io.modelcontextprotocol/protocolVersion': modernVersion,
  'io.modelcontextprotocol/clientInfo': clientInfo,
  'io.modelcontextprotocol/clientCapabilities': {},
};

function connect(server, lifetime) {
  let sequence = 0, version, dirty = true, instructions;
  const transport = (server.type === 'http' ? httpTransport : stdioTransport)(server, () => { dirty = true; });
  async function send(method, params, signal, extra, notify = false) {
    const modern = version === modernVersion;
    const packet = rpc(method, modern ? { ...params, _meta: metadata } : params, notify ? undefined : ++sequence);
    signal.throwIfAborted();
    const response = await transport.exchange(packet, { protocol: version, modern, signal, extra });
    if (!notify) return cleanJson(unwrap(response, packet.id), server.secrets);
  }
  async function negotiate(signal) {
    if (server.protocol !== 'legacy') {
      version = modernVersion;
      let discovery;
      try { discovery = await send('server/discover', {}, signal); }
      catch (error) {
        const recognized = [-32020, -32021, -32022].includes(error.rpcCode);
        if (server.protocol === 'modern' || signal.aborted || transport.expired() || recognized ||
            (server.type === 'http' && error.status !== 400 && error.rpcCode !== -32601)) throw error;
      }
      if (discovery) {
        if (!Array.isArray(discovery.supportedVersions) || !discovery.supportedVersions.includes(modernVersion)) throw new Error('Incompatible MCP protocol version');
        instructions = discovery.instructions;
        return;
      }
    }
    version = undefined;
    const info = await send('initialize', { protocolVersion: legacyVersions[0], capabilities: {}, clientInfo }, signal);
    if (!legacyVersions.includes(info.protocolVersion)) throw new Error('Incompatible MCP protocol version');
    version = info.protocolVersion;
    instructions = info.instructions;
    await send('notifications/initialized', {}, signal, undefined, true);
  }
  async function discover(signal) {
    dirty = false;
    const deadline = AbortSignal.any([signal, lifetime, AbortSignal.timeout(server.timeoutMs)]);
    if (!version) await negotiate(deadline);
    const seen = new Set(), list = [];
    let cursor, bytes = 0;
    do {
      const page = await send('tools/list', cursor ? { cursor } : {}, deadline);
      if (!Array.isArray(page.tools)) throw new Error('Invalid MCP tool list');
      bytes += Buffer.byteLength(JSON.stringify(page.tools));
      if (bytes > 2097152 || list.length + page.tools.length > 1024) throw new Error('MCP catalog limit exceeded');
      list.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || seen.has(cursor) || seen.size >= 32)) throw new Error('Invalid or repeated MCP cursor');
      seen.add(cursor);
    } while (cursor);
    return { ...buildCatalog(server, list, version === modernVersion),
      namespace: { name: server.name, description: server.description, ...(typeof instructions === 'string' && { instructions: instructions.slice(0, 4096) }) } };
  }
  function prepare({ spec, headers }, args) {
    prepareArguments(spec.inputSchema, args);
    const extra = headers?.(args);
    const automatic = server.autoApprove.includes(spec.tool);
    async function invoke(signal) {
      const deadline = AbortSignal.any([lifetime, ...(signal ? [signal] : []), AbortSignal.timeout(server.timeoutMs)]);
      if (dirty || transport.expired() || deadline.aborted) throw notSent('MCP session changed or cancelled before execution');
      const result = await send('tools/call', { name: spec.tool, arguments: args }, deadline, extra);
      if (!Array.isArray(result.content) || result.isError !== undefined && typeof result.isError !== 'boolean' ||
          result.structuredContent !== undefined && !object(result.structuredContent)) throw new Error('Invalid or unsupported MCP tool result');
      return result;
    }
    return { name: spec.name, server: spec.server, tool: spec.tool, automatic, invoke };
  }
  return { discover, prepare, changed: () => dirty || transport.expired(), expired: transport.expired, close: transport.close };
}

export function createMcpClient(profile) {
  const connections = new Map(), cache = new Map(), tools = new Map(), lifetime = new AbortController();
  let pending;
  async function load(signal) {
    const result = { tools: [], namespaces: [], errors: [] };
    const responses = await Promise.all(profile.servers.map(async server => {
      const old = cache.get(server);
      if (old?.client ? !old.client.changed() : old?.retryAt > Date.now()) return old;
      try {
        if (old?.client?.expired()) {
          await old.client.close();
          connections.delete(server);
        }
        if (!connections.has(server)) connections.set(server, connect(server, lifetime.signal));
        const client = connections.get(server);
        const data = { client, ...await client.discover(AbortSignal.any([signal, AbortSignal.timeout(10000)])) };
        cache.set(server, data);
        return data;
      } catch (error) {
        await connections.get(server)?.close();
        connections.delete(server);
        const reason = signal.aborted || error.name === 'TimeoutError' ? aborted().message : error.message;
        const failure = { errors: [server.name + ': ' + reason], retryAt: Date.now() + 30000 };
        if (!signal.aborted) cache.set(server, failure);
        return failure;
      }
    }));
    tools.clear();
    let bytes = 0;
    for (const { client, entries, namespace, errors } of responses) {
      result.errors.push(...errors);
      if (!entries) continue;
      result.namespaces.push(namespace);
      for (const entry of entries) {
        bytes += Buffer.byteLength(JSON.stringify(entry.spec));
        if (bytes > 4194304 || result.tools.length >= 2048) {
          result.errors.push(namespace.name + ': combined catalog limit reached');
          break;
        }
        result.tools.push(entry.spec);
        tools.set(entry.spec.name, { client, entry });
      }
    }
    return result;
  }
  async function discover(signal = lifetime.signal) {
    if (lifetime.signal.aborted || signal.aborted) throw aborted();
    pending ??= load(signal).finally(() => { pending = undefined; });
    return pending;
  }
  function prepare(name, args) {
    const item = tools.get(name);
    if (!item || item.client.changed() || lifetime.signal.aborted) throw new Error('Unknown or unavailable MCP tool');
    return item.client.prepare(item.entry, args);
  }
  async function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    await pending?.catch(() => {});
    await Promise.all([...connections.values()].map(item => item.close()));
    connections.clear();
    cache.clear();
    tools.clear();
  }
  return { discover, prepare, call: async (name, args, signal) => prepare(name, args).invoke(signal), close };
}
