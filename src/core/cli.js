import { mcpCommand } from './mcp/cli.js';
import { createInterface } from 'node:readline';
import { readFileSync, statSync, openSync, closeSync, lstatSync, fstatSync, readSync, constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv, stripVTControlCharacters } from 'node:util';
import { ConfigError, PACKAGE_ROOT, THINKING_LEVELS, loadConfig, loadDotEnv, loadAgentsMd } from './config.js';
import { runDoctor, rolesWithoutModel, LOGIN_HINT } from './doctor.js';
import { DEFAULT_DOCKER_IMAGE } from './sandbox.js';
import { createTerminalLog, styler } from './log.js';
import { saveAgent } from './agents-config.js';
import { agentCatalog } from './prompts.js';
import { Orchestrator } from './orchestrator.js';
import * as agentRuntime from './agent/index.js';
import { parseAgentIdentity, inAgentScope } from './agent/identity.js';
import { runInterrupted, submitApproval } from './agent-control.js';
import { terminal } from './durable/shared.js';
import { createDurableClient } from './durable/index.js';
import { startCliLive, streamAnswer, pendingApproval, safeTerminal } from './cli-live.js';
import { acquireRunLease, ownerRevision, readRunLease, releaseRunLease, startRunHeartbeat, guardParent, registerParentStartup, cliRecoveryStatus } from './run-lease.js';
import { orphanSnapshot, recoverOrphan } from './run-recovery.js';
import { formatRunSummary, quotePathArgument, formatCommandScope, formatCost } from './run-summary.js';
import { listRestorePoints, undoRun, workspaceState } from './restore-points.js';
import { randomUUID } from 'node:crypto';
import { AGENT_IDS, ASSISTANT_ID, BUILTIN_AGENT_IDS } from './state.js';
import { ROLE_NAMES, roleWithId } from './workflow.js';
import { isLoopbackAddress } from './network.js';
import { createAuthService } from './auth.js';
import { interruptReflection, teamDreamingContext } from './dreaming-sources.js';
import { createProjectRegistry, defaultDataDir, derivedChatTitle, TASKS } from './projects.js';
import { resolveReflectionModel } from './dreaming-reflection-sources.js';
import { LIMITS as REPLAY_LIMITS } from './dreaming/consolidate.js';
import { createContext } from './context/index.js';
import { LIMITS } from './context/limits.js';
import { pct } from './context/tokens.js';
import { createModelWindows } from './model-windows.js';
import { boundedRead } from './thread.js';
import { canonicalDirectory, checkScopedPath } from './context/paths.js';
import { sameFileIdentity } from './context/file-identity.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { routeDecision } from '../../visualizer/public/js/engine-selection.js';
import { probePipeline } from './pipeline-command.js';
import { pipelinePending } from './pipeline-listing.js';
import { cmdPipeline, workspaceProject, PipelineUsageError } from './pipeline-cli.js';
import { projectGit } from './project-git.js';
import { cmdGoal } from './goal-cli.js';
import { GoalProgress } from './goal-progress.js';
import { cmdSkills, SkillsUsageError } from './skills-cli.js';
import { SessionUsageError } from './session.js';

export const SCENARIOS = ['happy', 'flaky', 'breaker', 'blocked', 'changes_once', 'security_issues', 'question', 'progress', 'access'];
const POLICIES = ['ask', 'abort', 'skip', 'hive'];

export const HELP = `Project Scranton - durable multi-agent harness

Usage:
  scranton [--workspace DIR | --project ID [--chat ID]] [--data DIR] [--ascii]
                                           In a terminal: full-screen session in the folder's project; each
                                           message is a Pipeline or Team run in one chat (/help lists commands).
                                           A folder that cannot be a project (e.g. home) opens a task chat
  scranton auto "<request>" [--workspace DIR | --project ID [--chat ID]] [--data DIR] [--yes]
                                           Select the engine for this request. --yes approves Pipeline gates.
  scranton auto "<request>" --explain [--json]
                                           Explain the choice without registering a project or starting a run.
  scranton goal [start] "<objective>" [--workspace DIR | --project ID] [--data DIR] [--attempts N] [--goal-tokens N]
                                           Run Team milestones and verify the whole objective. Each invocation
                                           allows 1-10 attempts (default 3). The token budget spans attempts.
            [--expect-test "ID=TEST NAME"]... Require these exact Node test names in final QA across attempts.
  scranton goal status [--json]              Show progress, remaining tokens, findings and how to continue
  scranton goal undo-preview [--json]        Preview file changes and conflicts across attempts without writing
  scranton goal resume [--extend-tokens N] [--feedback TEXT] [--acknowledge-uncertain]
                                           Inspect interrupted commands and retained edits before acknowledging.
  scranton goal abandon                     Retire a paused or ready goal. Keeps its chat and integrated changes.
                                           Use the same --data and --workspace or --project on each command.
  scranton run "<request>" [options]       Plan, build and test a request (${ROLE_NAMES.michael}, ${ROLE_NAMES.dwight}, ${ROLE_NAMES.angela})
  scranton agent <michael|dwight|oscar|hank|angela|pam> "<task>" [--workspace DIR | --data DIR --project ID [--chat ID]]
                                           ${AGENT_IDS.slice(0, 3).map(roleWithId).join(', ')},
                                           ${[...AGENT_IDS.slice(3), ASSISTANT_ID].map(roleWithId).join(', ')}
                                           Run one audited, isolated agent; private changes are not integrated
  scranton task "<instruction>" [--chat ID] [--data DIR] [--model PROVIDER/MODEL] [--thinking LEVEL]
                [--trusted-host] [--permissions MODE] [--json]
                                           A task chat, outside any project: the ${ROLE_NAMES[ASSISTANT_ID]} (id ${ASSISTANT_ID})
                                           investigates, troubleshoots or configures this computer. --chat
                                           continues one with its earlier turns as context. Sandboxed unless
                                           --trusted-host; outside paths follow the usual access rules
  scranton task --list [--data DIR] [--json] List task chats
  scranton pipeline "<task>" [--workspace DIR | --data DIR --project ID [--chat ID]] [--model PROVIDER/MODEL] [--thinking LEVEL]
            [--check "ID=COMMAND"]... [--patch] [--yes] [--sandbox scranton|docker|host --trusted-host]
                                           Pipeline engine run (recommended for single-project tasks): approve the plan and
                                           the delivery in the terminal (--yes approves both). Without --project it uses the
                                           desktop app's project for the folder (default: current), registering it once.
                                           Checks: --check, else detected. Models come from the Planner, Developer and QA
                                           Tester settings unless --model is given. --patch keeps the result as a patch.
  scranton recover [--hive DIR | --data DIR [--project ID] --chat ID] [--confirm-stopped]
                                           Inspect ownership; recover gone runs (confirm stopped for unknown/cleanup warnings)
  scranton git [status|init|stage <path>...|unstage <path>...|commit "<message>" [snapshot]]
  scranton git diff [staged|unstaged|untracked] [path]
  scranton git log [offset [commit-id]]|show [commit]|ask <commit> "<question>"
                                           Project repository (current folder, --workspace DIR or --project ID)
  scranton undo [--hive DIR | --data DIR --project ID --chat ID] [--run ID] [--force] [--list]
                                           Restore pre-run files; --force overwrites later edits; --list inspects points
  scranton approve <workflowId> <callId> [--step tool:T:I] --yes|--no [scope flags]
  scranton watch <workflowId> [scope flags]  Stream until the workflow ends
  Scope flags: --hive DIR | --data DIR --project ID --chat ID (a task chat: --data DIR --chat ID)
  scranton demo [--scenario S] [--delay MS] [options]
                                           Scripted run (default flaky). Scenarios include
                                           ${SCENARIOS.join(', ')}
  scranton dashboard [--once] [--ascii]    Live terminal dashboard (second terminal)
  scranton visualize [--port N] [--host H] Web dashboard in the browser (default http://127.0.0.1:1725)
  scranton app-server [--port N]           Controlled server for desktop (default port 0)
  scranton relay --origin HTTPS_URL [--target-port N] [--port N]
                 [--tls-cert PEM --tls-key PEM [--listen-ip IP]]
                                           Pair a phone with a running dashboard over private HTTPS
  scranton login <claude|chatgpt|antigravity> Sign in with a subscription in your browser
  scranton login <provider> --api-key        Store an API key (hidden prompt or stdin, never argv)
  scranton login gemini                    Store a Gemini API key
  scranton provider add <id> --base-url URL --api API [--models a,b | --discover] [--label L]
  scranton provider remove <id>
  scranton mcp list|path [--json]          Personal servers for MCP Code Mode or their configuration file
  scranton mcp add NAME < server.json      Add a trusted stdio or HTTP server from a JSON object on stdin
  scranton mcp enable|disable|remove NAME   Change a personal server for future runs
  scranton mcp test [NAME] [--json]        Check isolation and discover tools without calling them
  scranton logout <claude|chatgpt>          Remove one stored provider credential
  scranton accounts                        Show account status (no token refresh)
  scranton projects list|add <name> [--workspace PATH] [--create]|remove <id> [--delete-history]
  scranton dreaming status|preview|run|on|off|rollback --data DIR --project ID [--json]
                                           Local deterministic project memory (default off)
  scranton dreaming propose [--provider P --model M]|apply --proposal ID|reject --proposal ID|cancel
                                           Reviewed model reflection; requires --data DIR --project ID
  scranton skills status|on|off|learn --project ID [--data DIR] [--json]
                                           Pipeline skill library for a project (default: record
                                           run outcomes only); on takes [--mode auto|propose|observe]
  scranton skills journal [--limit N]|rollback [--to N] --project ID [--data DIR] [--json]
  scranton skills approve|reject|disable|lock|unlock --project ID --id SKILL [--data DIR] [--json]
  scranton context show --data DIR --project ID [--chat ID] [--model PROVIDER/MODEL] [--json]
  scranton context budget --data DIR --project ID (--percent N | --tokens N | --default) [--model PROVIDER/MODEL]
  scranton context notes --data DIR --project ID (--file FILE | --clear)
  scranton context share --data DIR --project ID on|off
  scranton context reset|restore --data DIR --project ID --chat ID
                                           Inspect and manage advisory project/chat context
  scranton chats <project>                 List threads in a project
  scranton agents                          List agents and effective settings
  scranton agent set-model <id> --provider P --model M [--thinking T]
  scranton agent remove-model <id>          Clear saved model and thinking
  scranton doctor [--workspace DIR] [--hive DIR]   Check Node, Git, sandbox, accounts, gates and folders
  scranton doctor --data DIR [--project ID | --workspace DIR]   Check registry settings and the selected project
  scranton help

Options:
  --conversation       Publish agent messages and a final reply (--no-conversation disables)
  --lead               run/demo: the Planner leads the whole run as one session and steers the
                       other agents with orchestration tools (--no-lead disables)
  --gates STAGES       Ordered gate ids, e.g. oscar+hank,angela (${ROLE_NAMES.oscar} and
                       ${ROLE_NAMES.hank} in parallel, then ${ROLE_NAMES.angela})
  --parallel N         Maximum concurrent milestone pipelines (default 3)
  --trusted-host       Explicitly trust host execution (worktrees remain isolated)
  --sandbox MODE       scranton (default) | docker | host (requires --trusted-host)
  --sandbox-image IMG  Docker image (config execution.sandbox.image; default ${DEFAULT_DOCKER_IMAGE})
  --sandbox-network N  allow (default) | none (bridge is an alias for allow)
  --step tool:T:I      approve: bind an answer to a tool step (required when a call ID repeats)
                       For a Code Mode request use the exact nested step tool:T:I:mcp:N
  --grant MODE         approve: narrow an access request to read (or retain requested write)
  --permissions MODE   ask (default) | auto | bypass; independent of sandbox mode
  --approve TOOLS      Comma-separated tools requiring human approval
  --approval-timeout S Approval deadline, integer 1..86400 seconds (default 600)
  --verbose            run/demo: also stream each agent's raw answer text
  --quiet              run/demo: hide tool lines; keep milestones, results and the reply
  --workspace DIR      Where the agents work (default ./workspace; demo: ./demo-workspace)
  --hive DIR           Mailbox + event directory (default ./hive)
  --data DIR           Project registry directory (or SCRANTON_DATA)
  --project ID         run: registered project; --chat ID continues a thread (task: a task chat)
  --thread-context FILE Internal bounded earlier-thread context
  --request-file FILE  run: UTF-8 (optional BOM) or BOM-marked UTF-16; leading { requires strict v1 envelope
                       Otherwise literal text, minus one final LF/CRLF/CR; nonblank, max 32768 chars / 262144 bytes
  --config FILE        Config file (default ./scranton.config.json)
  --no-plan            run: skip the Planner's planning, use one milestone for the whole request
  --max-cycles N       Cycle limit (safety), 1..50 (default 12)
  --max-stalled N      Stop after N cycles without progress, 1..10 (default 2)
  --milestone-tokens N Token budget per milestone, 0 = off (default 500000)
  --on-breaker P       ask | abort | skip | hive: what to do when a human is needed (default ask;
                       without a terminal "ask" aborts)
  --control            visualize: enable run, answer and stop routes
  --timeout-min N      Per-agent timeout in minutes (default 20)

Exit codes: 0 success, 1 partial/failed/aborted, 2 usage error, 130 interrupted with Ctrl+C.
Undo: 0 restored/listed, 1 conflicts or operational failure, 2 usage error.
Environment and .env: see .env.example. Precedence: flags > env > scranton.config.json > defaults.
`;

export const SHORT_HELP = `Scranton - a team of agents that plans, builds and tests your request

  scranton                                           In a terminal: chat with the agents about the current folder

Get started
  scranton login claude|chatgpt|gemini|antigravity   Sign in (or: login <provider> --api-key)
  scranton doctor                                    Check Git, sandbox, accounts, gates and folders
  scranton demo                                      Watch a full run with a scripted model

Work
  scranton auto "<request>"                          Choose Pipeline or Team for this request
  scranton goal "<objective>"                        Work toward a saved project goal with final QA verification
  scranton pipeline "<task>"                         Plan, edit, check and review the current folder (recommended)
  scranton run "<request>" --workspace DIR           Team: milestones, extra gates, long autonomous runs
  scranton task "<instruction>"                      Check, fix or configure this computer, no project needed
  scranton agent <id> "<task>"                       Run one agent alone (${BUILTIN_AGENT_IDS.join(', ')})
  scranton git                                       Stage, commit, inspect history and ask about changes
  scranton undo                                      Restore files changed by the last run
  scranton projects list|add|remove                  Projects; scranton chats <project> lists threads
  scranton dreaming status|run|on|off                Project memory (off by default)
  scranton skills status|on|off --project ID         Pipeline skills from past runs (records outcomes; learning off by default)

Watch
  scranton dashboard                                 Live terminal dashboard (second terminal)
  scranton visualize                                 Web dashboard at http://127.0.0.1:1725

Common run options
  --workspace DIR    Project folder (default ./workspace)
  --gates STAGES     Extra reviews, e.g. oscar+hank,angela
  --no-plan          Skip planning; one milestone for the whole request
  --verbose          Also stream raw agent text (--quiet hides tool lines)

More help: scranton help <command> (e.g. help run, help login), scranton help all
`;

// Topic help is cut from HELP so the two never disagree.
function helpText(topic) {
  if (!topic) return SHORT_HELP;
  if (topic === 'all') return HELP;
  const usage = HELP.slice(HELP.indexOf('Usage:\n') + 7, HELP.indexOf('\nOptions:'));
  const entries = [];
  let scope = '';
  for (const line of usage.split('\n')) {
    // The bare `scranton [options]` session line names no command, so it is no topic.
    const head = /^  scranton ([a-z][\w-]*)/.exec(line);
    if (head) entries.push({ command: head[1], lines: [line] });
    else if (line.startsWith('  Scope flags:')) scope = line;
    else if (line.trim() && entries.length) entries.at(-1).lines.push(line);
  }
  const lines = entries.filter((e) => e.command === topic).flatMap((e) => e.lines);
  if (scope && lines.some((line) => line.includes('[scope flags]'))) lines.push(scope);
  if (!lines.length) throw new UsageError(`No help for "${topic}". Commands: ${[...new Set(entries.map((e) => e.command))].join(', ')}; or: scranton help all`);
  const options = ['run', 'demo'].includes(topic) ? '\n' + HELP.slice(HELP.indexOf('Options:')) : '';
  return `Usage:\n${lines.join('\n')}\n${options}`;
}

const OPTIONS = {
  explain: { type: 'boolean' },
  'expect-test': { type: 'string', multiple: true },
  attempts: { type: 'string' },
  'goal-tokens': { type: 'string' },
  'extend-tokens': { type: 'string' },
  'acknowledge-uncertain': { type: 'boolean' },
  feedback: { type: 'string' },
  yes: { type: 'boolean' },
  no: { type: 'boolean' },
  quiet: { type: 'boolean' },
  verbose: { type: 'boolean' },
  grant: { type: 'string' },
  step: { type: 'string' },
  permissions: { type: 'string' },
  approve: { type: 'string' },
  'approval-timeout': { type: 'string' },
  json: { type: 'boolean' },
  'confirm-stopped': { type: 'boolean' },
  run: { type: 'string' },
  force: { type: 'boolean' },
  list: { type: 'boolean' },
  percent: { type: 'string' },
  tokens: { type: 'string' },
  default: { type: 'boolean' },
  file: { type: 'string' },
  clear: { type: 'boolean' },
  proposal: { type: 'string' },
  id: { type: 'string' },
  mode: { type: 'string' },
  to: { type: 'string' },
  limit: { type: 'string' },
  data: { type: 'string' },
  'single-hive': { type: 'boolean' },
  project: { type: 'string' },
  chat: { type: 'string' },
  create: { type: 'boolean' },
  'delete-history': { type: 'boolean' },
  'thread-context': { type: 'string' },
  'request-file': { type: 'string' },
  'legacy-workspace': { type: 'string' },
  'api-key': { type: 'boolean' },
  'base-url': { type: 'string' },
  api: { type: 'string' },
  models: { type: 'string' },
  discover: { type: 'boolean' },
  label: { type: 'string' },
  provider: { type: 'string' },
  model: { type: 'string' },
  thinking: { type: 'string' },
  gates: { type: 'string' },
  parallel: { type: 'string' },
  'trusted-host': { type: 'boolean' },
  sandbox: { type: 'string' },
  'sandbox-image': { type: 'string' },
  'sandbox-network': { type: 'string' },
  workspace: { type: 'string' },
  hive: { type: 'string' },
  config: { type: 'string' },
  conversation: { type: 'boolean' },
  'no-conversation': { type: 'boolean' },
  lead: { type: 'boolean' },
  'no-lead': { type: 'boolean' },
  'no-plan': { type: 'boolean' },
  patch: { type: 'boolean' },
  check: { type: 'string', multiple: true },
  'max-cycles': { type: 'string' },
  'max-stalled': { type: 'string' },
  'milestone-tokens': { type: 'string' },
  'on-breaker': { type: 'string' },
  'timeout-min': { type: 'string' },
  scenario: { type: 'string' },
  delay: { type: 'string' },
  once: { type: 'boolean' },
  ascii: { type: 'boolean' },
  port: { type: 'string' },
  host: { type: 'string' },
  control: { type: 'boolean' },
  origin: { type: 'string' },
  'target-port': { type: 'string' },
  'tls-cert': { type: 'string' },
  'tls-key': { type: 'string' },
  'listen-ip': { type: 'string' },
  help: { type: 'boolean', short: 'h' }
};

class UsageError extends Error {}

function toFlags(values) {
  return {
    conversation: values['no-conversation'] ? false : values.conversation,
    lead: values['no-lead'] ? false : values.lead,
    gates: values.gates,
    data: values.data,
    singleHive: values['single-hive'],
    parallel: values.parallel,
    trustedHost: values['trusted-host'],
    sandbox: values.sandbox,
    sandboxImage: values['sandbox-image'],
    sandboxNetwork: values['sandbox-network'],
    permissions: values.permissions,
    approve: values.approve,
    approvalTimeout: values['approval-timeout'],
    workspace: values.workspace,
    hive: values.hive,
    config: values.config,
    maxCycles: values['max-cycles'],
    maxStalled: values['max-stalled'],
    milestoneTokens: values['milestone-tokens'],
    onBreaker: values['on-breaker'],
    timeoutMin: values['timeout-min']
  };
}

function runOptions(config, values) {
  if (values['sandbox-image'] !== undefined && config.execution.sandbox.mode !== 'docker') throw new UsageError('--sandbox-image requires --sandbox docker');
  return config;
}

function policyOf(values, config) {
  const policy = values['on-breaker'] ?? config.onBreaker;
  if (!POLICIES.includes(policy)) throw new UsageError(`--on-breaker must be one of: ${POLICIES.join(', ')}`);
  return policy;
}

/** Runs the CLI and returns the exit code. */
export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, env = process.env, cwd = process.cwd(), auth, completeReflection, onGoalChat } = {}) {
  const startup = registerParentStartup({ env });
  let begun = false;
  const begin = async () => { begun = true; await startup.begin(); };
  const c = styler(stderr, env);
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    if (!positionals.length && !values.help && stdin.isTTY && stdout.isTTY) {
      const mod = await loadUiModule('src/session/index.js', 'interactive session', stderr);
      if (!mod) return 1;
      try { return await mod.runSession({ values, stdout, stderr, stdin, env, cwd }); }
      catch (err) { if (err instanceof SessionUsageError) throw new UsageError(err.message); throw err; }
    }
    const [command = 'help', ...rest] = positionals;
    if (command === 'help' || values.help) {
      stdout.write(helpText(command === 'help' ? rest[0] : command));
      return 0;
    }
    if (command === 'mcp') return await mcpCommand(rest, { env, stdin, stdout, values });
    if (values.explain && command !== 'auto') throw new UsageError('--explain is only valid for auto');
    if (command === 'auto') {
      const request = rest.join(' ');
      if (!request.trim() || request.length > 32768) throw new UsageError('auto needs a request of up to 32768 characters');
      const allowed = ['workspace', 'project', 'chat', 'data', ...(values.explain ? ['explain', 'json'] : ['yes'])];
      if (Object.keys(values).some(key => !allowed.includes(key)) ||
          (values.chat && !values.project) || (values.workspace && values.project)) throw new UsageError(helpText('auto').trim());
    }
    for (const flag of ['attempts', 'goal-tokens', 'expect-test', 'extend-tokens', 'feedback', 'acknowledge-uncertain']) {
      if (values[flag] !== undefined && command !== 'goal') throw new UsageError(`--${flag} is only valid for goal`);
    }
    if (command === 'relay') return await cmdRelay(rest, values, { stdout, stderr });
    if (['origin', 'target-port', 'tls-cert', 'tls-key', 'listen-ip'].some((key) => values[key] !== undefined)) throw new UsageError('Relay options are only valid for relay');
    if (values['single-hive'] && (values.data || values.project || values.chat)) throw new UsageError('--single-hive conflicts with registry options');
    // a Pipeline run always lives in a Registry project; without --data it uses the desktop app's projects
    const pipelineData = ['pipeline', 'auto'].includes(command) && !values['single-hive'] && !values.data && !env.SCRANTON_DATA ? defaultDataDir(env) : null;
    const registryRun = !values['single-hive'] && Boolean(values.data || env.SCRANTON_DATA || pipelineData) && (['run', 'pipeline', 'auto'].includes(command) || (command === 'agent' && Boolean(values.project)));
    const registrySettings = !values['single-hive'] && !values.hive && !values.config && Boolean(values.data || env.SCRANTON_DATA)
      && (['doctor', 'agents'].includes(command) || (command === 'agent' && ['set-model', 'remove-model'].includes(rest[0])));
    if (command === 'doctor' && values.project && (!registrySettings || values.workspace))
      throw new UsageError('Use doctor --data DIR --project ID to check a registered project, or --workspace DIR for a folder');
    if (command === 'agent' && !['set-model', 'remove-model'].includes(rest[0]) && values.data && !values.project && !values.workspace) throw new UsageError('agent with --data needs --project ID (or an explicit --workspace DIR); it would otherwise use ./workspace and ./hive');
    if (command === 'agent' && !registryRun && (values.project || values.chat)) throw new UsageError(values.project ? '--project requires --data or inherited SCRANTON_DATA' : '--chat requires --data DIR --project ID');
    if (command === 'run' && !registryRun && (values.project || values.chat)) {
      throw new UsageError(`--project and --chat require --data or inherited SCRANTON_DATA. Use: scranton run "<request>" --data ${quotePathArgument(terminalText(defaultDataDir(env)))} --project ${terminalText(values.project || '<id>')}${values.chat ? ` --chat ${terminalText(values.chat)}` : ''}`);
    }
    if (values['confirm-stopped'] && command !== 'recover') throw new UsageError('--confirm-stopped is only valid for recover');
    if (values['request-file'] !== undefined && command !== 'run' && command !== 'agent') throw new UsageError('--request-file is only valid for run');
    if (['run', 'force'].some((key) => values[key] !== undefined) && command !== 'undo') throw new UsageError('--run, --force and --list are only valid for undo');
    if (values.list !== undefined && command !== 'undo' && command !== 'task') throw new UsageError('--list is only valid for undo and task');
    if ((values.patch !== undefined || values.check !== undefined) && command !== 'pipeline') throw new UsageError('--patch and --check are only valid for pipeline');
    if (((values.yes !== undefined && !['pipeline', 'auto'].includes(command)) || values.no !== undefined) && command !== 'approve') throw new UsageError('--yes and --no are only valid for approve');
    if (values.step !== undefined && (command !== 'approve' || !agentRuntime.validApprovalStep(values.step))) throw new UsageError('--step tool:T:I requires approve and a numeric turn and index (MCP adds :mcp:N)');
    if (values.grant !== undefined && (command !== 'approve' || !values.yes || !['read', 'write'].includes(values.grant))) throw new UsageError('--grant read|write requires approve --yes');
    if (command === 'approve' || command === 'watch') return await cmdDurable(command, rest, values, { stdout, stderr, stdin, env, cwd });
    if (command === 'git') return await cmdGit(rest, values, { cwd, env, stdout, stderr });
    if (command === 'recover') return await cmdRecover(rest, values, { stdout, stderr, env, cwd });
    if (command === 'undo') return await cmdUndo(rest, values, { stdout, stderr, env, cwd });
    if (values['request-file'] !== undefined && rest.length > (command === 'agent' ? 1 : 0)) throw new UsageError('Use either a positional request or --request-file, not both');
    if (registrySettings || ['run', 'auto', 'task', 'goal'].includes(command)) {
      // Keep workspace dotenv values out of the inherited environment used by later runs.
      loadDotEnv(registryRun || registrySettings || command === 'task' || command === 'goal' ? PACKAGE_ROOT : cwd, (file) => { env = { ...parseEnv(readFileSync(file, 'utf8')), ...env }; });
    } else loadDotEnv(cwd);
    const automatic = request => routeDecision(request, async () => (await probePipeline({ env })).available);
    if (command === 'auto' && values.explain) {
      const result = await automatic(rest.join(' '));
      stdout.write((values.json ? JSON.stringify(result) : `${result.engine === 'team' ? 'Team' : 'Pipeline'} · ${result.reason}`) + '\n');
      return 0;
    }
    if (command === 'goal') {
      const io = { stdout, stderr, stdin, env, cwd, begin, onGoalChat,
        validateGoalStart: flags => registryRunOptions(flags, env, flags.workspace, undefined) };
      try {
        return await cmdGoal(rest, values, io, (goal, flags) =>
          cmdRun(goal.objective, flags, { dataDir: flags.data }, io, goal));
      } catch (err) { if (err instanceof PipelineUsageError) throw new UsageError(err.message); throw err; }
    }
    if (command === 'task') return await cmdTask(rest.join(' '), values, { stdout, stderr, stdin, env, cwd, begin });
    if (command === 'dreaming') return await cmdDreaming(rest, values, { stdout, env, cwd, auth, completeReflection });
    if (command === 'context') return await cmdContext(rest, values, { stdout, env, cwd });
    if (command === 'skills') {
      try { return await cmdSkills(rest, values, { stdout, stderr, env, cwd }); }
      catch (err) { if (err instanceof SkillsUsageError) throw new UsageError(err.message); throw err; }
    }
    if (['accounts', 'login', 'logout', 'provider'].includes(command)) {
      return await cmdAuth(command, rest, values, { stdout, stderr, stdin, auth: auth ?? createAuthService({ env }) });
    }
    const scoped = registryRun || registrySettings;
    const flags = toFlags(values);
    if (scoped) {
      flags.data = path.resolve(cwd, values.data || env.SCRANTON_DATA || pipelineData);
      flags.config = undefined;
      if (registrySettings && values.workspace) flags.workspace = path.resolve(cwd, values.workspace);
    }
    const config = runOptions(loadConfig({ validateWorkflow: !['doctor', 'agents', 'agent', 'visualize', 'app-server'].includes(command),
      cwd: scoped ? PACKAGE_ROOT : cwd, env, flags }), values);
    if (command === 'run' && config.dataDir && !registryRun) throw new UsageError('Registry runs require --data or inherited SCRANTON_DATA; workspace configuration is not trusted');
    if (command === 'agents') {
      stdout.write('ID | Name | Title | Kind | Model | Model Source | Prompt Source\n');
      for (const r of agentCatalog(config).roles) stdout.write(`${r.id} | ${r.name} | ${r.title} | ${r.kind} | ${r.model.value ? r.model.value.provider + '/' + r.model.value.model : 'Automatic'} | ${r.model.source} | ${r.prompt.source}\n`);
      return 0;
    }
    if (command === 'agent' && ['set-model', 'remove-model'].includes(rest[0])) {
      if (rest.length !== 2) throw new UsageError('agent set-model|remove-model requires one agent ID');
      const patch = rest[0] === 'remove-model' ? { model: null, thinking: null } : { model: { provider: values.provider, model: values.model }, ...(values.thinking !== undefined ? { thinking: values.thinking } : {}) };
      saveAgent(config, rest[1], patch);
      stdout.write('Agent settings saved.\n'); return 0;
    }
    if (command === 'agent' && !BUILTIN_AGENT_IDS.includes(rest[0])) throw new UsageError(`agent must be one of: ${BUILTIN_AGENT_IDS.map(roleWithId).join(', ')}`);
    const io = { stdout, stderr, stdin, env, cwd, begin };
    switch (command) {
      case 'projects':
      case 'chats':
        return cmdProjects(command, rest, values, config, io);
      case 'run':
        return await cmdRun(rest.join(' '), values, config, io);
      case 'auto': {
        const request = rest.join(' ');
        const autoIo = { ...io, continueCommand: 'auto' };
        const { engine, reason } = await automatic(request);
        stderr.write(`Selected ${engine === 'team' ? 'Team' : 'Pipeline'} for this request. ${reason}\n`);
        try {
          if (engine === 'pipeline') return await cmdPipeline(request, values, config, autoIo);
          const registry = createProjectRegistry({ dataDir: config.dataDir });
          const project = values.project || workspaceProject(registry, path.resolve(cwd, values.workspace ?? '.'), stdout).id;
          return await cmdRun(request, { ...values, workspace: undefined, project }, config, autoIo);
        } catch (err) { if (err instanceof PipelineUsageError) throw new UsageError(err.message); throw err; }
      }
      case 'pipeline':
        try { return await cmdPipeline(rest.join(' '), values, config, io); }
        catch (err) { if (err instanceof PipelineUsageError) throw new UsageError(err.message); throw err; }
      case 'agent':
        return await cmdAgent(rest[0], values['request-file'] !== undefined ? requestFromFile(values, cwd) : rest.slice(1).join(' '), values, config, io);
      case 'demo':
        return await cmdDemo(values, io);
      case 'dashboard':
        return await cmdDashboard(values, config, io);
      case 'app-server':
        return await cmdVisualize(values, config, io, true);
      case 'visualize':
        return await cmdVisualize(values, config, io);
      case 'doctor':
        if (values.project) config.workspace = createProjectRegistry({ dataDir: config.dataDir }).getProject(values.project).workspace;
        else if (registrySettings && !values.workspace) config.workspace = null;
        return await runDoctor({ config, env, stdout, auth });
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err.status || err instanceof UsageError || err instanceof ConfigError || err?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      const message = err?.code?.startsWith?.('ERR_PARSE_ARGS') && ['login', 'provider'].includes(argv[0])
        ? 'Invalid authentication options; enter keys through hidden prompt or stdin, never argv'
        : err.message;
      stderr.write(`${c.red('scranton:')} ${message}\n`);
      // State/availability refusals (status errors) are not typing mistakes.
      if ((err instanceof UsageError || err?.code?.startsWith?.('ERR_PARSE_ARGS')) || (err instanceof ConfigError && err.usage)) stderr.write('Run "scranton help" for usage.\n');
      return 2;
    }
    throw err;
  } finally {
    if (!begun) await startup.refuse();
  }
}

/** Runs must finish child cleanup before returning, even after repeated Ctrl+C. */
function onInterrupt(handler, repeated = () => process.exit(130)) {
  let pressed = false;
  const listener = () => {
    if (pressed) return repeated();
    pressed = true;
    handler();
  };
  process.on('SIGINT', listener);
  return () => process.off('SIGINT', listener);
}

async function execute(orchestrator, request, { stderr, stdout = orchestrator.stdout, stdin = process.stdin, quiet = false, env = process.env, acquire = acquireRunLease, scope, onResult }) {
  const hiveDir = orchestrator.config.hiveDir;
  const dispose = guardParent({ hiveDir, env, abort: (reason) => orchestrator.abort(reason) });
  let lease;
  let clean = false;
  let stopHeartbeat, approvalOwner;
  let cleanupReason = 'Run ended without verified cleanup';
  try {
    if (env.SCRANTON_PARENT_GUARD !== '1') {
      const info = { runId: orchestrator.runId, startedAt: new Date().toISOString(), request, workspace: orchestrator.config.workspace };
      try { lease = acquire(hiveDir, info); }
      catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const orphan = orphanSnapshot(hiveDir), undo = readRunLease(hiveDir)?.mode === 'undo';
        if (!cliRecoveryStatus(hiveDir).automatic) throw err;
        try { await recoverOrphan(hiveDir, orphan.runId, "Interrupted: the run's process ended without finishing", undefined, { automatic: true, local: true }); }
        catch (recovery) { err.recoveryError = recovery.message; throw err; }
        stderr.write(undo ? 'Released interrupted undo; starting a new run.\n' : `Recovered interrupted run ${terminalText(orphan.runId)}; starting a new run.\n`);
        lease = acquire(hiveDir, info);
      }
    }
    const owner = lease ?? readRunLease(hiveDir);
    const token = lease?.token ?? env.SCRANTON_RUN_LEASE;
    if (!token || owner?.token !== token || owner.runId !== orchestrator.runId) {
      throw Object.assign(Error('Run ownership cannot be verified. No work was started.'), { status: 409 });
    }
    stopHeartbeat = startRunHeartbeat(hiveDir, token);
    approvalOwner = ownerRevision(owner);
  } catch (err) {
    dispose();
    if (lease) releaseRunLease(hiveDir, lease.token);
    if (err.code === 'EEXIST') {
      const orphan = orphanSnapshot(hiveDir, err.recoveryError);
      if (readRunLease(hiveDir)?.mode === 'undo') { stderr.write(`scranton: An undo is running in this chat; wait for it to finish or recover it before starting a run.\n${recoveryObservation(hiveDir, scope)}\n`); return 1; }
      stderr.write(`scranton: Hive is already owned by another run or recovery is required. Owner state: ${orphan?.owner ?? 'unknown'}; run: ${terminalText(orphan?.runId ?? 'unverifiable')}. Ownership was not changed.\n${recoveryObservation(hiveDir, scope)}\n${orphan?.recoveryError ? terminalText(orphan.recoveryError) + '\n' : ''}Inspect/recover: scranton recover ${formatCommandScope(hiveDir, scope)}\n`);
      return 1;
    }
    throw err;
  }
  const off = onInterrupt(() => {
    stderr.write('\nInterrupting - stopping the active agent...\n');
    orchestrator.abort();
  }, () => stderr.write('Still stopping - waiting for agent process-tree cleanup before exiting.\n'));
  const started = Date.now();
  const livePrefix = agentRuntime.agentHiveScopePrefix(hiveDir);
  const live = startCliLive({ openClient: () => createDurableClient({ hiveDir, env }),
    workflows: async client => {
      const rows = await client.listWorkflows({ executorId: `run:${orchestrator.runId}` });
      return rows.flatMap(row => {
        if (!row.workflowId.startsWith(livePrefix)) return [];
        const ids = parseAgentIdentity(row);
        return ids?.runId === orchestrator.runId ? [{ ...row, agent: ids.instanceId }] : [];
      });
    },
    stdout, stderr, stdin, quiet, hiveDir, scope: formatCommandScope(hiveDir, scope) });
  try {
    if (env.SCRANTON_PARENT_GUARD !== '1') {
      const shared = orchestrator.config.execution?.isolation !== 'worktree';
      if (shared) stderr.write('This mode writes directly into the workspace; no restore point is kept.\n');
      else if (!orchestrator.standaloneAgent) {
        const state = await workspaceState(orchestrator.config.workspace);
        stderr.write(`Starting from the current files${state.git ? ' (Git repository; Git is not touched)' : ''}; scranton undo restores pre-run files (limits apply).\n`);
      }
    }
    const result = await orchestrator.run(request, { approvalOwner });
    clean = result.cleanupComplete !== false && orchestrator.cleanupComplete !== false;
    cleanupReason = result.summary || cleanupReason;
    onResult?.(result, orchestrator.goalVerification?.text);
    if (orchestrator.standaloneAgent) {
      orchestrator.stdout.write(`${result.text ?? ''}\nkeyword: ${result.keyword ? `[${result.keyword}]` : '(none)'}\n`);
      if (result.status === 'failed') stderr.write(`scranton: ${result.summary}\n`);
    }
    if (env.SCRANTON_PARENT_GUARD !== '1') stderr.write(terminalText(formatRunSummary(orchestrator, result, Date.now() - started, scope, { session: env.SCRANTON_SESSION === '1' && !orchestrator.verifyGoal })));
    if (result.status === 'success') return 0;
    return result.status === 'aborted' && result.signaled ? 130 : 1;
  } finally {
    await live.stop();
    off();
    try { stopHeartbeat(clean ? undefined : orchestrator.cleanupReason ?? cleanupReason); }
    finally { dispose({ clean }); }
    if (clean && lease) releaseRunLease(hiveDir, lease.token);
  }
}

function maintenanceHive(command, values, { env, cwd }, siblings = []) {
  const registryMode = Boolean(values.project || values.chat || values.data || env.SCRANTON_DATA) && !values.hive;
  let hiveDir, scope, demoWorkspace;
  if (registryMode) {
    if (!values.chat) throw new UsageError(`Registry ${command} requires --project ID --chat ID (or --chat ID for a task chat)`);
    // --chat without --project names a task chat.
    const projectId = values.project ?? TASKS;
    const registry = createProjectRegistry({ dataDir: path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env)) });
    const chat = registry.getChat(projectId, values.chat);
    if (command === 'undo' && !values.list && projectId !== TASKS && pipelinePending(registry.dataDir, chat)) throw new UsageError('A Pipeline run is active in this chat');
    if (command !== 'recover' && chat.engine === 'pipeline' && !chat.mixed) throw new UsageError('This chat uses the pipeline engine');
    hiveDir = chat.hiveDir;
    scope = { dataDir: registry.dataDir, projectId, chatId: chat.id };
    if (command === 'undo') demoWorkspace = id => registry.demoWorkspace(projectId, chat.id, id);
    if (projectId !== TASKS) siblings.push(...registry.listChats(projectId).filter((c) => c.id !== chat.id).map((c) => c.hiveDir));
  } else {
    if (values.hive && (values.data || values.project || values.chat)) throw new UsageError(`Use --hive or registry ${command} options, not both`);
    hiveDir = loadConfig({ cwd, env, flags: { ...toFlags(values), singleHive: true }, validateWorkflow: false }).hiveDir;
  }
  return { hiveDir, scope, demoWorkspace };
}

async function cmdGit([action = 'status', ...args], values, { cwd, env, stdout, stderr }) {
  if (Object.keys(values).some((key) => !['workspace', 'project', 'data', 'json'].includes(key)) || values.workspace && values.project) {
    throw new UsageError('Use --workspace DIR or --project ID with optional --data DIR and --json.');
  }
  const dataDir = path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env));
  const workspace = values.project ? createProjectRegistry({ dataDir }).getProject(values.project).workspace : path.resolve(cwd, values.workspace ?? '.');
  const abort = new AbortController(), stop = () => abort.abort();
  process.once('SIGINT', stop);
  try {
    const result = await projectGit(workspace, action, args, { env, dataDir, registered: Boolean(values.project), signal: abort.signal });
    let output = result.text || 'No changes.';
    if (action === 'status') {
      const files = result.files?.map((f) => `${f.index}${f.worktree} ${JSON.stringify(f.path)}`);
      output = result.repository ? [result.branch, ...(files.length ? files : ['Working tree clean.'])].join('\n')
        : 'No Git repository in this folder. Use scranton git init to create one.';
    }
    if (action === 'log') {
      const rows = result.commits.map((c) => `${c.id.slice(0, 12)}  ${c.date.slice(0, 10)}  ${c.author}  ${c.subject}`);
      if (result.next !== null) rows.push(`More: scranton git log ${result.next}`);
      output = rows.join('\n') || 'No commits yet.';
    }
    stdout.write((values.json ? JSON.stringify(result) : terminalText(output).trimEnd()) + '\n');
    return 0;
  } catch (err) {
    if (abort.signal.aborted) return 130;
    stderr.write(`scranton: ${terminalText(err.message)}\n`);
    return err.status === 400 ? 2 : 1;
  } finally { process.off('SIGINT', stop); }
}

async function cmdDurable(command, args, values, io) {
  if (args.length !== (command === 'approve' ? 2 : 1)) throw new UsageError(`${command} requires ${command === 'approve' ? '<workflowId> <callId> --yes|--no' : '<workflowId>'}`);
  if (command === 'approve' && Boolean(values.yes) === Boolean(values.no)) throw new UsageError('approve requires exactly one of --yes or --no');
  const { hiveDir, scope } = maintenanceHive(command, values, io);
  const client = await createDurableClient({ hiveDir, env: io.env });
  let off = () => {}, watchdog;
  try {
    const workflowId = args[0];
    const workflows = await client.listWorkflows({ workflowId });
    const workflow = workflows.find(row => row.workflowId === workflowId && row.name === 'scranton.agent.v1');
    const agent = workflow && inAgentScope(workflow, agentRuntime.agentHiveScopePrefix(hiveDir), scope);
    if (!agent) throw Error('Unknown workflow in this Hive');
    if (command === 'approve') {
      const detail = await pendingApproval(client, workflowId, args[1], values.step, hiveDir);
      const confirmed = await submitApproval(client, workflowId, { ...detail, grant: values.grant }, Boolean(values.yes), 'human-cli');
      if (!confirmed) {
        io.stdout.write('Answer submitted. The recorded decision is unconfirmed. Check the tool result.\n');
        return 0;
      }
      io.stdout.write(`${values.yes ? 'Approval' : 'Denial'} sent for tool call ${safeTerminal(args[1])} (${detail.step}).\n`);
      return 0;
    }
    let interrupted = false, deadRun = false, checking = false;
    off = onInterrupt(() => { interrupted = true; void client.shutdown(); });
    watchdog = setInterval(async () => {
      if (checking || interrupted || deadRun) return;
      checking = true;
      try {
        if (runInterrupted(hiveDir, agent.runId)) {
          const current = await client.retrieveWorkflow(workflowId).getStatus();
          if (!terminal(current?.status)) { deadRun = true; await client.shutdown(); }
        }
      } catch { /* The stream reader owns transport errors. */ }
      finally { checking = false; }
    }, 100);
    try { await streamAnswer(client, workflowId, { stdout: io.stdout, agent: workflowId }); }
    catch (error) { if (!interrupted && !deadRun) throw error; }
    if (interrupted) return 130;
    if (deadRun) { io.stderr.write('Workflow ended: interrupted\n'); return 1; }
    const status = await client.retrieveWorkflow(workflowId).getStatus();
    io.stderr.write(`Workflow ended: ${status?.status ?? 'unknown'}\n`);
    return status?.status === 'SUCCESS' ? 0 : 1;
  } catch (error) { io.stderr.write(`scranton: ${safeTerminal(error.message)}\n`); return 1; }
  finally { clearInterval(watchdog); off(); if (!client.closed) await client.shutdown(); }
}

async function cmdUndo(args, values, io) {
  if (args.length) throw new UsageError('undo takes no positional arguments');
  if (values.list && (values.run !== undefined || values.force)) throw new UsageError('--list cannot be combined with --run or --force');
  if (values.run !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(values.run)) throw new UsageError('Invalid restore point identifier');
  const siblings = [];
  const target = maintenanceHive('undo', values, io, siblings), { hiveDir } = target;
  const scope = formatCommandScope(hiveDir, target.scope);
  try {
    if (values.list) {
      const points = listRestorePoints(hiveDir, target);
      io.stdout.write(terminalText(points.length ? points.map((p) => {
        if (p.unreadable) return `${p.runId} | unreadable`;
        const missing = `no backup for ${p.unrestorable} file${p.unrestorable === 1 ? '' : 's'}`;
        const state = p.remaining ? p.undone ? `partly undone (${p.undone} of ${p.files})` : 'files still to undo' : p.undone ? 'undone' : `nothing can be undone (${missing})`;
        const backup = p.unrestorable && (p.remaining || p.undone) ? `; ${missing}` : '';
        return `${p.runId} | ${p.createdAt} | ${p.files} files | ${p.remaining} remaining | ${state}${backup}${p.sample ? ' | private demo' : ''}`;
      }).join('\n') + '\n' : 'No restore points available.\n'));
      return 0;
    }
    const result = await undoRun({ hiveDir, runId: values.run, force: values.force ?? false, siblings, demoWorkspace: target.demoWorkspace });
    io.stdout.write(terminalText(`Undo run: ${result.runId}\n${result.restored.map((p) => `Restored: ${p}\n`).join('')}${result.removed.map((p) => `Removed: ${p}\n`).join('')}`));
    if (!result.restored.length && !result.removed.length && result.conflicts.length && result.conflicts.every((c) => c.code === 'unrestorable')) io.stdout.write(`Nothing could be undone: no backup for ${result.conflicts.length} file${result.conflicts.length === 1 ? '' : 's'}.\n`);
    for (const warning of result.warnings) io.stderr.write(terminalText(`Warning: ${warning}\n`));
    for (const c of result.conflicts) io.stderr.write(terminalText(`${c.code === 'blocked' ? 'Blocked' : 'Conflict'}: ${c.path}: ${c.reason}${c.code === 'changed' ? `; to overwrite later edits: scranton undo ${scope} --run ${result.runId} --force` : c.code === 'blocked' ? '' : '; --force cannot bypass safety or backup limits'}.\n`));
    return result.conflicts.length ? 1 : 0;
  } catch (err) {
    const next = /another chat of this project/i.test(err.message) ? 'wait for or stop the run in the other chat; recover that chat only if its process is gone'
      : /An undo is already running/i.test(err.message) ? `wait for the undo to finish; only if its process is gone: scranton recover ${scope}`
      : `inspect with ${/this chat|needs recovery/i.test(err.message) ? `scranton recover ${scope}` : `scranton undo ${scope} --list`}`;
    io.stderr.write(`scranton: ${terminalText(err.message).replace(/[\r\n]+/g, ' ')}; ${next}.\n`);
    return 1;
  }
}

function recoveryObservation(hiveDir, scope) {
  const s = cliRecoveryStatus(hiveDir);
  return `Owner check: ${s.owner === 'gone' ? 'process not found here' : `owner ${s.owner}`}; heartbeat ${s.seconds === null ? 'age unknown' : `${s.seconds} seconds old`}; host: ${terminalText(s.host ?? 'not recorded')}. Please wait and retry, or use scranton recover ${formatCommandScope(hiveDir, scope)} --confirm-stopped after making sure nothing of that run is still running.`;
}

async function cmdRecover(args, values, { stdout, stderr, env, cwd }) {
  if (args.length) throw new UsageError('recover takes no positional arguments');
  const { hiveDir, scope } = maintenanceHive('recover', values, { env, cwd });
  const orphan = orphanSnapshot(hiveDir);
  if (!orphan) { stdout.write('No run owns this Hive; no recovery needed.\n'); return 0; }
  const lease = readRunLease(hiveDir);
  if (!orphan.runId) { stderr.write('scranton: The owner record is unreadable; follow the manual procedure in docs/CONTROL.md, section 6 (Unreadable owner record).\n'); return 1; }
  stdout.write(terminalText(`Run: ${orphan.runId ?? 'unverifiable'}; Owner state: ${orphan.owner}; last heartbeat: ${orphan.heartbeatAt ?? 'none'}; stop requested: ${orphan.stopRequestedAt ?? 'none'}\n`));
  if (orphan.recoveryError) stderr.write(terminalText(orphan.recoveryError) + '\n');
  if (orphan.owner === 'alive') { stderr.write('The run is still running. Request a stop instead.\n'); return 1; }
  if (!values['confirm-stopped'] && !cliRecoveryStatus(hiveDir).automatic) {
    stderr.write(recoveryObservation(hiveDir, scope) + '\n');
    return 1;
  }
  try {
    const manual = Boolean(values['confirm-stopped']);
    const warnings = await recoverOrphan(hiveDir, orphan.runId, manual ? 'Released by the user' : "Interrupted: the run's process ended without finishing", undefined, { automatic: !manual, local: true });
    for (const warning of warnings) stderr.write(`Warning: ${terminalText(warning)}\n`);
    stdout.write(lease?.mode === 'pipeline' ? 'Released interrupted Pipeline ownership.\n' : lease?.mode === 'undo' ? 'Released interrupted undo; run history was not changed.\n' : `Recovered run ${terminalText(orphan.runId)}; recorded as aborted.\n`);
    return 0;
  } catch (err) {
    stderr.write(`scranton: ${terminalText(err.message)}\nOwnership was retained. Inspect with scranton recover ${formatCommandScope(hiveDir, scope)}; use --confirm-stopped only after independently confirming all prior processes/containers have stopped.\n`);
    return 1;
  }
}

async function readApiKey(stdin, stderr) {
  if (!stdin.isTTY) {
    let text = '';
    for await (const chunk of stdin) { text += chunk; if (text.length > 4098) throw Error('API key input too long'); }
    return text.trim();
  }
  if (typeof stdin.setRawMode !== 'function') throw Error('Hidden input unavailable');
  stderr.write('API key (hidden): ');
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true); stdin.resume();
  try {
    return await new Promise((resolve, reject) => {
      let text = '';
      const done = (error) => { stdin.off('data', data); stdin.off('end', end); stdin.off('error', failed); error ? reject(error) : resolve(text); };
      const end = () => done(Error('Input closed'));
      const failed = () => done(Error('Input failed'));
      const data = (chunk) => {
        for (const char of chunk.toString()) {
          if (char === '\r' || char === '\n') return done();
          if (char === '\x03') return done(Error('Cancelled'));
          if (char === '\x7f' || char === '\b') text = text.slice(0, -1);
          else text += char;
          if (text.length > 4096) return done(Error('API key input too long'));
        }
      };
      stdin.on('data', data); stdin.once('end', end); stdin.once('error', failed);
    });
  } finally { stdin.setRawMode(wasRaw); stdin.pause(); stderr.write('\n'); }
}

async function cmdAuth(command, args, values, { stdout, stderr, stdin, auth }) {
  const aliases = { claude: 'anthropic', chatgpt: 'openai', anthropic: 'anthropic', openai: 'openai', gemini: 'google', google: 'google', antigravity: 'google-antigravity' };
  if (command === 'accounts') {
    if (args.length) throw new UsageError('accounts takes no arguments');
    const accounts = await auth.listAccounts();
    for (const account of accounts) stdout.write(`${account.label}: ${account.status} (${account.kind ?? 'none'})${account.renewFailedAt ? ` - renewal failed ${account.renewFailedAt}; sign in again` : account.renewsOnUse ? ' - renews automatically on use' : account.expiresAt ? ` - access token expires ${account.expiresAt}` : ''}${account.detail ? ` - ${account.detail}` : ''}\n`);
    return accounts.some((account) => account.status === 'error') ? 1 : 0;
  }
  if (command === 'provider') {
    const [action, id] = args;
    if (args.length !== 2 || !['add', 'remove'].includes(action) || !/^[a-z][a-z0-9-]{1,31}$/.test(id)) throw new UsageError('provider needs add|remove and a provider ID');
    if (action === 'add' && (!values['base-url'] || !values.api || Boolean(values.models) === Boolean(values.discover))) throw new UsageError('provider add requires --base-url, --api and exactly one of --models or --discover');
    try {
      if (action === 'remove') await auth.removeProvider(id);
      else {
        const key = await readApiKey(stdin, stderr);
        const definition = { id, label: values.label ?? id, baseUrl: values['base-url'], api: values.api };
        const models = values.discover ? (await auth.discoverModels({ ...definition, key })).models : values.models.split(',').map((id) => ({ id: id.trim() }));
        await auth.addProvider({ ...definition, models, key });
      }
      stdout.write(action === 'add' ? 'Provider added. API keys are long-lived and readable by the launched agent.\n' : 'Managed provider removed.\n');
      return 0;
    } catch (err) { stderr.write(`${err.status ? err.message : 'Control operation failed'}\n`); return 1; }
  }
  const provider = Object.hasOwn(aliases, args[0]) ? aliases[args[0]] : args[0];
  if (args.length !== 1 || typeof provider !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(provider)) throw new UsageError(`${command} needs one provider ID`);
  if (command === 'login' && (values['api-key'] || provider === 'google')) {
    try {
      await auth.setApiKey(provider, await readApiKey(stdin, stderr));
      stdout.write('API key stored. API keys are long-lived and readable by the launched agent.\n'); return 0;
    } catch (err) { stderr.write(`${err.status ? err.message : 'Control operation failed'}\n`); return 1; }
  }
  if (command === 'login' && !['anthropic', 'openai', 'google-antigravity'].includes(provider)) throw new UsageError('Use --api-key for this provider');
  if (command === 'logout') {
    try { await auth.logout(provider); stdout.write('Stored credential removed. Environment API keys, if set, remain active.\n'); return 0; }
    catch (err) { stderr.write(`${err.status ? err.message : 'Control operation failed'}\n`); return 1; }
  }
  const lines = [];
  const rl = createInterface({ input: stdin });
  rl.on('line', (line) => lines.push(line));
  let lastUrl, lastState;
  const { id } = auth.startLogin(provider);
  const off = onInterrupt(() => { void auth.cancel(id); });
  try {
    for (;;) {
      const session = auth.getLogin();
      if (session.authUrl && session.authUrl !== lastUrl) { lastUrl = session.authUrl; stdout.write(`Sign in: ${lastUrl}\n`); }
      if (session.state === 'waiting_code' && lastState !== session.state) stdout.write('Paste the authorization code / final redirect URL, or complete sign-in in your browser:\n');
      lastState = session.state;
      if (session.state === 'waiting_code' && lines.length) auth.input(id, lines.shift());
      if (['done', 'failed', 'cancelled'].includes(session.state)) {
        await auth.waitForLogin();
        stdout.write(`${session.state === 'done' ? 'Signed in.' : session.error ?? 'Sign-in cancelled.'}\n`);
        return session.state === 'done' ? 0 : 1;
      }
      await sleep(50);
    }
  } catch { stderr.write('Sign-in failed; try again.\n'); return 1; }
  finally { off(); rl.close(); await auth.close(); }
}

function dreamingSummary(action, result, values) {
  const r = result.reflection, scope = `--data ${quotePathArgument(values.data)} --project ${values.project}`;
  const lines = [`Dreaming ${action}: ${result.state}`,
    `  Automatic sweeps: ${result.enabled ? 'on' : 'off'}; Pipeline retry recommendations are ${result.applyPolicy ? 'enabled' : 'off'}`,
    `  Notes: ${result.counts.promoted} from run history, ${r.memory.length} from model reflection`,
    `Reflection: ${r.state}${r.proposal ? `; proposalId: ${r.proposal.id}` : ''}.`];
  if (result.cleanupWarning) lines.push('  ' + result.cleanupWarning);
  if (result.cancelRequested) lines.push('  Cancellation requested. Waiting for the reflection process to stop.');
  if (r.error) lines.push(`  ${r.error}`);
  if (r.usage) lines.push(`  Last call: ${r.usage.inputTokens} input + ${r.usage.outputTokens} output tokens${r.usage.costUsd !== undefined ? `, ${formatCost(r.usage.costUsd)}` : ''}`);
  if (r.proposal) {
    for (const op of r.proposal.operations) lines.push(`  ${op.action} ${op.type ?? ''}: ${op.title ?? op.targetIds.join(', ')}${op.text ? ` - ${op.text}` : ''}`.replace(/ +:/, ':'));
    lines.push(`  Review: scranton dreaming apply|reject ${scope} --proposal ${r.proposal.id}`);
  }
  for (const note of [...r.limitations, ...result.limitations]) lines.push(`  Note: ${note === REPLAY_LIMITS ? 'run-history notes come from replaying past runs; they are hints, not proof of what works.' : note}`);
  return lines.join('\n') + '\n';
}

async function cmdDreaming(args, values, { stdout, env, cwd, auth, completeReflection }) {
  if (args.length !== 1 || !['status', 'preview', 'run', 'on', 'off', 'rollback', 'propose', 'apply', 'reject', 'cancel'].includes(args[0]) || !(values.data || env.SCRANTON_DATA) || !values.project || values['single-hive']) throw new UsageError('dreaming requires status|preview|run|on|off|rollback|propose|apply|reject|cancel --data DIR --project ID (Registry projects only)');
  const registry = createProjectRegistry({ dataDir: path.resolve(cwd, values.data || env.SCRANTON_DATA) });
  const dream = registry.dreaming(values.project, { completeReflection });
  const ownAuth = !auth && args[0] === 'propose' ? createAuthService({ env }) : null;
  try {
    const action = args[0];
    if (['apply', 'reject'].includes(action) && !values.proposal) throw new UsageError('--proposal ID is required');
    if (!['apply', 'reject'].includes(action) && values.proposal) throw new UsageError('--proposal is only valid for apply/reject');
    const snapshot = action === 'propose' ? dream.schedule() : null;
    const selection = values.provider === undefined ? values.model ?? snapshot?.reflectionModel : `${values.provider}/${values.model ?? ''}`;
    if (action === 'propose' && !selection) throw new UsageError('dreaming propose needs a model, e.g. --model openai/gpt-6-luna (any signed-in provider/model works)');
    let model = null;
    if (action === 'propose') {
      try { model = await resolveReflectionModel(auth ?? ownAuth, selection); }
      catch (error) {
        if (error.status === 400 && typeof selection === 'string' && selection.includes('/')) error.message = `${terminalText(selection)} is not available: sign in to its provider first (scranton accounts shows status).\n${LOGIN_HINT}`;
        throw error;
      }
    }
    // In the interactive session a second Ctrl+C must not exit the process that hosts it.
    const off = action === 'propose' ? onInterrupt(() => { void dream.cancelReflection(); }, env.SCRANTON_SESSION === '1' ? () => {} : undefined) : () => {};
    let result;
    try { result = action === 'propose' ? await dream.propose({ model }, snapshot.revision)
      : action === 'apply' ? dream.applyProposal(values.proposal)
      : action === 'reject' ? dream.rejectProposal(values.proposal)
      : action === 'cancel' ? dream.cancelReflection()
      : action === 'on' || action === 'off' ? dream.configure({ enabled: action === 'on' }) : dream[action === 'run' ? 'sweep' : action](); }
    finally { off(); }
    stdout.write(values.json ? JSON.stringify(result) + '\n' : dreamingSummary(action, result, values));
    return 0;
  } finally { await dream.close(); await ownAuth?.close(); }
}

const terminalText = (text) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufe0e\ufe0f\u2028\u2029]/g, '');

async function teamRecipients(config) {
  const resolver = createModelWindows();
  const [planner, developer] = await Promise.all(['michael', 'dwight'].map((id) => resolver.resolve(config.agents[id].modelSetting.value)));
  return { planner, developer };
}

function contextModel(value) {
  const slash = value.indexOf('/'), provider = value.slice(0, slash), model = value.slice(slash + 1);
  if (slash < 1 || [provider, model].some((part) => !part || !part.isWellFormed() || part.length > 256 || /[\s\x00-\x1f\x7f-\x9f]/.test(part))) throw new UsageError('--model requires PROVIDER/MODEL (1 to 256 characters each, no whitespace or controls)');
  return { provider, model };
}

function contextBudgetLine(label, budget, model) {
  return `${label}: ≈${budget.used}/${budget.tokens} tokens (${pct(budget.used, budget.tokens)}% of budget, ${pct(budget.used, model.window)}% of the ${model.window}-token window of ${model.id ?? 'Automatic'})${model.known ? '' : ' [window assumed]'}${budget.capped ? ` [capped: ${budget.capped}]` : ''}`;
}

function contextSummary(doc) {
  const instruction = doc.instructions;
  const repository = instruction ? `Repository instructions: ${instruction.file ?? 'nested only'} (${instruction.bytes} bytes, ~${instruction.tokens} tokens)${instruction.truncated ? ' [truncated]' : ''}; nested: ${instruction.nestedCount ?? instruction.nested.length}${instruction.partial ? ' [nested scan partial]' : ''}` : 'No AGENTS.md';
  const sharing = `${repository}\nSharing: ${doc.settings.crossChat ? 'on' : 'off'}; notes: ${doc.notes.chars}/${doc.notes.limit} chars`;
  if (doc.chats) return [sharing, `Settings: ${JSON.stringify(doc.settings)}`, ...doc.chats.map((chat) => `${chat.id} | ${chat.title} | ${chat.engine} | ${chat.turns} turns${chat.reset ? ' | reset' : ''}`)].join('\n') + '\n';
  const t = doc.turns;
  return [sharing, `Turns: ${t.total} total; ${t.visible} visible; ${t.detailed} detailed; ${t.condensed} condensed; ${t.omitted} omitted`,
    `Other chats: ${doc.otherChats.chats}; turns: ${doc.otherChats.turns}; memory: ${doc.memory.chars} chars`,
    contextBudgetLine('Budget', doc.budget, doc.model),
    `Truncated: ${doc.truncated}; degraded: ${doc.degraded}`,
    `Reset: ${doc.reset?.at ?? 'none'}`,
    ...doc.sections.map((section) => `\n${section.title} (${section.chars} chars; ≈${section.tokens} tokens)\n${section.text}`),
    ...(doc.developer ? [`\n${contextBudgetLine('Developer brief', doc.developer.budget, doc.developer.model)}\n${doc.developer.text}`] : [])].join('\n') + '\n';
}

async function cmdContext(args, values, { stdout, env, cwd }) {
  const [action, sharing] = args;
  if (!['show', 'budget', 'notes', 'share', 'reset', 'restore'].includes(action) || args.length !== (action === 'share' ? 2 : 1) || !(values.data || env.SCRANTON_DATA) || !values.project || values['single-hive']) throw new UsageError('context requires show|budget|notes|share|reset|restore --data DIR --project ID (Registry projects only)');
  if (['reset', 'restore'].includes(action) && !values.chat) throw new UsageError(`context ${action} requires --chat ID`);
  if (!['show', 'reset', 'restore'].includes(action) && values.chat) throw new UsageError('--chat is only valid for context show|reset|restore');
  if (action === 'notes' && Boolean(values.file) === Boolean(values.clear)) throw new UsageError('context notes requires exactly one of --file FILE or --clear');
  if (action !== 'notes' && (values.file !== undefined || values.clear)) throw new UsageError('--file and --clear are only valid for context notes');
  if (action === 'share' && !['on', 'off'].includes(sharing)) throw new UsageError('context share requires on|off');
  if (!['show', 'budget'].includes(action) && values.model !== undefined) throw new UsageError('--model is only valid for context show|budget');
  const modes = ['percent', 'tokens', 'default'].filter((key) => values[key] !== undefined);
  if (action !== 'budget' && modes.length) throw new UsageError('--percent, --tokens and --default are only valid for context budget');
  let rule, model;
  if (action === 'budget') {
    if (modes.length !== 1) throw new UsageError('context budget requires exactly one of --percent N, --tokens N or --default');
    const mode = modes[0];
    rule = null;
    if (mode !== 'default') {
      const value = Number(values[mode]), min = mode === 'percent' ? LIMITS.percentMin : LIMITS.tokensMin, max = mode === 'percent' ? LIMITS.percentMax : LIMITS.tokensMax;
      if (!/^\d+$/.test(values[mode]) || !Number.isInteger(value) || value < min || value > max) throw new UsageError(`--${mode} must be an integer from ${min} to ${max}`);
      rule = { mode, value };
    }
    if (values.model !== undefined) model = contextModel(values.model);
  }
  const dataDir = path.resolve(cwd, values.data || env.SCRANTON_DATA), registry = createProjectRegistry({ dataDir });
  const context = createContext({ dataDir, registry, env, agentsMd: loadAgentsMd({ cwd, env, flags: toFlags(values) }) });
  let result;
  try {
    if (action === 'show' && values.chat) {
      const chat = registry.getChat(values.project, values.chat);
      let memory = chat.engine === 'pipeline' ? [] : '';
      try {
        const dream = registry.dreaming(values.project);
        try { memory = chat.engine === 'pipeline' ? dream.structuredContext() : dream.context(); }
        finally { await dream.close(); }
      } catch { memory = chat.engine === 'pipeline' ? [] : ''; }
      const recipients = chat.engine === 'pipeline'
        ? { planner: await createModelWindows().resolve(values.model === undefined ? null : contextModel(values.model)) }
        : await teamRecipients(loadConfig({ cwd: PACKAGE_ROOT, env, flags: { data: dataDir }, validateWorkflow: false }));
      result = await context.inspect(values.project, values.chat, { memory, recipients });
    } else if (action === 'show') result = await context.status(values.project);
    else if (action === 'budget') result = await context.configure(values.project, model ? { models: { [`${model.provider}/${model.model}`]: rule } } : { budget: rule });
    else if (action === 'notes') {
      let text = '';
      if (values.file) {
        const file = path.resolve(cwd, values.file);
        const stat = statSync(file);
        if (!stat.isFile()) throw new UsageError('Context notes file must be a regular file');
        if (stat.size > LIMITS.notesBytes) throw new UsageError(`Context notes file exceeds ${LIMITS.notesBytes} bytes`);
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file)).replace(/^\uFEFF/, ''); }
        catch (error) { if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new UsageError('Context notes file must be valid UTF-8'); throw error; }
      }
      result = await context.setNotes(values.project, text);
    } else if (action === 'share') result = await context.configure(values.project, { crossChat: sharing === 'on' });
    else result = await context[action](values.project, values.chat);
  } catch (err) { throw new UsageError(terminalText(err.message)); }
  // Escape display-only formatting in JSON without changing the raw document's values.
  stdout.write(values.json ? JSON.stringify(result).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufe0e\ufe0f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n' : terminalText(contextSummary(result)));
  return 0;
}


function cmdProjects(command, args, values, config, { stdout, stderr, env }) {
  const registry = createProjectRegistry({ dataDir: config.dataDir ?? defaultDataDir(env) });
  if (command === 'chats') {
    if (args.length !== 1) throw new UsageError('chats needs a project ID');
    const chats = registry.listChats(args[0]);
    stdout.write(values.json ? JSON.stringify({ chats }, null, 2) + '\n'
      : chats.length ? chats.map((c) => `${c.id}  ${terminalText(c.title ?? '')}${c.engine === 'pipeline' ? '  [pipeline]' : ''}`).join('\n') + '\n' : 'No chats yet.\n');
  } else if (args[0] === 'list' && args.length === 1) {
    const projects = registry.listProjects();
    stdout.write(values.json ? JSON.stringify({ dataDir: registry.dataDir, projects }, null, 2) + '\n'
      : (projects.length ? projects.map((p) => `${p.id}  ${terminalText(p.name)}  ${terminalText(p.workspace)}`).join('\n') : 'No projects yet. Add one: scranton projects add <name> --workspace DIR') + `\nData: ${registry.dataDir}\n`);
  } else if (args[0] === 'add' && args.length === 2) {
    const project = registry.addProject({ name: args[1], workspace: values.workspace && path.resolve(config.cwd, values.workspace), create: values.create });
    stdout.write(values.json ? JSON.stringify({ project }, null, 2) + '\n'
      : `Project added: ${project.id} (${terminalText(project.workspace)})\nRun in it: scranton run "<request>" --data ${quotePathArgument(registry.dataDir)} --project ${project.id}\n`);
  }
  else if (args[0] === 'remove' && args.length === 2) {
    const result = registry.removeProject(args[1], { deleteHistory: values['delete-history'] });
    stdout.write('Project removed. Workspace files were not changed.\n');
    if (result?.cleanupWarning) stderr.write(result.cleanupWarning + '\n');
  }
  else throw new UsageError('projects needs list|add <name>|remove <id>');
  return 0;
}

function readRequestFile(file) {
  const directory = canonicalDirectory(path.dirname(file)), target = path.join(directory, path.basename(file));
  const before = lstatSync(target, { bigint: true });
  if (before.isSymbolicLink()) throw new UsageError('a link');
  if (!before.isFile()) throw new UsageError('not a regular file');
  if (before.nlink !== 1n) throw new UsageError('a link');
  if (before.size > 262144n) throw new UsageError('too large');
  checkScopedPath(directory, target, false);
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFileIdentity(stat, before)) throw new UsageError('changed while reading');
    const bytes = Buffer.alloc(Number(stat.size));
    let size = 0, count;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null))) size += count;
    checkScopedPath(directory, target, false);
    if (size !== bytes.length || !sameFileIdentity(fstatSync(fd, { bigint: true }), stat) || !sameFileIdentity(lstatSync(target, { bigint: true }), stat)) throw new UsageError('changed while reading');
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw new UsageError('not valid text'); }
  } finally { closeSync(fd); }
}

// --request-file for run and the server-started task agent.
function requestFromFile(values, cwd) {
  try {
    const file = path.resolve(cwd, values['request-file']);
    const raw = readRequestFile(file);
    let request;
    if (raw.trimStart().startsWith('{')) {
      let value;
      try { value = JSON.parse(raw); }
      catch { throw new UsageError('starts with { but is not a request envelope'); }
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 || value.v !== 1 || typeof value.request !== 'string') throw new UsageError('starts with { but is not a request envelope');
      request = value.request;
    } else request = raw.replace(/\r?\n$|\r$/, '');
    if (!request.trim()) throw new UsageError('empty');
    if (request.length > 32768) throw new UsageError('longer than 32768 characters');
    return request;
  } catch (err) {
    const reason = err instanceof UsageError ? err.message : err.code === 'ENOENT' ? 'not found' : err.code === 'ELOOP' ? 'a link' : ['EISDIR', 'ENOTDIR'].includes(err.code) ? 'not a regular file' : 'cannot read safely';
    throw new UsageError(`Invalid request file: ${reason}`);
  }
}

// --thread-context: the bounded earlier-turn context a server-started run receives.
function threadContextFromFile(values, config) {
  try {
    const file = path.resolve(config.cwd, values['thread-context']);
    const directory = canonicalDirectory(path.dirname(file));
    const raw = boundedRead(path.join(directory, path.basename(file)), 8388608, directory), bytes = Buffer.byteLength(raw);
    const context = JSON.parse(raw);
    if (![1, 2, 3].includes(context.v) || bytes > (context.v === 3 ? 8388608 : 262144) || typeof context.text !== 'string' || context.text.length > (context.v === 1 ? 8000 : context.v === 2 ? 24000 : 800000)) throw Error();
    if (context.v >= 2 && context.developer !== undefined && (typeof context.developer !== 'string' || context.developer.length > (context.v === 3 ? 8000 : 4000))) throw Error();
    return { version: context.v, text: context.text, developer: context.v >= 2 ? context.developer ?? '' : '' };
  } catch { throw new UsageError('Invalid thread context file'); }
}

async function cmdRun(request, values, config, { stdout, stderr, stdin, env, cwd, begin, continueCommand }, goal) {
  if (values['request-file'] !== undefined) request = requestFromFile(values, cwd);
  if (!request.trim()) throw new UsageError('run needs a request, e.g. scranton run "Build a todo CLI"');
  if (config.execution?.lead && values['no-plan']) throw new UsageError('Lead mode needs the Planner: --lead (or SCRANTON_LEAD / execution.lead) cannot be combined with --no-plan');
  if (request.length > 32768) throw new UsageError('Request exceeds 32768 characters');
  let acquire = acquireRunLease, scope, onResult;
  if (!config.dataDir && (values.project || values.chat)) throw new UsageError('--project and --chat require --data');
  let threadContext = '', developerContext = '', contextVersion;
  if (values['thread-context']) ({ version: contextVersion, text: threadContext, developer: developerContext } = threadContextFromFile(values, config));
  if (config.dataDir) {
    let registry, project, chat;
    ({ registry, project, chat, scope, acquire, config } = registryTarget('run', request, values, config, { stderr, env, continueCommand }, goal));
    if (goal) onResult = (result, feedback) => registry.finishGoalAttempt(project.id, chat.id, result, feedback, goalProgress.attemptStats);
    if (!goal) {
      let memory = '';
      try {
        const dream = registry.dreaming(project.id);
        interruptReflection(() => dream);
        let nextMemory;
        try {
          nextMemory = contextVersion >= 2 ? '' : dream.context();
          // Progress checks, not learned fixed cycle caps, bound Team retries.
        } finally { await dream.close(); }
        memory = nextMemory;
      } catch { /* Optional dreaming must not replace context or the configured ceiling on failure. */ }
      if (!values['thread-context']) {
        const recipients = await teamRecipients(config);
        const pack = createContext({ dataDir: registry.dataDir, registry }).forTeam(project.id, chat.id, { memory, recipients });
        threadContext = pack.text;
        developerContext = pack.developer;
      } else if (contextVersion === 1) threadContext = teamDreamingContext(threadContext, memory);
    }
  }
  let goalProgress;
  if (goal) {
    if (!config.workflow.gates.flat().includes('angela')) config.workflow.gates.push(['angela']);
    goalProgress = new GoalProgress(config.hiveDir, goal);
    threadContext = goalProgress.handoff;
  }
  if (!(env.SCRANTON_FAKE_MODE === '1' && env.SCRANTON_FAKE_SCENARIO)) {
    const missing = await rolesWithoutModel({ config, env });
    if (missing.length) {
      stderr.write(`scranton: no account is signed in, so ${new Intl.ListFormat('en', { type: 'conjunction' }).format(missing.map((id) => ROLE_NAMES[id] ?? id))} ${missing.length === 1 ? 'has' : 'have'} no model.\nSign in, then run again:\n${LOGIN_HINT}\nOr pin a model: scranton agent set-model <id> --provider P --model M\nCheck the setup: scranton doctor\n`);
      return goal ? { code: 1 } : 1;
    }
  }
  const orchestrator = new Orchestrator({
    config,
    verifyGoal: Boolean(goal),
    goalProgress,
    threadContext,
    developerContext,
    noPlan: Boolean(values['no-plan']),
    onBreaker: policyOf(values, config),
    listener: createTerminalLog({ stream: stdout, env, ascii: Boolean(values.ascii), verbose: !values.quiet, mail: Boolean(values.verbose) }),
    extraEnv: env,
    stdin,
    stdout
  });
  await begin();
  const code = await execute(orchestrator, request, { stderr, stdout, stdin, quiet: rawTextHidden(values), env, acquire, scope, onResult });
  if (goal) return {
    code: orchestrator.cleanupComplete ? code : 1,
    runId: orchestrator.runId,
    verification: orchestrator.goalVerification?.text,
    retry: orchestrator.cleanupComplete && orchestrator.goalVerification?.keyword === 'TEST_FAILED'
  };
  return code;
}

function registryRunOptions(values, env, workspace, hive) {
  const flags = { ...toFlags(values), config: undefined, workspace, hive };
  return runOptions(loadConfig({ cwd: PACKAGE_ROOT, env, flags }), values);
}

// A Registry project's workspace and a chat Hive; the same lease rules for run and agent.
function registryTarget(command, request, values, config, { stderr, env, continueCommand = command }, goal) {
  if (!values.project) throw new UsageError(`--data ${command} requires --project`);
  if (values.hive || values.workspace) throw new UsageError(`Registry ${command === 'run' ? 'runs' : 'agents'} use the project workspace and chat hive`);
  const registry = createProjectRegistry({ dataDir: config.dataDir });
  const project = registry.getProject(values.project, { requireWorkspace: true });
  const chat = values.chat ? registry.getChat(project.id, values.chat) : registry.createChat(project.id, { title: derivedChatTitle(request) });
  const scope = { dataDir: registry.dataDir, projectId: project.id, chatId: chat.id };
  // SCRANTON_SESSION=1: started by the interactive session (session.js), which continues the chat itself.
  if (!goal && (command !== 'run' || env.SCRANTON_SESSION !== '1')) stderr.write(command === 'run'
    ? `Project: ${project.id}; chat: ${chat.id}; continue: scranton ${continueCommand} "<request>" --data ${quotePathArgument(config.dataDir)} --project ${project.id} --chat ${chat.id}\n`
    : `Project: ${project.id}; chat: ${chat.id}\n`);
  const resolved = registryRunOptions(values, env, project.workspace, chat.hiveDir);
  const acquire = (hive, info) => registry.claimTeamChat(project.id, chat.id, info, current => {
    if (current.hiveDir !== hive) throw Object.assign(Error('Chat location changed'), { status: 409 });
    if (pipelinePending(registry.dataDir, current)) throw Object.assign(Error('Chat has a non-terminal Pipeline run'), { status: 409 });
    if (readRunLease(hive)) throw Object.assign(Error('Chat is already owned'), { code: 'EEXIST' });
    registry.checkCapacity(resolved.maxConcurrentRuns);
  }, goal);
  return { registry, project, chat, scope, acquire, config: resolved };
}

const TASK_REFUSED = ['project', 'workspace', 'hive', 'gates', 'parallel', 'lead', 'no-lead', 'no-plan', 'conversation', 'no-conversation', 'single-hive', 'max-cycles', 'max-stalled', 'milestone-tokens', 'on-breaker', 'request-file', 'thread-context'];

/** `scranton task "<instruction>"`: a task chat (no project) where the Assistant carries out one instruction on this computer. */
async function cmdTask(instruction, values, { stdout, stderr, stdin, env, cwd, begin }) {
  const refused = TASK_REFUSED.find((key) => values[key] !== undefined);
  if (refused) throw new UsageError(`--${refused} is not used by task chats`);
  const registry = createProjectRegistry({ dataDir: path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env)) });
  const dataArg = values.data || env.SCRANTON_DATA ? ` --data ${quotePathArgument(registry.dataDir)}` : '';
  if (values.list) {
    if (instruction.trim() || values.chat) throw new UsageError('task --list takes no instruction or --chat');
    const chats = registry.listChats(TASKS);
    stdout.write(values.json ? JSON.stringify({ dataDir: registry.dataDir, chats }, null, 2) + '\n'
      : chats.length ? chats.map((c) => `${c.id}  ${terminalText(c.updatedAt ?? '').slice(0, 16).replace('T', ' ')}  ${terminalText(c.title ?? '')}`).join('\n') + '\n' : 'No task chats yet. Start one: scranton task "<instruction>"\n');
    return 0;
  }
  if (!instruction.trim()) throw new UsageError('task needs an instruction, e.g. scranton task "Find out why the USB DAC is silent"');
  if (instruction.length > 32768) throw new UsageError('Instruction exceeds 32768 characters');
  if (values.model !== undefined) {
    const { provider, model } = contextModel(values.model);
    env = { ...env, [`SCRANTON_${ASSISTANT_ID.toUpperCase()}_PROVIDER`]: provider, [`SCRANTON_${ASSISTANT_ID.toUpperCase()}_MODEL`]: model };
  }
  if (values.thinking !== undefined) {
    if (!THINKING_LEVELS.includes(values.thinking)) throw new UsageError(`--thinking must be one of: ${THINKING_LEVELS.join(', ')}`);
    env = { ...env, [`SCRANTON_${ASSISTANT_ID.toUpperCase()}_THINKING`]: values.thinking };
  }
  const chat = values.chat ? registry.getChat(TASKS, values.chat) : registry.createChat(TASKS, { title: derivedChatTitle(instruction) });
  const scope = { dataDir: registry.dataDir, projectId: TASKS, chatId: chat.id };
  // Conversation mode publishes the final report as run_reply, which the next turn reads back.
  const config = runOptions(loadConfig({ cwd: PACKAGE_ROOT, env, validateWorkflow: false, flags: { ...toFlags(values), data: registry.dataDir, config: undefined, workspace: registry.taskWorkspace(chat.id), hive: chat.hiveDir, conversation: true } }), values);
  if (env.SCRANTON_SESSION !== '1') stderr.write(`Task chat: ${chat.id}; continue: scranton task "<instruction>" --chat ${chat.id}${dataArg}\n`);
  if (!(env.SCRANTON_FAKE_MODE === '1' && env.SCRANTON_FAKE_SCENARIO)) {
    const missing = await rolesWithoutModel({ config, env, roles: [ASSISTANT_ID] });
    if (missing.length) {
      stderr.write(`scranton: no account is signed in, so the ${ROLE_NAMES[ASSISTANT_ID]} has no model.\nSign in, then run again:\n${LOGIN_HINT}\nOr pick a model: scranton task "<instruction>" --model PROVIDER/MODEL\n`);
      return 1;
    }
  }
  const window = await createModelWindows().resolve(config.agents[ASSISTANT_ID].modelSetting.value);
  const pack = createContext({ dataDir: registry.dataDir, registry }).forTeam(TASKS, chat.id, { memory: '', recipients: { planner: window, developer: window } });
  const acquire = (hive, info) => registry.claimTeamChat(TASKS, chat.id, info, current => {
    if (current.hiveDir !== hive) throw Object.assign(Error('Chat location changed'), { status: 409 });
    if (readRunLease(hive)) throw Object.assign(Error('Chat is already owned'), { code: 'EEXIST' });
    registry.checkCapacity(config.maxConcurrentRuns);
  });
  const orchestrator = new Orchestrator({ config, noPlan: true, threadContext: pack.text, extraEnv: env, stdin, stdout,
    listener: createTerminalLog({ stream: stdout, env, ascii: Boolean(values.ascii), verbose: !values.quiet, mail: Boolean(values.verbose) }) });
  orchestrator.standaloneAgent = ASSISTANT_ID;
  await begin();
  return execute(orchestrator, instruction, { stderr, stdout, stdin, quiet: rawTextHidden(values), env, acquire, scope });
}

// Event lines already narrate tools and results; raw model text duplicates them.
const rawTextHidden = (values) => !values.verbose || Boolean(values.quiet);

async function cmdDemo(values, { stdout, stderr, stdin, env, cwd, begin }) {
  const scenario = values.scenario ?? 'flaky';
  if (!SCENARIOS.includes(scenario)) throw new UsageError(`--scenario must be one of: ${SCENARIOS.join(', ')}`);
  const delay = Number(values.delay ?? 600);
  if (!Number.isFinite(delay) || delay < 0) throw new UsageError('--delay must be a number of milliseconds');
  const flags = { ...toFlags(values), workspace: values.workspace ?? 'demo-workspace' };
  const config = runOptions(loadConfig({ cwd, env, flags }), values);
  if (config.execution?.lead && values['no-plan']) throw new UsageError('Lead mode needs the Planner: --lead cannot be combined with --no-plan');
  config.execution.sandbox.mode = 'host';
  config.execution.simulated = true;
  stdout.write(`Simulated trusted-host demo with the scripted model - scenario "${scenario}", ${delay} ms between steps.\n`);
  const orchestrator = new Orchestrator({
    config,
    noPlan: Boolean(values['no-plan']),
    onBreaker: policyOf(values, config),
    listener: createTerminalLog({ stream: stdout, env, ascii: Boolean(values.ascii), verbose: !values.quiet, mail: Boolean(values.verbose) }),
    extraEnv: { ...env, SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: scenario, SCRANTON_FAKE_DELAY_MS: String(delay) },
    stdout
  });
  await begin();
  return execute(orchestrator, scenario === 'question' ? 'How does the Team orchestrator handle a request?' : 'Build a tiny todo CLI', { stderr, stdout, stdin, quiet: rawTextHidden(values), env });
}

async function cmdAgent(agentId, task, values, config, { stdout, stderr, env, begin }) {
  if (!BUILTIN_AGENT_IDS.includes(agentId)) throw new UsageError(`agent needs one of: ${BUILTIN_AGENT_IDS.map(roleWithId).join(', ')}`);
  if (!task.trim()) throw new UsageError(`agent ${agentId} needs a task, e.g. scranton agent ${agentId} "say hi"`);
  if (task.length > 32768) throw new UsageError('Task exceeds 32768 characters');
  if (values.lead) throw new UsageError('--lead applies to run and demo; the agent command runs one agent alone');
  let acquire, scope;
  if (values.project) ({ scope, acquire, config } = registryTarget('agent', task, values, config, { stderr, env }));
  // A server-started task run passes the chat's earlier turns.
  const threadContext = values['thread-context'] ? threadContextFromFile(values, config).text : '';
  // Standalone agents retain the same lease and sandbox guarantees as a run.
  const orchestrator = new Orchestrator({ config, noPlan: true, extraEnv: env, stdout, threadContext,
    listener: createTerminalLog({ stream: stdout, env }) });
  orchestrator.standaloneAgent = agentId;
  await begin();
  return execute(orchestrator, task, { stderr, env, ...(acquire ? { acquire, scope } : {}) });
}

async function loadUiModule(rel, what, stderr) {
  const file = path.join(PACKAGE_ROOT, rel);
  try {
    return await import(pathToFileURL(file).href);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err.message).includes(path.basename(file))) {
      stderr.write(`scranton: the ${what} is not available (missing ${rel}). Is this checkout complete?\n`);
      return null;
    }
    throw err;
  }
}

async function cmdDashboard(values, config, { stdout, stderr }) {
  const mod = await loadUiModule('src/dashboard/index.js', 'terminal dashboard', stderr);
  if (!mod) return 1;
  await mod.runDashboard({ hiveDir: config.hiveDir, once: Boolean(values.once), ascii: Boolean(values.ascii), stdout });
  return 0;
}

async function cmdRelay(rest, values, { stdout, stderr }) {
  if (rest.length || Object.keys(values).some((key) => !['origin', 'port', 'target-port', 'tls-cert', 'tls-key', 'listen-ip'].includes(key))) {
    throw new UsageError('Use scranton relay --origin HTTPS_URL [--target-port N] [--port N] [--tls-cert PEM --tls-key PEM [--listen-ip IP]]');
  }
  const mod = await loadUiModule('src/server/relay.js', 'phone relay', stderr);
  if (!mod) return 1;
  let relay;
  try {
    relay = await mod.startRelay({ origin: values.origin, port: values.port, targetPort: values['target-port'], certFile: values['tls-cert'], keyFile: values['tls-key'], listenIp: values['listen-ip'] });
  } catch (err) {
    if (err instanceof TypeError) throw new UsageError(err.message);
    if (err.name !== 'RelayStartError') throw err;
    stderr.write(`scranton: ${err.message}\n`);
    return 1;
  }
  await new Promise((resolve) => {
    const done = () => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    stdout.write(`Relay listening on ${relay.url}\nOpen ${relay.origin} on your phone.\nPairing code: ${relay.code}\nPress Ctrl+C to disconnect the relay.\n`);
  });
  await relay.close();
  return 0;
}

async function cmdVisualize(values, config, { stdout, stderr, env }, app = false) {
  const mod = await loadUiModule('src/server/visualizer-server.js', 'visualizer server', stderr);
  if (!mod) return 1;
  const port = values.port === undefined ? (app ? 0 : 1725) : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0-65535');
  const host = app ? '127.0.0.1' : values.host ?? '127.0.0.1';
  if ((app || values.control || config.dataDir) && host.toLowerCase() !== 'localhost' && !isLoopbackAddress(host)) {
    throw new UsageError('--control requires a loopback --host (localhost, 127.x.x.x or ::1)');
  }
  let server;
  try {
    server = await mod.startVisualizerServer({
      hiveDir: config.hiveDir,
      dataDir: config.dataDir,
      maxConcurrentRuns: config.maxConcurrentRuns,
      legacyWorkspace: values['legacy-workspace'],
      publicDir: path.join(PACKAGE_ROOT, 'visualizer', 'public'),
      port,
      host,
      control: app || values.control || config.dataDir ? { workspace: config.workspace, gates: values.gates } : undefined
    });
  } catch (err) {
    if (err?.name !== 'ServerStartError') throw err;
    stderr.write(`${styler(stderr, env).red('scranton:')} ${err.message}\n`);
    return 1;
  }
  if (app) stdout.write(`${JSON.stringify({ ready: true, url: server.url, pid: process.pid, hive: config.hiveDir, workspace: config.workspace })}\n`);
  else stdout.write(`Visualizer running at ${server.url}\nWatching ${config.hiveDir} - press Ctrl+C to stop.\n`);
  await new Promise((resolve) => {
    let rl;
    const done = () => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      rl?.removeAllListeners('close');
      rl?.close();
      if (app) process.stdin.destroy();
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    if (app) {
      rl = createInterface({ input: process.stdin });
      rl.on('line', (line) => { if (line.trim() === 'quit') done(); });
      rl.once('close', done);
      if (process.stdin.readableEnded) done();
    }
  });
  await server.close();
  return 0;
}
