// Only the desktop can change trusted server definitions. Keep form inputs out of persisted settings.
import { stripBidi } from './format.js';

const clean = value => stripBidi(String(value ?? '')).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 300);

export function serverDefinition(type, target, extra = '') {
  target = target.trim();
  extra = extra.trim();
  if (!target) throw new Error('Enter a server definition.');
  if (type === 'http') {
    if (extra && !/^[a-zA-Z_]\w*$/.test(extra)) throw new Error('Enter an environment variable name. Keep the token in your personal .env file.');
    let url;
    try { url = new URL(target); } catch { throw new Error('Enter a full HTTPS URL or a loopback HTTP address.'); }
    if (url.username || url.password || !(url.protocol === 'https:' ||
        url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Use HTTPS or loopback HTTP without embedded credentials.');
    return { url: target, ...(extra && { headers: { Authorization: 'Bearer ${' + extra + '}' } }) };
  }
  if (type === 'stdio') {
    let args;
    try { args = JSON.parse(extra || '[]'); } catch {}
    if (!Array.isArray(args) || args.some(v => typeof v !== 'string')) throw new Error('Use a JSON array of strings for arguments.');
    return { command: target, args };
  }
  let value;
  try { value = JSON.parse(target); } catch {}
  if (!value || typeof value !== 'object' || (!value.command && !value.url)) throw new Error('Paste one server object containing command or url.');
  if (value.autoApprove !== undefined) throw new Error('Set automatic approvals separately in your personal mcp.json.');
  return value;
}

export function createMcpStore(tauri = globalThis.__TAURI__) {
  const invoke = tauri?.core?.invoke;
  if (typeof invoke !== 'function') return null;
  let snapshot = { busy: null, supported: null, error: '', servers: [], check: null };
  const listeners = new Set();
  function publish(patch) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }
  async function send(action, name, entry) {
    if (snapshot.busy) return false;
    publish({ busy: { action, name }, error: '', check: null });
    try {
      const result = await invoke('mcp_manage', { action, ...(name && { name }), ...(entry && { entry }) });
      if (result?.cancelled) return false;
      if (action === 'test') {
        publish({ check: { name, tools: result.tools.map(clean), errors: result.errors.map(clean) } });
      } else {
        const servers = result.servers.map(server => ({ name: clean(server.name), type: server.type === 'http' ? 'HTTP' : 'stdio',
          enabled: server.enabled === true, ...(server.issue && { issue: clean(server.issue) }), autoApprove: Number(server.autoApprove) || 0 }));
        publish({ supported: result.supported === true, servers });
      }
      return true;
    } catch (error) {
      publish({ error: typeof error === 'string' ? clean(error) : 'Could not reach Code Mode. Check your personal settings.' });
      return false;
    } finally { publish({ busy: null }); }
  }
  return {
    snapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh: () => send('list'),
    manage: (action, name) => ['test', 'enable', 'disable', 'remove'].includes(action) && send(action, name),
    add: (name, entry) => send('add', name, entry),
  };
}
