import fs, { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { credentialsDirectory, object } from '../credentials/store.js';

// Freeze the launch environment before the CLI reads any workspace .env file.
const launchEnv = { ...process.env };
const fields = ['type', 'command', 'args', 'cwd', 'env', 'url', 'headers', 'description', 'enabled', 'tools', 'autoApprove', 'timeout', 'protocol'];
const invalid = message => { throw new Error('MCP configuration: ' + message); };
const plain = v => typeof v === 'string' && v.isWellFormed() && !v.includes('\0');
export const validToolName = name => plain(name) && /^[a-zA-Z0-9._/-]{1,128}$/.test(name);
export const identifier = name => name.replace(/[^A-Za-z0-9_]/g, '_');
export const mcpFile = (env = launchEnv) => path.join(credentialsDirectory({ env }), 'mcp.json');
export const headerKey = key => /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(key);

// Reserve the complete set before expansion, including disabled servers and fields
// following a missing variable. Ordinary paths must remain usable by project tools.
function variableNames(config) {
  const keys = new Set();
  for (const [, name] of JSON.stringify(config).matchAll(/\$\{([a-zA-Z_]\w*)\}/g)) {
    if (!/^(PATH|HOME|USERPROFILE|TMPDIR|TEMP|TMP|SystemRoot)$/i.test(name)) keys.add(name);
  }
  return keys;
}

function parseServer(name, spec, env) {
  const fail = why => invalid(name + ' — ' + why);
  if (!object(spec) || Object.keys(spec).some(k => !fields.includes(k))) fail('unknown server settings');
  const { enabled = true, description = '', timeout = 60, protocol = 'auto', tools, autoApprove = [] } = spec;
  if (typeof enabled !== 'boolean' || !plain(description) || description.length > 512) fail('invalid enabled or description');
  if (!Number.isFinite(timeout) || timeout < 0.1 || timeout > 300) fail('timeout must be 0.1–300 seconds');
  if (!['auto', 'modern', 'legacy'].includes(protocol)) fail('protocol must be auto, modern or legacy');
  for (const list of [tools ?? [], autoApprove]) {
    if (!Array.isArray(list) || !list.every(validToolName)) fail('use exact MCP tool names in tools and autoApprove');
  }
  if (tools === null || tools && autoApprove.some(tool => !tools.includes(tool))) fail('invalid tool selection');
  const base = { name, enabled, description, tools, autoApprove, timeoutMs: Math.ceil(timeout * 1000), protocol };
  const secrets = new Set();
  function expand(value) {
    if (!plain(value)) fail('expected a string');
    return value.replace(/\$\{([a-zA-Z_]\w*)\}/g, (_, key) => {
      if (!enabled || !Object.hasOwn(env, key) || !plain(env[key]) || !env[key]) {
        const issue = 'missing environment variable ' + key;
        throw Object.assign(new Error('MCP configuration: ' + name + ' — ' + issue), { issue, server: base });
      }
      if (env[key].length >= 4) secrets.add(env[key]);
      return env[key];
    });
  }
  function pairs(values = {}, http = false) {
    if (!object(values)) fail('invalid environment or headers');
    return Object.fromEntries(Object.entries(values).map(([key, raw]) => {
      const value = expand(raw);
      if (http ? !headerKey(key) || /^(mcp-|accept$|host$|content-|connection$|transfer-encoding$|origin$|proxy-)/i.test(key) ||
        /[^\t\x20-\x7e]/.test(value) : !/^[a-zA-Z_]\w*$/.test(key)) fail('invalid environment variable or reserved HTTP header');
      if (value.length >= 4 && (http || /AUTH|PASSWORD|COOKIE|KEY|SECRET|TOKEN/i.test(key))) {
        secrets.add(value);
        if (/^Bearer /i.test(value)) secrets.add(value.slice(7));
      }
      return [key, value];
    }));
  }
  if (Object.hasOwn(spec, 'url')) {
    if (['command', 'args', 'env', 'cwd'].some(k => Object.hasOwn(spec, k)) || ![undefined, 'http', 'streamable-http'].includes(spec.type)) fail('use either url or command');
    let url;
    const value = expand(spec.url);
    try { url = new URL(value); } catch { fail('invalid URL'); }
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.username || url.password || url.hash || !(url.protocol === 'https:' || local && url.protocol === 'http:')) fail('use HTTPS or loopback HTTP without embedded credentials');
    for (const value of url.searchParams.values()) if (value.length >= 4) secrets.add(value);
    return { ...base, type: 'http', url: url.href, headers: pairs(spec.headers, true), secrets: [...secrets] };
  }
  if (Object.hasOwn(spec, 'headers') || ![undefined, 'stdio'].includes(spec.type)) fail('expected stdio or HTTP');
  const command = expand(spec.command);
  if (!path.isAbsolute(command) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(command)) fail('use an absolute executable or a command on PATH');
  if (spec.args !== undefined && !Array.isArray(spec.args)) fail('args must be an array of strings');
  // A common filesystem server argument is ".". Never give it the drive
  // root, the launch directory or a project implicitly.
  let cwd, managed = false;
  if (spec.cwd === undefined) {
    const store = credentialsDirectory({ env });
    cwd = path.join(env.SCRANTON_CREDENTIALS_DIR ? store : path.dirname(store), 'mcp-work', name);
    managed = true;
  } else {
    cwd = expand(spec.cwd);
    if (!path.isAbsolute(cwd)) fail('cwd must be absolute');
  }
  const search = (env.PATH ?? '/usr/bin:/bin').split(path.delimiter).filter(p => path.isAbsolute(p));
  const childEnv = { PATH: search.join(path.delimiter), ...pairs(spec.env) };
  return { ...base, type: 'stdio', command, cwd, managed, args: (spec.args ?? []).map(expand), env: childEnv, secrets: [...secrets] };
}

export function parseMcpConfig(config, env = launchEnv, { deferMissing = false } = {}) {
  if (!object(config) || !object(config.mcpServers) || Object.keys(config).some(k => k !== 'mcpServers')) invalid('expected an mcpServers object');
  const names = new Set(), privateEnv = variableNames(config);
  const all = Object.entries(config.mcpServers).map(([name, spec]) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name) || name.includes('__')) invalid('invalid server name');
    const key = identifier(name).toLowerCase();
    if (key.includes('__') || key.endsWith('_') || names.has(key)) invalid('ambiguous server name ' + name);
    names.add(key);
    try { return parseServer(name, spec, env); }
    catch (error) {
      if (!error.issue || error.server.enabled && !deferMissing) throw error;
      return { ...error.server, type: Object.hasOwn(spec, 'url') ? 'http' : 'stdio',
        ...(error.server.enabled && { issue: error.issue }) };
    }
  });
  const enabled = all.filter(s => s.enabled);
  const servers = enabled.filter(s => !s.issue);
  if (enabled.length > 16) invalid('enable at most 16 servers');
  const fingerprint = createHash('sha256').update(JSON.stringify(servers)).digest('hex');
  return { servers, fingerprint, privateEnv, status: all.map(({ name, type, enabled, tools, autoApprove, issue }) => ({
    name, type, enabled, ...(issue && { issue }), tools: tools?.length ?? null, autoApprove: autoApprove.length,
  })) };
}

export function publicMcpStatus(profile) {
  return { servers: profile.status, enabled: profile.servers.length > 0 };
}

// The same private, bounded file check applies to management and synchronous
// child-environment filtering. No server starts or secrets are expanded here.
export function readMcpConfig(env = launchEnv) {
  const file = mcpFile(env);
  let handle;
  try {
    const parent = fs.lstatSync(path.dirname(file));
    if (!parent.isDirectory() || process.getuid && (parent.uid !== process.getuid() || (parent.mode & 0o022))) invalid('unsafe credentials directory');
    handle = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.size > 256 * 1024 || stat.nlink !== 1 ||
        process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))) invalid('expected a private, user-owned mcp.json');
    return JSON.parse(fs.readFileSync(handle, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { mcpServers: {} };
    invalid('cannot read personal mcp.json. Check the file, permissions and JSON syntax.');
  } finally { if (handle !== undefined) fs.closeSync(handle); }
}

let previousFile;
const reserved = new Set();
export function privateMcpNames() {
  // A desktop sidecar can outlive a settings edit. Remember old names until
  // restart too, since its launch environment can still contain those values.
  try {
    const stat = fs.lstatSync(mcpFile(), { throwIfNoEntry: false });
    if (stat) {
      const current = [stat.dev, stat.ino, stat.ctimeMs, stat.size].join('/');
      if (current !== previousFile) {
        for (const key of variableNames(readMcpConfig())) reserved.add(key);
        previousFile = current;
      }
    }
  } catch { /* Invalid personal settings cannot enable tools. */ }
  return reserved;
}

export function readMcpProfile(env = launchEnv) {
  return parseMcpConfig(readMcpConfig(env), env, { deferMissing: true });
}

export function codeModeRole(id, agent) {
  return ['dwight', 'pam'].includes(id) && agent?.kind !== 'gate' && (!agent?.toolsPinned || agent.tools.includes('codemode'));
}

export async function runMcpProfile(config, roles, extraEnv) {
  if (config.execution?.sandbox?.network === 'none' || config.execution?.simulated || config.scripted ||
      extraEnv.SCRANTON_FAKE_MODE === '1' || launchEnv.SCRANTON_FAKE_MODE === '1' ||
      (launchEnv.NODE_TEST_CONTEXT && !launchEnv.SCRANTON_CREDENTIALS_DIR) ||
      !roles.some(id => codeModeRole(id, config.agents[id]))) return;
  const profile = readMcpProfile();
  if (profile.status.some(s => s.enabled)) return profile;
}
