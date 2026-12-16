import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PACKAGE_ROOT, windowsBashAvailable } from './config.js';
import { styler } from './log.js';
import { activeRoles, ROLE_NAMES } from './workflow.js';
import { resolvePrompt } from './prompts.js';
import { createAuthService } from './auth.js';
import { available } from './sandbox-native/index.js';
import { selectModel } from './agent/model.js';
import { checkSandbox } from './sandbox.js';

export function satisfiesMin(version, range) {
  const min = /^>=\s*(\d+)\.(\d+)\.(\d+)/.exec(String(range ?? ''));
  if (!min) return true;
  const have = String(version).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== Number(min[i + 1])) return (have[i] ?? 0) > Number(min[i + 1]);
  }
  return true;
}
function onPath(command, env, platform) {
  const value = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  return value.split(platform === 'win32' ? ';' : ':').filter(Boolean).some((dir) =>
    (platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']).some((suffix) => {
      try { const file = path.join(dir.replace(/^"|"$/g, ''), command + suffix); return fs.statSync(file).isFile() && (platform === 'win32' || (fs.accessSync(file, fs.constants.X_OK), true)); } catch { return false; }
    }));
}
export const LOGIN_HINT = [
  '  scranton login claude                 Claude Pro/Max subscription',
  '  scranton login chatgpt                ChatGPT Plus/Pro subscription',
  '  scranton login gemini                 Gemini API key',
  '  scranton login <provider> --api-key   Any supported provider with an API key',
].join('\n');

/** Roles that use Automatic model selection while no supported account is signed in. */
export async function rolesWithoutModel({ config, env = process.env, auth, roles = activeRoles(config) }) {
  const automatic = roles.filter((id) => !config.agents[id]?.provider && !config.agents[id]?.model);
  if (!automatic.length) return [];
  const ownAuth = !auth;
  // An unreadable store is reported by the run itself; only a clear "nobody signed in" refuses here.
  try { auth ??= createAuthService({ env }); } catch { return []; }
  try {
    let accounts;
    try { accounts = await auth.listAccounts(); } catch { return []; }
    try { selectModel({}, { listAccounts: () => accounts }); return []; } catch { return automatic; }
  } finally { if (ownAuth) await auth.close(); }
}

function writable(dir, create) {
  if (create) fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.scranton-write-test-${randomUUID()}`);
  const fd = fs.openSync(probe, 'wx', 0o600);
  try { fs.writeFileSync(fd, 'ok'); }
  finally {
    fs.closeSync(fd);
    fs.unlinkSync(probe);
  }
}
export async function runDoctor({ config, env = process.env, stdout = process.stdout, platform = process.platform,
  auth, sandboxAvailable = available, dockerAvailable = checkSandbox }) {
  const ownAuth = !auth; auth ??= createAuthService({ env });
  const c = styler(stdout, env);
  let failures = 0, warnings = 0;
  const report = (level, text) => {
    if (level === 'fail') failures++;
    if (level === 'warn') warnings++;
    const tag = { ok: c.green('[ ok ]'), warn: c.yellow('[warn]'), fail: c.red('[FAIL]'), info: c.dim('[info]') }[level];
    stdout.write(`${tag} ${text}\n`);
  };
  let sections = 0;
  const section = (title) => stdout.write(`${sections++ ? '\n' : ''}${c.bold(title)}\n`);
  const role = id => {
    const name = config.roles?.find(r => r.id === id)?.name ?? (Object.hasOwn(ROLE_NAMES, id) ? ROLE_NAMES[id] : null);
    return name ? `${name} (${id})` : id;
  };
  try {
    section('System');
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    report(satisfiesMin(process.versions.node, pkg.engines?.node) ? 'ok' : 'fail', `Node ${process.versions.node} (Scranton needs ${pkg.engines?.node})`);
    if (config.execution?.isolation === 'worktree') {
      if (onPath('git', env, platform)) report('ok', 'Git found on PATH for private worktrees');
      else report('fail', 'Git not found on PATH. Add Git to PATH before starting a Team run with private worktrees.');
    }
    const sandbox = await sandboxAvailable({ env, platform });
    const mode = config.execution?.sandbox?.mode ?? 'scranton';
    report(sandbox.available ? 'ok' : mode === 'scranton' ? 'fail' : 'warn', sandbox.available ? `Native sandbox available (${sandbox.backend})` : `Native sandbox unavailable: ${sandbox.reason}`);
    if (mode === 'host') report('warn', 'Trusted host execution is not OS isolation');
    if (mode === 'docker') {
      const docker = await dockerAvailable(config.execution.sandbox);
      report(docker.available ? 'ok' : 'fail', docker.available ? `Docker tool executor ready: ${docker.image}` : docker.reason);
      report('info', 'Only tools run inside Docker; the agent loop, LLM calls and credentials stay on the host');
    }
    if (platform === 'win32') {
      const bash = sandbox.tools?.bash;
      report('info', `PowerShell: ${onPath('pwsh', env, platform) || onPath('powershell', env, platform) ? 'available' : 'not found'}`);
      report('info', mode === 'scranton'
        ? `Git Bash: unavailable in the Windows Scranton sandbox: ${bash?.reason ?? 'Low-integrity mode cannot use the host Git Bash object namespace; use powershell'}`
        : `Git Bash: ${windowsBashAvailable(env) ? 'available' : 'not found'}`);
    } else report(onPath('bash', env, platform) ? 'ok' : 'warn', onPath('bash', env, platform) ? 'bash available' : 'bash not found on PATH; agents need it to run commands');
    const missingSearch = ['rg', 'fd'].filter((command) => !onPath(command, env, platform));
    for (const command of missingSearch) report('info', `${command} not on PATH; tools use native search fallback`);
    if (!missingSearch.length) report('ok', 'rg and fd found on PATH');
    report('info', `${config.configPath ? `Config: ${config.configPath}` : 'Config: none (defaults, env and flags only)'}; up to ${config.maxFailedCycles} failed cycles, ${config.agentTimeoutMinutes} min per agent`);
    for (const warning of config.warnings ?? []) report('warn', warning);

    section('Accounts');
    // listModels waits for the one-time import, but does not resolve or refresh tokens.
    let catalog = { providers: [] }, accounts = [];
    try { catalog = await auth.listModels(); accounts = await auth.listAccounts(); }
    catch { report('fail', 'Could not inspect credentials; check the credential store'); }
    const signedOut = [];
    for (const account of accounts) {
      if (account.status === 'signed_out') { signedOut.push(account.label); continue; }
      report(account.status === 'error' || account.status === 'expired' ? 'warn' : 'ok',
        `${account.label}: ${String(account.status).replace('_', ' ')} (${account.kind ?? 'none'})${account.renewFailedAt ? ` - renewal failed ${account.renewFailedAt}; sign in again` : account.renewsOnUse ? ' - renews automatically on use' : ''}`);
    }
    if (signedOut.length) report('info', `Not signed in: ${signedOut.join(', ')}`);
    let automatic;
    try { const m = selectModel({}, { listAccounts: () => accounts }); automatic = { provider: m.provider, model: m.id }; report('ok', `Automatic model: ${m.provider}/${m.id}`); }
    catch { report('warn', 'Automatic model: unavailable; sign in to Claude, ChatGPT, Gemini, Google Antigravity or Vertex'); }

    section('Agents');
    let needsLogin = false;
    if (config.workflowWarning) report('fail', 'Team cannot start with this workflow. Check the gate IDs in --gates or workflow.gates.');
    for (const id of config.workflowWarning ? [] : activeRoles(config)) {
      try {
        const a = config.agents[id];
        const ref = a.provider || a.model ? { provider: a.provider, model: a.model } : automatic;
        const found = ref && catalog.providers.find((p) => p.id === ref.provider)?.models.some((m) => m.id === ref.model);
        if (!ref) needsLogin = true;
        report(found ? 'ok' : 'fail', ref
          ? `${role(id)}: model ${ref.provider}/${ref.model}${a.thinking ? `:${a.thinking}` : ''}${found ? '' : '; credentials unavailable or model unknown'}`
          : `${role(id)}: model Automatic (unavailable); sign in to an account`);
      } catch { report('fail', `${role(id)}: could not inspect role model`); }
      try {
        const prompt = resolvePrompt(config, id);
        if (prompt.missingKeywords.length) report('warn', `${role(id)}: ${prompt.source} prompt omits ${prompt.missingKeywords.map(k => `[${k}]`).join(', ')}`);
      } catch {
        report('fail', `${role(id)}: cannot load the prompt. Check the saved prompt and agents.${id}.skill.`);
      }
    }
    if (needsLogin) stdout.write(`       Sign in with one of:\n${LOGIN_HINT.replace(/^ {2}/gm, '         ')}\n`);
  } catch { report('fail', 'Could not inspect Scranton configuration or credentials; check the credential store'); }
  finally { if (ownAuth) await auth.close(); }
  section('Folders');
  const folders = [config.dataDir ? ['data', config.dataDir] : ['hive', config.hiveDir]];
  if (config.workspace) folders.push(['workspace', config.workspace]);
  for (const [label, dir] of folders) {
    const create = label !== 'workspace' || !config.dataDir;
    try { writable(dir, create); report('ok', `${label} writable: ${dir}`); }
    catch (error) { report('fail', `${label} ${error.code === 'ENOENT' ? 'missing' : 'not writable'}: ${dir}`); }
  }
  stdout.write(`\n${failures ? c.red(`${failures} problem${failures === 1 ? '' : 's'} found.`) : warnings ? c.yellow(`${warnings} warning${warnings === 1 ? '' : 's'} found; the run can start.`) : c.green('All good.')}\n`);
  return failures ? 1 : 0;
}
