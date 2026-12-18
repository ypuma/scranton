// The interactive session's core: project, chat and engine state, what a submitted line means and
// the argv it runs. No terminal code; the screen lives in src/session/.
import { engineHint, routeDecision } from '../../visualizer/public/js/engine-selection.js';
import fs from 'node:fs';
import path from 'node:path';
import { createProjectRegistry, defaultDataDir, derivedChatTitle, forbiddenWorkspace, TASKS } from './projects.js';
import { findWorkspaceProject, workspaceProject, PipelineUsageError } from './pipeline-cli.js';
import { probePipeline, resolvePipelineCommand } from './pipeline-command.js';
import { quotePathArgument } from './run-summary.js';
import { clip } from './util.js';
import { readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { PACKAGE_ROOT, THINKING_LEVELS, loadConfig, loadDotEnv } from './config.js';
import { agentCatalog } from './prompts.js';
import { saveAgent } from './agents-config.js';
import { createAuthService } from './auth.js';
import { selectModel } from './agent/model.js';
import { createSessionInspector, SESSION_TABS } from './session-inspect.js';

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
  ['/chat, /thinking, /activity, /usage', 'Open a session view (Ctrl+P to choose during a run)'],
  ['/git [status|stage|unstage|diff|commit|log|show|ask|init]', 'Work with this project’s Git repository'],
  ['/goal [objective|status|resume|abandon]', 'Start, inspect, continue or retire this project’s goal'],
  ['/goal start --goal-tokens N -- objective', 'Set a budget, --attempts N or --expect-test "id=test name".'],
  ['/goal resume --feedback "guidance"', 'Also accepts --extend-tokens N, --attempts N and --acknowledge-uncertain'],
  ['/goal undo-preview [--json]', 'Preview restores, removals and conflicts across goal attempts'],
  ['/new', 'Start a new chat with the next message'],
  ['/auto', 'Choose the engine from each project message'],
  ['/pipeline', 'Use Pipeline for subsequent messages'],
  ['/team', 'Use Team for subsequent messages'],
  ['/chats', "List this project's chats"],
  ['/resume <id>', 'Continue a chat (a unique id prefix is enough)'],
  ['/undo', "Restore the files the open Team chat's last run changed"],
  ['/model', 'Choose each role\'s model and thinking (both engines)'],
  ['/model <role|all> PROVIDER/MODEL|auto [THINKING]', 'The same as text'],
  ['/status', "Folder, project, chat, engine, open goal and each role's model"],
  ['/clear', 'Clear the transcript'],
  ['/exit, /quit', 'Leave the session'],
  ['/doctor, /accounts, /agents', 'Check this setup, list accounts or inspect the session’s agent settings'],
  ['/agent set-model|remove-model <id>', 'Agent model settings'],
  ['/login, /logout, /provider', 'Run outside the session screen, then come back'],
  ['/projects, /skills, /context, /dreaming', 'As the scranton commands, scoped to this project']
];
export const COMMANDS = ['/help', '/git', '/goal', '/new', '/auto', '/pipeline', '/team', '/chats', '/resume', '/undo', '/model', '/status', '/clear', '/exit', '/quit', ...[...SESSION_TABS, ...OUTPUT, ...INTERACTIVE].map((c) => `/${c}`)].sort();

const GIT_COMPLETIONS = ['ask', 'commit', 'diff', 'init', 'log', 'show', 'stage', 'status', 'unstage'].map((action) => `/git ${action}`);
const GOAL_COMPLETIONS = ['status', 'resume', 'start', 'abandon', 'undo-preview'].map(action => `/goal ${action}`);

function sessionGoal(input) {
  if (!input) return ['status'];
  // Only an explicit action followed by options uses shell quoting. Objectives stay literal.
  const command = /^(status|resume|abandon|start|undo-preview)(?:\s+(--[\s\S]*))?$/.exec(input);
  if (!command) return ['start', '--', input];
  const [, action, tail = ''] = command;
  let options = tail, objective;
  if (action === 'start') {
    const split = /(?:^|\s)--\s+/.exec(tail);
    if (!split) throw new SessionUsageError('Use /goal start [options] -- objective');
    options = tail.slice(0, split.index);
    objective = tail.slice(split.index + split[0].length);
  }
  const args = tokenize(options);
  const value = { type: 'string' }, flag = { type: 'boolean' };
  const allowed = action === 'start' ? { 'goal-tokens': value, attempts: value, 'expect-test': { ...value, multiple: true } }
    : action === 'resume' ? { feedback: value, 'extend-tokens': value, attempts: value, 'acknowledge-uncertain': flag } : { json: flag };
  try { parseArgs({ args, options: allowed }); }
  catch {
    throw new SessionUsageError(`/goal ${action} accepts ${Object.keys(allowed).map(name => '--' + name).join(', ')} in the current project.`);
  }
  return [action, ...args, ...(objective ? ['--', objective] : [])];
}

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
    uses: PIPELINE_STEPS[r.id] ? `Pipeline: ${PIPELINE_STEPS[r.id]} · Team` : r.kind === 'assistant' ? 'Task chats' : 'Team',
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
export function createSession({ values = {}, env = process.env, cwd = process.cwd(), pipelineCheck,
  loadRunConfig = registryRunConfig, listModels = listSignedInModels, saveAgentSetting = saveAgent } = {}) {
  const other = Object.keys(values).filter((key) => !SESSION_OPTIONS.includes(key) && values[key] !== undefined);
  if (other.length) throw new SessionUsageError(`The interactive session takes only --workspace, --data, --project, --chat and --ascii; --${other[0]} belongs on scranton run or scranton pipeline`);
  if (values.workspace && values.project) throw new SessionUsageError('Use --project ID or --workspace DIR, not both');
  const dataDir = path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env));
  const inspect = createSessionInspector(dataDir);
  const defaultData = dataDir === path.resolve(defaultDataDir(env));
  let folder = path.resolve(cwd, values.workspace ?? '.');

  // Opening a session registers nothing and leaves a missing data folder uncreated.
  let registry = fs.existsSync(dataDir) ? createProjectRegistry({ dataDir }) : null;
  let project = null, chat = null, task = false, goalRunning = false, goalChat = null;
  try {
    if (values.project) {
      if (!registry) throw new SessionUsageError(`Project not found: ${clean(values.project)} (no projects in ${clean(dataDir)})`);
      project = registry.getProject(values.project);
      folder = project.workspace;
    } else if (registry) {
      ({ project } = findWorkspaceProject(registry, folder));
    } else if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new SessionUsageError(`Workspace not found: ${clean(folder)}`);
    // A folder that can never be a project (home, a filesystem root, a folder holding projects) gets task chats instead.
    task = !project && !values.project && unregistrable(folder);
    if (values.chat) {
      if (!project && !task) throw new SessionUsageError('--chat needs a project: pass --project ID or start in the project\'s folder');
      if (!registry) throw new SessionUsageError(`Chat not found: ${clean(values.chat)}`);
      chat = registry.getChat(task ? TASKS : project.id, values.chat);
    }
  } catch (err) {
    if (err instanceof PipelineUsageError) throw new SessionUsageError(err.message);
    if (err.status && !(err instanceof SessionUsageError)) throw new SessionUsageError(err.message);
    throw err;
  }

  function unregistrable(dir) {
    if (forbiddenWorkspace(dir, dataDir)) return true;
    const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const holds = (root) => { const rel = path.relative(real(dir), real(root)); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
    return Boolean(registry?.listProjects().some((p) => holds(p.workspace)));
  }

  const checkRuntime = pipelineCheck ?? (() => pipelineReason(env));
  let unavailable = checkRuntime();
  // Keep the keystroke hint synchronous. Revalidate only at a decision point,
  // so installing or repairing an engine never requires abandoning this chat.
  async function pipelineAvailable() {
    if (pipelineCheck) unavailable = pipelineCheck();
    else {
      const probe = await probePipeline({ env });
      unavailable = probe.available ? null : probe.reason;
    }
    return !unavailable;
  }
  const missingRuntime = ui => ui.notice(`The Pipeline is not available: ${clean(unavailable)}. Use /team or try again after repairing Pipeline.`);
  const engineOf = (c) => (c.engine === 'pipeline' ? 'pipeline' : c.engine === 'task' ? 'task' : 'team');
  let preference = 'auto';
  let engine = task ? 'task' : chat ? engineOf(chat) : unavailable ? 'team' : 'auto';
  const engineName = (e) => (e === 'auto' ? 'Automatic' : e === 'pipeline' ? 'Pipeline' : e === 'task' ? 'Task' : 'Team');
  const projectText = () => (task ? 'none; this folder cannot be a project, so each chat is a task chat' : project ? `${clean(project.name)} (${project.id})` : 'none yet; the first message registers this folder');
  const chatText = () => (chat ? `${clean(chat.title)} (${chat.id})` : 'new with the next message');
  const scopeId = () => (task ? TASKS : project.id);
  const NO_PROJECT = 'Task chats belong to no project; open a project folder for this.';

  const goalCommand = () => `scranton goal status --data ${quotePathArgument(dataDir)} ${project ? `--project ${project.id}` : `--workspace ${quotePathArgument(folder)}`}`;
  function goalNotice() {
    if (!project) return null;
    // A project removed in another window must not prevent leaving the session.
    let goal;
    try { goal = registry.projectGoal(project.id); } catch { return null; }
    if (!goal || ['complete', 'abandoned'].includes(goal.status)) return null;
    return `Goal (${goal.status})  ${clip(clean(goal.objective), 68)}  /goal status`;
  }

  const projectChats = () => registry.listChats(scopeId()).filter((c) => !c.error)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))).slice(0, 20);
  function listChats(ui) {
    if (task && !registry) { ui.notice('No task chats yet.'); return false; }
    if (!project && !task) { ui.notice('This folder has no project yet; the first message registers it.'); return false; }
    const chats = projectChats();
    if (!chats.length) { ui.notice(task ? 'No task chats yet.' : 'No chats yet.'); return false; }
    for (const c of chats) {
      const when = c.updatedAt ? c.updatedAt.slice(0, 16).replace('T', ' ') : '';
      ui.notice(`${c.id === chat?.id ? '*' : ' '} ${c.id}  ${(c.goal ? 'goal' : engineOf(c)).padEnd(8)}  ${when}  ${clean(c.title)}`, 'plain');
    }
    return true;
  }

  async function message(text, ui) {
    if (text.length > MAX_MESSAGE) { ui.notice(`The message has ${text.length} characters; the limit is ${MAX_MESSAGE}. Nothing was run.`, 'error'); return; }
    try {
      if (task) {
        chat ??= (registry ??= createProjectRegistry({ dataDir })).createChat(TASKS, { title: derivedChatTitle(text) });
        await ui.run(['task', '--data', dataDir, '--chat', chat.id, '--', text], engineName(engine));
        return;
      }
      if (!project) {
        const lines = [];
        project = workspaceProject(registry ??= createProjectRegistry({ dataDir }), folder, { write: (s) => lines.push(s) });
        for (const line of lines.join('').split('\n').filter(Boolean)) ui.notice(line);
      }
      if (preference === 'auto') {
        const decision = await routeDecision(text, pipelineAvailable);
        engine = decision.engine;
        ui.notice(`Selected ${engineName(engine)}. ${decision.reason}`);
      } else {
        if (preference === 'pipeline' && !await pipelineAvailable()) return missingRuntime(ui);
        engine = preference;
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
      if (task) { ui.notice(`/${name}: ${NO_PROJECT}`); return; }
      if (!project) { ui.notice(`/${name} needs a project. This folder has none yet; the first message registers it.`); return; }
      argv.push('--data', dataDir, '--project', project.id);
      if (name === 'context' && CONTEXT_CHAT.includes(args[0]) && chat && !hasOption(args, 'chat')) argv.push('--chat', chat.id);
    } else if (name === 'projects' && !hasOption(args, 'data')) argv.push('--data', dataDir);
    else if (['doctor', 'agents', 'agent'].includes(name) && !['data', 'hive', 'config', 'single-hive'].some(key => hasOption(args, key))) {
      argv.push('--data', dataDir);
      if (name === 'doctor' && !task && !hasOption(args, 'project') && !hasOption(args, 'workspace'))
        argv.push(...(project ? ['--project', project.id] : ['--workspace', folder]));
    }
    if (INTERACTIVE.includes(name)) await ui.interactive(argv);
    else await ui.run(argv, `/${name}`);
  }

  async function command(text, ui) {
    if (/^\/goal(?:\s|$)/.test(text)) {
      if (task) { ui.notice(`/goal: ${NO_PROJECT}`); return; }
      let args;
      try { args = sessionGoal(text.slice(5).trim()); }
      catch (err) { ui.notice(err.message, 'error'); return; }
      const [action, ...options] = args;
      const target = project ? ['--project', project.id] : ['--workspace', folder];
      goalRunning = true;
      try {
        await ui.run(['goal', action, '--data', dataDir, ...target, ...options], 'Goal', {
          onGoalChat(active) { goalChat = active; }
        });
      } finally { goalRunning = false; goalChat = null; }
      if (!project && fs.existsSync(dataDir)) {
        registry ??= createProjectRegistry({ dataDir });
        ({ project } = findWorkspaceProject(registry, folder));
      }
      return;
    }
    let tokens;
    try {
      // Messages and questions may contain apostrophes, or several unquoted words.
      const gitText = /^\/git\s+(commit|ask\s+(\S+))\s+([\s\S]+)$/.exec(text);
      if (gitText) {
        const input = gitText[3].trim();
        const value = /^(['"])[\s\S]*\1$/.test(input) ? tokenize(input).join(' ') : input;
        tokens = ['git', ...(gitText[2] ? ['ask', gitText[2]] : ['commit']), value];
      } else tokens = tokenize(text.slice(1));
    }
    catch (err) { ui.notice(err.message, 'error'); return; }
    const [name = '', ...args] = tokens;
    if (SESSION_TABS.includes(name)) {
      if (args.length) ui.notice(`Usage: /${name}`);
      else ui.openTab(name);
      return;
    }
    switch (name) {
      case 'help':
        for (const [cmd, what] of HELP_LINES) ui.notice(`  ${cmd.padEnd(42)} ${what}`, 'plain');
        ui.notice('  Enter sends; Alt+Enter, Ctrl+J or a trailing \\ adds a line. Ctrl+C stops a run (Ctrl+\\ quits if it does not stop); at the prompt Ctrl+C clears the input.');
        return;
      case 'exit': case 'quit':
        return 'exit';
      case 'new':
        chat = null;
        if (!task && preference !== 'team') unavailable = checkRuntime();
        engine = task ? 'task' : unavailable ? 'team' : preference;
        ui.notice('Your next message starts a new chat.');
        return;
      case 'auto': case 'pipeline': case 'team':
        if (task) { ui.notice(`/${name}: ${NO_PROJECT}`); return; }
        if (name === 'pipeline' && !await pipelineAvailable()) return missingRuntime(ui);
        if (name === 'auto') unavailable = checkRuntime();
        preference = name;
        ui.notice(name === 'auto' ? 'Each message selects its engine automatically.' : `Your next messages use ${engineName(name)} in this chat.`);
        if (!chat) engine = unavailable ? 'team' : name;
        return;
      case 'chats':
        listChats(ui);
        return;
      case 'resume': {
        if (!args[0]) { if (listChats(ui)) ui.notice('Usage: /resume <id> (a unique id prefix is enough)'); return; }
        if (!project && !task) { ui.notice('This folder has no project yet; the first message registers it.'); return; }
        if (!registry) { ui.notice('No task chats yet.'); return; }
        const matches = registry.listChats(scopeId()).filter((c) => !c.error && c.id.startsWith(args[0].toLowerCase()));
        if (matches.length !== 1) { ui.notice(matches.length ? `"${clean(args[0])}" matches ${matches.length} chats; type more of the id.` : `No chat ${task ? 'among the task chats' : 'in this project'} starts with "${clean(args[0])}". /chats lists them.`); return; }
        const next = matches[0];
        chat = next; engine = engineOf(next);
        ui.notice(`Continuing ${clean(chat.title)} (${chat.id}, ${engineName(engine)}).`);
        return;
      }
      case 'git': {
        if (task) { ui.notice(`/git: ${NO_PROJECT}`); return; }
        const target = project ? ['--project', project.id] : ['--workspace', folder];
        await ui.run(['git', ...target, '--data', dataDir, '--', ...args], '/git');
        return;
      }
      case 'undo': {
        if (!chat) { ui.notice('No chat is open, so there is nothing to undo.'); return; }
        if (engine === 'task') { ui.notice('/undo restores project files only: a task run keeps no restore point. Its report says how to undo each change it made.'); return; }
        // Mixed chats can restore a prior Team run.
        const stored = registry.getChat(project.id, chat.id);
        if (stored.engine === 'pipeline' && !stored.mixed) { ui.notice('/undo restores Team runs only: a Pipeline run keeps no restore point, so revert a delivered change with your version control.'); return; }
        await ui.run(['undo', '--data', dataDir, '--project', project.id, '--chat', chat.id], '/undo');
        return;
      }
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
      case 'status': {
        for (const line of [`Folder   ${clean(folder)}`, `Data     ${clean(dataDir)}`, `Project  ${projectText()}`, `Chat     ${chatText()}`,
          `Engine   ${engineName(engine)}`]) ui.notice(line, 'plain');
        const goal = goalNotice();
        if (goal) ui.notice(goal, 'plain');
        await showModels(ui);
        return;
      }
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
    inspect(tab) { return goalChat ? inspect(tab, goalChat, 'team') : inspect(tab, chat, engine); },
    routeHint(text) {
      if (task || !text.trim() || text.trimStart().startsWith('/')) return null;
      if (preference === 'pipeline' && unavailable) return 'Pipeline unavailable · Retry or use /team';
      if (preference !== 'auto') return `${engineName(preference)} · Selected with /${preference}`;
      return engineHint(text, unavailable ? false : pipelineCheck ? true : undefined);
    },
    /** Plain values for the header and /status. */
    get state() {
      const active = goalChat ?? chat, mode = goalChat ? 'team' : engine;
      return { folder, dataDir, task, project: project && { id: project.id, name: clean(project.name) },
        chat: active && { id: active.id, title: clean(active.title) }, engine: mode, engineName: engineName(mode), unavailable };
    },
    welcome() {
      const lines = task ? [
        ['Ask the Assistant for help on this computer.', 'bold'],
        ['It asks before accessing files outside its private folder.', 'dim']
      ] : [];
      if (!task && !project) lines.push(['Your first message registers this folder as a project.', 'dim']);
      const goal = goalNotice();
      if (goal) lines.push([goal, 'plain']);
      if (unavailable && !task) lines.push([`Team, because the Pipeline runtime is not available (${clean(unavailable)}); /pipeline is unavailable.`, 'dim']);
      return lines;
    },
    completions(line) {
      if (line.startsWith('/goal ')) return GOAL_COMPLETIONS.filter(cmd => cmd.startsWith(line));
      if (line.startsWith('/git diff ')) return ['/git diff staged', '/git diff unstaged', '/git diff untracked'].filter((cmd) => cmd.startsWith(line));
      if (line.startsWith('/git ')) return GIT_COMPLETIONS.filter((cmd) => cmd.startsWith(line));
      return line.startsWith('/') ? COMMANDS.filter((cmd) => cmd.startsWith(line)) : [];
    },
    /** Runs one idle submission (not an answer); resolves 'exit' to end the session. */
    async submit(text, ui) {
      const what = interpret(text);
      if (what.kind === 'command') return command(text, ui);
      if (what.kind === 'message') await message(text, ui);
    },
    /** How to inspect a run the session left behind when it quit without waiting. */
    recoverHint() {
      if (goalRunning) return goalCommand();
      if (chat && engine === 'pipeline') return 'open this chat in the desktop app (scranton recover covers Team chats only)';
      if (chat && task) return `scranton recover --data ${quotePathArgument(dataDir)} --chat ${chat.id}`;
      return chat ? `scranton recover --data ${quotePathArgument(dataDir)} --project ${project.id} --chat ${chat.id}` : 'scranton recover';
    },
    goalStatusLine() { return goalNotice() ? goalCommand() : null; },
    resumeLine() {
      if (chat && task) return `scranton task "<instruction>" --chat ${chat.id}${defaultData ? '' : ` --data ${quotePathArgument(dataDir)}`}`;
      return chat ? `scranton --project ${project.id} --chat ${chat.id}${defaultData ? '' : ` --data ${quotePathArgument(dataDir)}`}` : null;
    }
  };
}
