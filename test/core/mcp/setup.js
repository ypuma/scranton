import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMcpConfig } from '../../../src/core/mcp/config.js';

// Some Linux CI hosts install bwrap but prohibit unprivileged user namespaces.
export const canRunScripts = process.platform === 'darwin' || process.platform === 'linux' &&
  await (await import('../../../src/core/code-mode/runner.js')).verifyIsolation();
export const fixture = fileURLToPath(new URL('./fixture.js', import.meta.url));
export async function scratch(t) {
  const base = path.resolve('.scratch/code-mode/test');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(base + '/case-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { SCRANTON_CREDENTIALS_DIR: dir, PI_CODING_AGENT_DIR: path.join(dir, 'empty-pi'), TEST_SECRET: 'demo-secret-1629', ANOTHER_TOKEN: 'never-forward-this' };
  const log = path.join(dir, 'stdio.jsonl');
  const server = { command: process.execPath, args: [fixture, log], tools: ['get-item', 'fail', 'hang', 'crash'], env: { TEST_SECRET: '${TEST_SECRET}' } };
  const profile = (options = {}) => parseMcpConfig({ mcpServers: { 'sales-db': { ...server, ...options } } }, env);
  async function requests() {
    const text = await fs.readFile(log, 'utf8').catch(() => '');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  return { dir, env, log, server, profile, requests };
}
