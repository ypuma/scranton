import { object } from '../credentials/store.js';
import { maskValues } from '../diagnostic-secrets.js';
import { identifier, validToolName } from './config.js';
import { parameterHeaders } from './http.js';

export function cleanJson(value, secrets, depth = 0) {
  if (depth > 48) throw new Error('MCP nesting limit exceeded');
  if (typeof value === 'string') return maskValues(value, secrets);
  if (Array.isArray(value)) return value.map(item => cleanJson(item, secrets, depth + 1));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [maskValues(k, secrets), cleanJson(v, secrets, depth + 1)]));
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid MCP number');
  return value;
}

// Reject obvious mistakes before asking the operator. Servers remain authoritative for full JSON Schema.
function check(schema, value, path, depth) {
  if (depth > 32) throw new Error('MCP argument nesting limit exceeded');
  if (!object(schema)) return;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type && !types.includes(type) && !(types.includes('integer') && Number.isSafeInteger(value))) throw new Error('Wrong type at ' + path);
  if (Array.isArray(schema.enum) && !['object', 'array'].includes(type) && !schema.enum.includes(value)) throw new Error('Invalid choice at ' + path);
  if (type === 'number' && (value < schema.minimum || value > schema.maximum)) throw new Error('Out of range at ' + path);
  if (type === 'string' && ([...value].length < schema.minLength || [...value].length > schema.maxLength)) throw new Error('Invalid length at ' + path);
  if (type === 'array') value.forEach((v, i) => check(schema.items, v, path + '[' + i + ']', depth + 1));
  if (type !== 'object') return;
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw new Error('Missing ' + path + '.' + key);
  }
  for (const [k, item] of Object.entries(value)) {
    if (object(schema.properties) && Object.hasOwn(schema.properties, k)) check(schema.properties[k], item, path + '.' + k, depth + 1);
    else if (schema.additionalProperties === false && !schema.patternProperties) throw new Error('Unknown argument at ' + path + '.' + k);
  }
}

export function prepareArguments(schema, args) {
  if (!object(args) || Buffer.byteLength(JSON.stringify(args)) > 65536) throw new Error('Expected an MCP argument object of at most 64 KiB');
  check(schema, args, 'arguments', 0);
}

export function buildCatalog(server, definitions, modern) {
  const available = new Map(), ambiguous = new Set(), errors = [];
  for (const definition of definitions) {
    const { name: tool, inputSchema, outputSchema, description } = definition ?? {};
    if (server.tools && !server.tools.includes(tool)) continue;
    if (!validToolName(tool) || inputSchema?.type !== 'object') {
      errors.push(server.name + ' omitted an invalid tool');
      continue;
    }
    const name = 'mcp__' + identifier(server.name) + '__' + identifier(tool);
    const key = name.toLowerCase();
    if (available.has(key) || ambiguous.has(key)) {
      available.delete(key);
      ambiguous.add(key);
      errors.push(server.name + ' omitted ambiguous tool ' + name);
      continue;
    }
    let headers;
    try { if (modern && server.type === 'http') headers = parameterHeaders(inputSchema); }
    catch {
      errors.push(server.name + ' omitted invalid header schema for ' + name);
      continue;
    }
    const spec = { name, server: server.name, tool, inputSchema, ...(object(outputSchema) && { outputSchema }),
      description: typeof description === 'string' ? description.slice(0, 4096) : '' };
    available.set(key, { spec, headers });
  }
  return { entries: [...available.values()], errors: errors.slice(0, 12) };
}
