// The interactive session's core: project, chat and engine state, what a submitted line means and
// the argv it runs. No terminal code; the screen lives in src/session/.
import fs from 'node:fs';
import path from 'node:path';
import { createProjectRegistry, defaultDataDir, derivedChatTitle } from './projects.js';
import { findWorkspaceProject, workspaceProject, PipelineUsageError } from './pipeline-cli.js';
import { resolvePipelineCommand } from './pipeline-command.js';
import { quotePathArgument } from './run-summary.js';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { PACKAGE_ROOT, THINKING_LEVELS, loadConfig, loadDotEnv } from './config.js';
import { agentCatalog } from './prompts.js';
import { saveAgent } from './agents-config.js';
import { createAuthService } from './auth.js';
import { selectModel } from './agent/model.js';

export class SessionUsageError extends Error {}

export const SESSION_OPTIONS = ['workspace', 'data', 'project', 'chat', 'ascii'];
export const MAX_MESSAGE = 32768;
const clean = (text) => String(text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ');

// Output-only commands run inside the session; the sign-in commands need the real terminal.
const OUTPUT = ['doctor', 'accounts', 'agents', 'agent', 'projects', 'skills', 'context', 'dreaming'];
const INTERACTIVE = ['login', 'logout', 'provider'];
const SCOPED = ['skills', 'context', 'dreaming'];
const CONTEXT_CHAT = ['show', 'reset', 'restore'];

export const HELP_LINES = [
  ['/help', 'Show these commands'],
  ['/new', 'Start a new chat with the next message'],
  ['/pipeline', 'New chats use the Pipeline engine'],
  ['/team', 'New chats use the Team engine'],
  ['/chats', "List this project's chats"],
  ['/resume <id>', 'Continue a chat (a unique id prefix is enough)'],
  ['/undo', "Restore the files the open Team chat's last run changed"],
  ['/model', 'Choose each role\'s model and thinking (both engines)'],
  ['/model <role|all> PROVIDER/MODEL|auto [THINKING]', 'The same as text'],
  ['/status', "Folder, project, chat, engine and each role's model"],
  ['/clear', 'Clear the transcript'],
  ['/exit, /quit', 'Leave the session'],
  ['/doctor, /accounts, /agents', 'As the scranton commands'],
  ['/agent set-model|remove-model <id>', 'Agent model settings'],
  ['/login, /logout, /provider', 'Run outside the session screen, then come back'],
  ['/projects, /skills, /context, /dreaming', 'As the scranton commands, scoped to this project']
];
export const COMMANDS = ['/help', '/new', '/pipeline', '/team', '/chats', '/resume', '/undo', '/model', '/status', '/clear', '/exit', '/quit', ...[...OUTPUT, ...INTERACTIVE].map((c) => `/${c}`)].sort();

/** Splits slash command arguments like a shell would for quotes; nothing is expanded. */
export function tokenize(text) {
  const tokens = [];
  let current = null, quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && (text[i + 1] === '"' || text[i + 1] === '\\')) current += text[++i];
      else current += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; current ??= ''; }
    else if (/\s/.test(ch)) { if (current !== null) tokens.push(current); current = null; }
    else current = (current ?? '') + ch;
  }
  if (quote) throw new SessionUsageError('Unclosed quote');
  if (current !== null) tokens.push(current);
  return tokens;
}

/** What a submitted line is: an answer for the running command, a slash command, a message, or nothing. */
export function interpret(text, { running = false } = {}) {
  if (running) return { kind: 'answer', text };
  if (!text.trim()) return { kind: 'empty' };
  if (text.startsWith('/')) return { kind: 'command', text };
  return { kind: 'message', text };
}

// ---- Per-role models: the saved settings both engines read (Agents panel, `scranton agent set-model`).

// Pipeline steps take the models of these roles (ROLE_SOURCES in pipeline-cli.js).
const PIPELINE_STEPS = { michael: 'plan', dwight: 'implement', angela: 'review' };
const PIN_SOURCES = { env: 'the environment', config: 'scranton.config.json' };
const modelText = (m) => (m ? `${m.provider}/${m.model}` : 'Automatic');
const squash = (text) => String(text).toLowerCase().replace(/\s+/g, '');

/** The config a Registry run in this data dir loads (runCli: cwd PACKAGE_ROOT, the package .env, flags.data). */
export function registryRunConfig({ env, dataDir }) {
  let merged = env;
  loadDotEnv(PACKAGE_ROOT, (file) => { merged = { ...parseEnv(readFileSync(file, 'utf8')), ...merged }; });
  return loadConfig({ cwd: PACKAGE_ROOT, env: merged, flags: { data: dataDir }, validateWorkflow: false });
}

/** Signed-in providers with their models, and what Automatic picks now; closes the auth service it opens. */
export async function listSignedInModels({ env }) {
  const auth = createAuthService({ env });
  try {
    const { providers } = await auth.listModels();
    let automatic = null;
    try { const picked = selectModel({}, { listAccounts: () => auth.listAccounts() }); automatic = { provider: picked.provider, model: picked.id }; } catch { /* nothing signed in */ }
    return { providers, automatic };
  } finally { await auth.close?.(); }
}

/** Roles in workflow order with where they run, their saved model and thinking, and what pins them. */
export function modelRoles(config) {
  return agentCatalog(config).roles.map((r) => ({
    id: r.id, name: clean(r.name), step: PIPELINE_STEPS[r.id] ?? null,
    uses: PIPELINE_STEPS[r.id] ? `Pipeline: ${PIPELINE_STEPS[r.id]} · Team` : 'Team',
    model: r.model.value, thinking: r.thinking.value ?? null,
    modelPinned: r.model.pinned ? PIN_SOURCES[r.model.source] ?? r.model.source : null,
    thinkingPinned: r.thinking.pinned ? PIN_SOURCES[r.thinking.source] ?? r.thinking.source : null
  }));
}

/** A role by id or name (case and spaces ignored) or an unambiguous prefix of either. */
export function matchRole(roles, text) {
  const want = squash(text);
  const exact = roles.filter((r) => r.id === want || squash(r.name) === want);
  const found = exact.length ? exact : roles.filter((r) => want && (r.id.startsWith(want) || squash(r.name).startsWith(want)));
  if (found.length === 1) return { role: found[0] };
  const list = roles.map((r) => `${r.id} (${r.name}${r.step ? `; Pipeline ${r.step}` : ''})`).join(', ');
  return { error: `${found.length ? 'Ambiguous' : 'Unknown'} role "${clean(text)}". Roles: ${list}; or all.` };
}

export const describeModel = (model, thinking) => `${modelText(model)}${thinking ? `, thinking ${thinking}` : ''}`;
const automaticText = (automatic) => (automatic ? `Automatic (now ${modelText(automatic)})` : 'Automatic (no account signed in)');

/** Level 1 rows: "All roles", then each role. */
export function roleRows(choices) {
  return [{ value: 'all', label: 'All roles', uses: 'Pipeline · Team', current: '', note: 'every role that is not pinned' },
    ...choices.roles.map((r) => ({ value: r.id, label: r.name, uses: r.uses,
      current: `${r.model ? modelText(r.model) : automaticText(choices.automatic)}${r.thinking ? `, thinking ${r.thinking}` : ''}`,
      note: r.modelPinned ? `pinned by ${r.modelPinned}` : '', pinned: Boolean(r.modelPinned) }))];
}

/** Level 2 rows: Automatic, then every signed-in model, filtered by a case-insensitive substring. */
export function modelRows(choices, filter = '') {
  const want = filter.toLowerCase();
  const rows = [{ value: null, label: 'Automatic', note: choices.automatic ? `now ${modelText(choices.automatic)}` : 'no account signed in', reasoning: undefined },
    ...choices.providers.flatMap((p) => p.models.map((m) => ({ value: { provider: p.id, model: m.id }, label: `${p.id}/${m.id}`, note: clean(m.name ?? ''), reasoning: m.reasoning })))];
  // Automatic matches by its own name only, not by what it resolves to.
  return rows.filter((row) => !want || row.label.toLowerCase().includes(want) || (row.value && row.note.toLowerCase().includes(want)));
}

/** Level 3 rows: Default (clears the level), then THINKING_LEVELS. */
export function thinkingRows() {
  return [{ value: null, label: 'Default', note: 'clears the thinking level' }, ...THINKING_LEVELS.map((level) => ({ value: level, label: level, note: '' }))];
}

function checkChoice({ model, thinking }) {
  if (model && [model.provider, model.model].some((part) => typeof part !== 'string' || !part || part.length > 256 || /[\s\x00-\x1f\x7f]/.test(part))) throw Object.assign(new Error('Invalid model: use PROVIDER/MODEL'), { status: 400 });
  if (thinking !== undefined && thinking !== null && !THINKING_LEVELS.includes(thinking)) throw Object.assign(new Error(`Thinking must be one of: ${THINKING_LEVELS.join(', ')}`), { status: 400 });
}

const hasOption = (args, name) => args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));

function pipelineReason(env) {
  try { resolvePipelineCommand({ env }); return null; }
  catch (err) { return err.message; }
}

/**
 * The session for one folder. Throws SessionUsageError for bad options before anything is shown.
 * `submit(text, ui)` takes `ui = { notice(text, kind), run(argv, label), interactive(argv), clear() }`
 * (kind: 'dim' | 'error' | undefined) and resolves 'exit' when the session should end.
 */
export function createSession({ values = {}, env = process.env, cwd = process.cwd(), pipelineCheck = () => pipelineReason(env),
  loadRunConfig = registryRunConfig, listModels = listSignedInModels, saveAgentSetting = saveAgent } = {}) {
  const other = Object.keys(values).filter((key) => !SESSION_OPTIONS.includes(key) && values[key] !== undefined);
  if (other.length) throw new SessionUsageError(`The interactive session takes only --workspace, --data, --project, --chat and --ascii; --${other[0]} belongs on scranton run or scranton pipeline`);
  if (values.workspace && values.project) throw new SessionUsageError('Use --project ID or --workspace DIR, not both');
  const dataDir = path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env));
  const defaultData = dataDir === path.resolve(defaultDataDir(env));
  let folder = path.resolve(cwd, values.workspace ?? '.');

  // Opening a session registers nothing and leaves a missing data folder uncreated.
  let registry = fs.existsSync(dataDir) ? createProjectRegistry({ dataDir }) : null;
  let project = null, chat = null;
  try {
    if (values.project) {
      if (!registry) throw new SessionUsageError(`Project not found: ${clean(values.project)} (no projects in ${clean(dataDir)})`);
      project = registry.getProject(values.project);
      folder = project.workspace;
    } else if (registry) {
      ({ project } = findWorkspaceProject(registry, folder));
    } else if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new SessionUsageError(`Workspace not found: ${clean(folder)}`);
    if (values.chat) {
      if (!project) throw new SessionUsageError('--chat needs a project: pass --project ID or start in the project\'s folder');
      chat = registry.getChat(project.id, values.chat);
    }
  } catch (err) {
    if (err instanceof PipelineUsageError) throw new SessionUsageError(err.message);
    if (err.status && !(err instanceof SessionUsageError)) throw new SessionUsageError(err.message);
    throw err;
  }

  const unavailable = pipelineCheck();
  const engineOf = (c) => (c.engine === 'pipeline' ? 'pipeline' : 'team');
  let engine = chat ? engineOf(chat) : unavailable ? 'team' : 'pipeline';
  const engineName = (e) => (e === 'pipeline' ? 'Pipeline' : 'Team');
  const projectText = () => (project ? `${clean(project.name)} (${project.id})` : 'none yet; the first message registers this folder');
  const chatText = () => (chat ? `${clean(chat.title)} (${chat.id})` : 'new with the next message');

  const projectChats = () => registry.listChats(project.id).filter((c) => !c.error)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))).slice(0, 20);
  function listChats(ui) {
    if (!project) { ui.notice('This folder has no project yet; the first message registers it.'); return false; }
    const chats = projectChats();
    if (!chats.length) { ui.notice('No chats yet.'); return false; }
    for (const c of chats) {
      const when = c.updatedAt ? c.updatedAt.slice(0, 16).replace('T', ' ') : '';
      ui.notice(`${c.id === chat?.id ? '*' : ' '} ${c.id}  ${engineOf(c).padEnd(8)}  ${when}  ${clean(c.title)}`, 'plain');
    }
    return true;
  }

  async function message(text, ui) {
    if (text.length > MAX_MESSAGE) { ui.notice(`The message has ${text.length} characters; the limit is ${MAX_MESSAGE}. Nothing was run.`, 'error'); return; }
    try {
      if (!project) {
        const lines = [];
        project = workspaceProject(registry ??= createProjectRegistry({ dataDir }), folder, { write: (s) => lines.push(s) });
        for (const line of lines.join('').split('\n').filter(Boolean)) ui.notice(line);
      }
      if (!chat) chat = registry.createChat(project.id, { title: derivedChatTitle(text), ...(engine === 'pipeline' ? { engine: 'pipeline' } : {}) });
    } catch (err) { ui.notice(`scranton: ${clean(err.message)}`, 'error'); return; }
    await ui.run(messageArgv(text), engineName(engine));
  }

  function messageArgv(text) {
    const scope = ['--data', dataDir, '--project', project.id, '--chat', chat.id];
    return engine === 'pipeline'
      ? ['pipeline', ...scope, '--', text]
      : ['run', ...scope, '--', text];
  }

  async function passthrough(name, args, ui) {
    if (name === 'agent' && !['set-model', 'remove-model'].includes(args[0])) { ui.notice('Use /agent set-model <id> --provider P --model M, or /agent remove-model <id>.'); return; }
    const argv = [name, ...args];
    if (SCOPED.includes(name) && !hasOption(args, 'data') && !hasOption(args, 'project')) {
      if (!project) { ui.notice(`/${name} needs a project. This folder has none yet; the first message registers it.`); return; }
      argv.push('--data', dataDir, '--project', project.id);
      if (name === 'context' && CONTEXT_CHAT.includes(args[0]) && chat && !hasOption(args, 'chat')) argv.push('--chat', chat.id);
    } else if (name === 'projects' && !hasOption(args, 'data')) argv.push('--data', dataDir);
    if (INTERACTIVE.includes(name)) await ui.interactive(argv);
    else await ui.run(argv, `/${name}`);
  }

  async function command(text, ui) {
    let tokens;
    try { tokens = tokenize(text.slice(1)); }
    catch (err) { ui.notice(err.message, 'error'); return; }
    const [name = '', ...args] = tokens;
    switch (name) {
      case 'help':
        for (const [cmd, what] of HELP_LINES) ui.notice(`  ${cmd.padEnd(42)} ${what}`, 'plain');
        ui.notice('  Enter sends; Alt+Enter, Ctrl+J or a trailing \\ adds a line. Ctrl+C stops a run (Ctrl+\\ quits if it does not stop); at the prompt Ctrl+C clears the input.');
        return;
      case 'exit': case 'quit':
        return 'exit';
      case 'new':
        chat = null;
        ui.notice(`Your next message starts a new ${engineName(engine)} chat.`);
        return;
      case 'pipeline': case 'team':
        if (name === 'pipeline' && unavailable) { ui.notice(`The Pipeline is not available: ${clean(unavailable)}`); return; }
        if (engine === name) { ui.notice(`New chats already use ${engineName(engine)}.`); return; }
        engine = name;
        if (chat) { chat = null; ui.notice(`New chats use ${engineName(engine)}. A chat keeps its engine, so your next message starts a new chat.`); }
        else ui.notice(`New chats use ${engineName(engine)}.`);
        return;
      case 'chats':
        listChats(ui);
        return;
      case 'resume': {
        if (!args[0]) { if (listChats(ui)) ui.notice('Usage: /resume <id> (a unique id prefix is enough)'); return; }
        if (!project) { ui.notice('This folder has no project yet; the first message registers it.'); return; }
        const matches = registry.listChats(project.id).filter((c) => !c.error && c.id.startsWith(args[0].toLowerCase()));
        if (matches.length !== 1) { ui.notice(matches.length ? `"${clean(args[0])}" matches ${matches.length} chats; type more of the id.` : `No chat in this project starts with "${clean(args[0])}". /chats lists them.`); return; }
        const next = matches[0];
        if (engineOf(next) === 'pipeline' && unavailable) { ui.notice(`That chat uses the Pipeline, which is not available: ${clean(unavailable)}`); return; }
        chat = next; engine = engineOf(next);
        ui.notice(`Continuing ${clean(chat.title)} (${chat.id}, ${engineName(engine)}).`);
        return;
      }
      case 'undo':
        if (!chat) { ui.notice('No chat is open, so there is nothing to undo.'); return; }
        // `scranton undo` refuses Pipeline chats ("This chat uses the pipeline engine").
        if (engine === 'pipeline') { ui.notice('/undo restores Team runs only: a Pipeline run keeps no restore point, so revert a delivered change with your version control.'); return; }
        await ui.run(['undo', '--data', dataDir, '--project', project.id, '--chat', chat.id], '/undo');
        return;
      case 'model': {
        if (!args.length) { if (ui.openModels) await ui.openModels(); else await showModels(ui); return; }
        const usage = 'Usage: /model <role|all> PROVIDER/MODEL [THINKING], or /model <role|all> auto';
        if (args.length < 2 || args.length > 3) { ui.notice(usage); return; }
        let choice;
        if (args[1] === 'auto') choice = { model: null };
        else {
          const at = args[1].indexOf('/');
          if (at < 1 || at === args[1].length - 1) { ui.notice(usage); return; }
          choice = { model: { provider: args[1].slice(0, at), model: args[1].slice(at + 1) } };
        }
        if (args[2] !== undefined) choice.thinking = args[2] === 'default' ? null : args[2];
        let target = 'all';
        if (args[0].toLowerCase() !== 'all') {
          const found = matchRole(modelRoles(loadRunConfig({ env, dataDir })), args[0]);
          if (found.error) { ui.notice(found.error, 'error'); return; }
          target = found.role.id;
        }
        for (const [text, kind] of applyModel(target, choice)) ui.notice(text, kind);
        return;
      }
      case 'status':
        for (const line of [`Folder   ${clean(folder)}`, `Data     ${clean(dataDir)}`, `Project  ${projectText()}`, `Chat     ${chatText()}`,
          `Engine   ${engineName(engine)}`]) ui.notice(line, 'plain');
        await showModels(ui);
        return;
      case 'clear':
        ui.clear();
        return;
      default:
        if (OUTPUT.includes(name) || INTERACTIVE.includes(name)) { await passthrough(name, args, ui); return; }
        ui.notice(`Unknown command /${clean(name)}. /help lists the commands.`);
    }
  }

  async function modelChoices() {
    const config = loadRunConfig({ env, dataDir });
    let listed = { providers: [], automatic: null };
    try { listed = await listModels({ env }); } catch { /* the list stays empty; Automatic is still offered */ }
    return { roles: modelRoles(config), providers: listed.providers ?? [], automatic: listed.automatic ?? null, signedIn: Boolean(listed.providers?.length) };
  }

  async function showModels(ui) {
    let choices;
    try { choices = await modelChoices(); }
    catch (err) { ui.notice(`scranton: ${clean(err.message)}`, 'error'); return; }
    ui.notice('Models (saved per role; /model opens the selector):', 'plain');
    for (const row of roleRows(choices).slice(1)) ui.notice(`  ${row.label.padEnd(18)} ${row.uses.padEnd(28)} ${row.current}${row.note ? `  [${row.note}]` : ''}`, 'plain');
  }

  /** Saves one choice for a role or all roles; returns transcript lines [text, kind]. `thinking` undefined keeps it. */
  function applyModel(target, choice) {
    try { checkChoice(choice); } catch (err) { return [[err.message, 'error']]; }
    let config;
    try { config = loadRunConfig({ env, dataDir }); } catch (err) { return [[`scranton: ${clean(err.message)}`, 'error']]; }
    const roles = modelRoles(config), lines = [], skipped = [], saved = [];
    const targets = target === 'all' ? roles : roles.filter((r) => r.id === target);
    if (!targets.length) return [[`Unknown role "${clean(target)}".`, 'error']];
    fs.mkdirSync(config.settingsDir, { recursive: true });
    for (const role of targets) {
      if (role.modelPinned) { skipped.push(`${role.name} (pinned by ${role.modelPinned})`); continue; }
      const patch = { model: choice.model };
      let thinking = role.thinking;
      if (choice.thinking !== undefined) {
        if (role.thinkingPinned) lines.push([`${role.name}: thinking is pinned by ${role.thinkingPinned}; left as ${role.thinking ?? 'default'}.`, 'dim']);
        else { patch.thinking = choice.thinking; thinking = choice.thinking; }
      }
      try { saveAgentSetting(config, role.id, patch); saved.push({ role, thinking }); }
      catch (err) { lines.push([`${role.name}: not saved: ${clean(err.message)}`, 'error']); }
    }
    const thinkingNote = (t) => (choice.thinking === null ? ', thinking default' : t ? `, thinking ${t}` : '');
    const where = (list) => (list.some((s) => s.role.step) ? 'in both engines' : 'in Team runs');
    if (target === 'all' && saved.length) lines.unshift([`${saved.length === roles.length ? 'All roles' : saved.map((s) => s.role.name).join(', ')} now use ${modelText(choice.model)}${choice.thinking !== undefined ? thinkingNote(choice.thinking) : ''}. Saved; applies from the next run ${where(saved)}.`, 'dim']);
    else if (saved.length) lines.unshift([`${saved[0].role.name} now uses ${modelText(choice.model)}${thinkingNote(saved[0].thinking)}. Saved; applies from the next run ${where(saved)}.`, 'dim']);
    if (skipped.length) lines.push([target === 'all' ? `Skipped pinned: ${skipped.join(', ')}.` : `${skipped[0]}: change it where it is set; nothing was saved.`, target === 'all' ? 'dim' : 'error']);
    return lines;
  }

  return {
    modelChoices,
    applyModel,
    /** Plain values for the header and /status. */
    get state() {
      return { folder, dataDir, project: project && { id: project.id, name: clean(project.name) }, chat: chat && { id: chat.id, title: clean(chat.title) }, engine, engineName: engineName(engine), unavailable };
    },
    welcome() {
      const lines = [
        ['Scranton - ask for a change to this folder; the agents plan, build and check it.', 'bold'],
        [`Project: ${projectText()}`, 'dim'],
        [chat ? `Chat: ${chatText()} (${engineName(engine)})` : `New chats use ${engineName(engine)}.`, 'dim']
      ];
      if (unavailable) lines.push([`Team, because the Pipeline runtime is not available (${clean(unavailable)}); /pipeline is unavailable.`, 'dim']);
      lines.push(['/help lists the commands. Ctrl+C stops a run, Ctrl+D exits.', 'dim']);
      return lines;
    },
    completions(line) {
      return line.startsWith('/') && !/\s/.test(line) ? COMMANDS.filter((cmd) => cmd.startsWith(line)) : [];
    },
    /** Runs one idle submission (not an answer); resolves 'exit' to end the session. */
    async submit(text, ui) {
      const what = interpret(text);
      if (what.kind === 'command') return command(text, ui);
      if (what.kind === 'message') await message(text, ui);
    },
    /** How to inspect a run the session left behind when it quit without waiting. */
    recoverHint() {
      if (chat && engine === 'pipeline') return 'open this chat in the desktop app (scranton recover covers Team chats only)';
      return chat ? `scranton recover --data ${quotePathArgument(dataDir)} --project ${project.id} --chat ${chat.id}` : 'scranton recover';
    },
    resumeLine() {
      return chat ? `scranton --project ${project.id} --chat ${chat.id}${defaultData ? '' : ` --data ${quotePathArgument(dataDir)}`}` : null;
    }
  };
}
