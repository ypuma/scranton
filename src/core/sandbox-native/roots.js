import os from 'node:os';
import path from 'node:path';
import { hasCredentialName } from './protected.js';

export const marker = '.scranton-sandbox-owned';
export const within = (parent, child) => { const relative = path.relative(parent, child); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };

export function credentialLocations({ platform = process.platform, home = os.homedir(), env = process.env, credentialsDir } = {}) {
  let own = credentialsDir ?? env.SCRANTON_CREDENTIALS_DIR;
  if (own?.startsWith('~' + path.sep) || own?.startsWith('~/')) own = path.join(home, own.slice(2));
  own ??= platform === 'win32' ? path.join(env.APPDATA ?? path.join(home, 'AppData/Roaming'), 'dev.scranton.desktop/credentials') : platform === 'darwin' ? path.join(home, 'Library/Application Support/dev.scranton.desktop/credentials') : path.join(env.XDG_DATA_HOME ?? path.join(home, '.local/share'), 'dev.scranton.desktop/credentials');
  return [...new Set([path.resolve(own), ...['.ssh', '.aws', '.config/gcloud', '.pi'].map((p) => path.join(home, p)), ...(platform === 'darwin' ? [path.join(home, 'Library/Keychains')] : [])])];
}

export function protection({ credentials, protectedRoots, extraRoots }) {
  const configured = [...new Set([...credentials, ...protectedRoots.filter(r => r.category === 'credentials').map(r => r.path)])];
  const state = [...new Set(protectedRoots.filter(r => r.category === 'scranton-state' && extraRoots.some(g => within(g.path, r.path) || within(r.path, g.path))).map(r => r.path))];
  const approved = extraRoots.filter(g => g.protected === 'credentials' && (configured.some(dir => within(dir, g.path)) || hasCredentialName(g.path)));
  const discovered = extraRoots.flatMap(g => g.shellMasks ?? []).map(mask => mask.path);
  return { state, approved, credentials: [...new Set([...configured, ...discovered])] };
}
