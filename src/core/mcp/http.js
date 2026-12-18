import { aborted, parsePacket, messageLimit, answerRequest, notSent } from './wire.js';
import { headerKey } from './config.js';

const headerValue = value => /^[\x20-\x7e]+$/.test(value) && value === value.trim() && !value.startsWith('=?base64?')
  ? value : '=?base64?' + Buffer.from(value).toString('base64') + '?=';

export function parameterHeaders(schema) {
  const fields = new Map();
  function visit(value, path) {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, 'x-mcp-header')) {
      const field = value['x-mcp-header'];
      if (!path?.length || typeof field !== 'string' || !headerKey(field) || fields.has(field.toLowerCase()) ||
          !['integer', 'boolean', 'string'].includes(value.type)) throw new Error('Invalid MCP parameter header');
      fields.set(field.toLowerCase(), { path, type: value.type });
    }
    for (const [k, item] of Object.entries(value)) {
      if (k === 'properties' && path && value.type === 'object' && item && typeof item === 'object') {
        for (const [key, child] of Object.entries(item)) visit(child, [...path, key]);
      } else visit(item, null);
    }
  }
  visit(schema, []);
  return args => {
    const headers = {};
    for (const [key, { path, type }] of fields) {
      let value = args;
      for (const part of path) value = value && Object.hasOwn(value, part) ? value[part] : undefined;
      if (value === undefined) continue;
      if (type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== type) throw new Error('Invalid MCP header argument');
      headers['Mcp-Param-' + key] = headerValue(String(value));
    }
    return headers;
  };
}

async function body(response, sse, id, answer) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, requests = 0, text = '', data = [];
  if (!response.body) throw new Error('MCP server sent no response');
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > messageLimit) throw new Error('MCP response size limit exceeded');
    text += decoder.decode(chunk, { stream: true });
    if (!sse) continue;
    let end;
    while ((end = text.indexOf('\n')) !== -1) {
      const line = text.slice(0, end).replace(/\r$/, '');
      text = text.slice(end + 1);
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      if (line || !data.length) continue;
      const raw = data.join('\n');
      data = [];
      if (!raw) continue;
      const packet = parsePacket(raw);
      if (packet.id === id && !packet.method) return packet;
      if (typeof packet.method === 'string' && packet.id !== undefined && answer && ++requests <= 8) {
        await answer(answerRequest(packet));
        continue;
      }
      if (packet.id !== undefined) throw new Error('Unexpected MCP SSE response ID');
    }
  }
  if (sse) throw new Error('MCP event stream ended without a result');
  return parsePacket(text + decoder.decode());
}

export function httpTransport(server) {
  let session, version, expired = false;
  const headers = () => ({
    ...server.headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    ...(version && { 'MCP-Protocol-Version': version }), ...(session && { 'Mcp-Session-Id': session }),
  });

  async function exchange(packet, { signal, protocol, modern, extra }) {
    version = protocol;
    const metadata = modern ? { 'Mcp-Method': packet.method, ...(packet.method === 'tools/call' && {
      'Mcp-Name': headerValue(packet.params.name), ...extra,
    }) } : {};
    let response;
    try {
      response = await fetch(server.url, { method: 'POST', redirect: 'manual', signal,
        headers: { ...headers(), ...metadata }, body: JSON.stringify(packet) });
    } catch (error) {
      if (['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code))
        throw notSent('Could not connect to MCP server');
      throw signal.aborted ? aborted() : new Error('MCP HTTP connection failed');
    }
    const { status } = response;
    try {
      if ((packet.id === undefined || !packet.method) && response.ok) return;
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok) {
        if (status === 404 && session) { session = undefined; expired = true; }
        const error = Object.assign(new Error('MCP HTTP ' + status), { status, rejected: [401, 403, 429].includes(status) });
        if (status === 400 && type === 'application/json') {
          try {
            const reply = await body(response, false, packet.id);
            if (reply.id === packet.id && !Object.hasOwn(reply, 'result') && Number.isSafeInteger(reply.error?.code)) error.rpcCode = reply.error.code;
          } catch {}
        }
        throw error;
      }
      if (!['application/json', 'text/event-stream'].includes(type)) throw new Error('Unsupported MCP content type');
      const result = await body(response, type === 'text/event-stream', packet.id, modern ? null :
        reply => exchange(reply, { signal, protocol, modern }));
      if (packet.method === 'initialize' && !result.error) {
        session = response.headers.get('mcp-session-id');
        if (session !== null && !/^[!-~]{1,2048}$/.test(session)) throw new Error('Invalid MCP session');
      }
      return result;
    } catch (error) {
      if (signal.aborted) throw aborted();
      if (error instanceof TypeError) throw new Error('Could not read MCP response');
      throw error;
    } finally { await response.body?.cancel().catch(() => {}); }
  }

  async function close() {
    if (!session) return;
    const request = { method: 'DELETE', headers: headers(), redirect: 'manual', signal: AbortSignal.timeout(1000) };
    session = undefined;
    try {
      const response = await fetch(server.url, request);
      await response.body?.cancel();
    } catch { /* Session termination is optional on legacy servers. */ }
  }
  return { exchange, close, expired: () => expired };
}
