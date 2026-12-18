import { object } from '../credentials/store.js';

export const messageLimit = 4 * 1024 * 1024;
export const rpc = (method, params, id) => ({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params });
export const aborted = () => new Error('MCP request cancelled or timed out');

export const notSent = message => Object.assign(new Error(message), { notSent: true });

export function parsePacket(text) {
  let packet;
  try { packet = JSON.parse(text); } catch { throw new Error('Invalid MCP JSON'); }
  if (!object(packet) || packet.jsonrpc !== '2.0') throw new Error('Invalid MCP envelope');
  return packet;
}

export function unwrap(packet, id) {
  if (packet.id !== id || Object.hasOwn(packet, 'method')) throw new Error('Unexpected MCP response ID');
  if (object(packet.error) && Number.isSafeInteger(packet.error.code) && !Object.hasOwn(packet, 'result')) {
    const { code } = packet.error;
    throw Object.assign(new Error('MCP error ' + code), { rpcCode: code });
  }
  if (!object(packet.result) || Object.hasOwn(packet, 'error')) throw new Error('Invalid MCP result');
  return packet.result;
}

// Bound each record before decoding. A stream without a newline must not grow indefinitely.
export function readLines(limit, receive) {
  let chunks = [], length = 0;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  return chunk => {
    let start = 0;
    while (start < chunk.length) {
      const index = chunk.indexOf(10, start), end = index === -1 ? chunk.length : index;
      length += end - start;
      if (length > limit) throw new Error('Message size limit exceeded');
      chunks.push(chunk.subarray(start, end));
      if (index === -1) return;
      const line = utf8.decode(Buffer.concat(chunks, length)).replace(/\r$/, '');
      chunks = [];
      length = 0;
      receive(line);
      start = end + 1;
    }
  };
}

export function answerRequest({ id, method }) {
  if (!Number.isSafeInteger(id) && !(typeof id === 'string' && id.length <= 256)) throw new Error('Invalid MCP request ID');
  const response = method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not supported' } };
  return { jsonrpc: '2.0', id, ...response };
}
