import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createPipelineSupervisor } from './pipeline-supervisor.js';
import { createProjectRegistry } from './projects.js';
import { createContext } from './context/index.js';
import { createAuthService } from './auth.js';
import { selectModel } from './agent/model.js';
import { modelFailure } from '../../visualizer/public/js/format.js';
import { formatCost, quotePathArgument, visiblePath } from './run-summary.js';

export class PipelineUsageError extends Error {}

const TERMINAL = new Set(['succeeded', 'failed', 'rejected', 'cancelled']);
// Pipeline roles take the models of the Team roles that do the same job.
const ROLE_SOURCES = { planner: 'michael', implementer: 'dwight', reviewer: 'angela' };
const clean = (text) => String(text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ');
const oneLine = (text, max = 160) => { const line = clean(text).replace(/\s+/g, ' ').trim(); return line.length > max ? `${line.slice(0, max - 3)}...` : line; };
const seconds = (s) => (typeof s === 'number' ? `${s < 10 ? s.toFixed(1) : Math.round(s)}s` : '');

/** Provider/model per Pipeline role: --model for all, else each source role's pinned model, else Automatic. */
export async function pipelineModels({ config, env, model, thinking, auth }) {
  const level = (source) => thinking ?? config.agents?.[source]?.thinking ?? undefined;
  const withThinking = (choice, source) => (level(source) ? { ...choice, thinking: level(source) } : choice);
  if (model !== undefined) {
    const slash = String(model).indexOf('/');
    if (slash < 1 || slash === model.length - 1) throw new PipelineUsageError('--model must be PROVIDER/MODEL, e.g. openai/gpt-6.2-sol');
    const choice = { provider: model.slice(0, slash), model: model.slice(slash + 1) };
    return Object.fromEntries(Object.entries(ROLE_SOURCES).map(([role, source]) => [role, withThinking(choice, source)]));
  }
  const own = !auth;
  auth ??= createAuthService({ env });
  try {
    const accounts = await auth.listAccounts();
    const models = {};
    for (const [role, source] of Object.entries(ROLE_SOURCES)) {
      const agent = config.agents?.[source] ?? {};
      if (agent.provider && agent.model) { models[role] = withThinking({ provider: agent.provider, model: agent.model }, source); continue; }
      try {
        const picked = selectModel({}, { listAccounts: () => accounts });
        models[role] = withThinking({ provider: picked.provider, model: picked.id }, source);
      } catch { throw new PipelineUsageError('No account is signed in, so the Pipeline has no model. Sign in (scranton login) or pass --model PROVIDER/MODEL.'); }
    }
    return models;
  } finally { if (own) await auth.close?.(); }
}

// One reader per run: a fresh readline per question would swallow answers typed ahead.
function lineReader({ stdin, stdout }) {
  let rl = null, closed = false;
  const queue = [], waiting = [];
  const open = () => {
    if (rl || closed) return;
    rl = readline.createInterface({ input: stdin, terminal: false });
    rl.on('line', (line) => { const next = waiting.shift(); if (next) next(line); else queue.push(line); });
    rl.on('close', () => { closed = true; for (const next of waiting.splice(0)) next(''); });
  };
  return {
    ask(question, interval) {
      if (question) stdout.write(question);
      open();
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve('');
      // Wake on input or on the next status poll. Another window may
      // resolve a gate while this terminal waits for an answer.
      return new Promise(resolve => {
        const answer = line => { clearTimeout(timer); resolve(line); };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(answer), 1);
          resolve(null);
        }, interval);
        waiting.push(answer);
      });
    },
    close() { rl?.close(); }
  };
}

function eventLine(e) {
  const d = e.data ?? {};
  switch (e.type) {
    case 'llm_call': return `${(d.role ?? 'model').padEnd(11)} ${d.ok === false ? 'call ' + modelFailure(d) : 'call'} ${d.model ?? ''} ${d.input_tokens ?? 0}+${d.output_tokens ?? 0} tokens ${seconds(d.duration_s)}`;
    case 'check_finished': return `check       ${d.id} ${d.status} ${seconds(d.duration_s)}`;
    case 'edits_applied': return `edit        ${(d.files ?? []).map(clean).join(', ') || 'no files'}`;
    case 'replanned': return 'plan        revised';
    case 'wave_merged': return `merge       ${(d.merged ?? []).map(clean).join(', ')}`;
    case 'gate_decided': return `${d.gate} ${d.decision === 'approve' ? 'approved' : 'rejected'}${d.by && d.by !== 'human' ? ` (${d.by})` : ''}`;
    case 'route': return d.reason === 'checks_failed' ? `verify      checks failed, retrying ${clean(d.to)}` : null;
    case 'run_finished': return null;
    default: return null;
  }
}

function learnLine(l) {
  if (!l) return 'Skills: learning did not finish';
  if (!l.ok) return `Skills: learning failed: ${oneLine(l.error, 300)}`;
  const r = l.result ?? {}, list = (v) => (Array.isArray(v) ? v : []).map((x) => clean(typeof x === 'string' ? x : x?.id ?? x?.reason ?? JSON.stringify(x)));
  const parts = [];
  if (list(r.admitted).length) parts.push(`admitted ${list(r.admitted).join(', ')}`);
  if (Array.isArray(r.rejected) && r.rejected.length) parts.push(`proposal rejected (${r.rejected.map((x) => clean(x?.reason ?? 'unknown')).join(', ')})`);
  if (r.skipped) parts.push(`no new proposal: ${clean(r.skipped)}`);
  if (!parts.length) parts.push('no new proposal');
  for (const name of ['promoted', 'retired']) if (list(r[name]).length) parts.push(`${name} ${list(r[name]).join(', ')}`);
  return `Skills: ${oneLine(parts.join('; '), 400)}`;
}

function planText(plan) {
  if (!plan) return 'The plan is not readable; inspect it in the desktop app.';
  const lines = [`Plan: ${oneLine(plan.summary, 300)}`];
  for (const [i, step] of (plan.steps ?? []).entries()) {
    lines.push(`  ${i + 1}. ${oneLine(step.title, 120)}${step.files?.length ? ` (${step.files.map((f) => `${oneLine(f.action)} ${visiblePath(f.path)}`).join(', ')})` : ''}`);
  }
  for (const c of plan.acceptance_criteria ?? []) lines.push(`  - ${oneLine(c.text, 200)}${c.checks?.length ? ` [${c.checks.map(clean).join(', ')}]` : ''}`);
  for (const r of plan.risks ?? []) lines.push(`  risk: ${oneLine(typeof r === 'string' ? r : r.text ?? JSON.stringify(r), 200)}`);
  return lines.join('\n');
}

function diffStat(diff, inventory) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (Array.isArray(inventory) && inventory.length && inventory.every(
    row => typeof row?.path === 'string' && row.path && count(row.added) && count(row.removed)
  )) {
    return inventory.map(({ path, added, removed }) => `  ${visiblePath(path)} +${added} -${removed}`);
  }
  // Old runs may only have a preview. Never count patch metadata as an edit
  // or turn a masked/truncated header into a claim of no changes.
  const files = new Map();
  let current = null, hunk = false;
  for (const line of String(diff).split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (line.startsWith('diff --git ')) {
      if (!header) return ['  File summary unavailable. Review the full patch.'];
      current = header[2]; hunk = false; files.set(current, [0, 0]); continue;
    }
    if (line.startsWith('@@ ')) hunk = true;
    if (!current || !hunk && (line.startsWith('+++') || line.startsWith('---'))) continue;
    if (line.startsWith('+')) files.get(current)[0]++;
    else if (line.startsWith('-')) files.get(current)[1]++;
  }
  if (!files.size && diff) return ['  File summary unavailable. Review the full patch.'];
  return [...files].map(([name, [add, del]]) => `  ${visiblePath(name)} +${add} -${del}`);
}

function patchExcerpt(text) {
  if (!text) return '';
  const shown = text.slice(0, 8192).split('\n', 60).join('\n');
  const more = shown.length < text.length ? '\nPreview shortened. Review the full patch before applying.' : '';
  return '\n' + shown.split('\n').map(visiblePath).join('\n').trimEnd() + more + '\n';
}

/** --check "ID=COMMAND" (or just COMMAND), repeatable; test checks the Pipeline runs after each step. */
export function explicitChecks(values = []) {
  const ids = new Set();
  return [].concat(values ?? []).map((value, i) => {
    const match = /^([A-Za-z0-9_-]{1,64})=(.+)$/s.exec(value);
    const id = match ? match[1] : `check${i + 1}`, command = (match ? match[2] : value).trim();
    if (!command) throw new PipelineUsageError('--check needs a command, e.g. --check "test=python -m pytest -q"');
    if (ids.has(id)) throw new PipelineUsageError(`--check ID ${id} is used twice`);
    ids.add(id);
    return { id, kind: 'test', command };
  });
}

/** The project whose workspace holds `dir` (the innermost one), else null; `ws` is the folder's real path. */
export function findWorkspaceProject(registry, dir) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  let ws;
  try { ws = fs.realpathSync(dir); } catch { throw new PipelineUsageError(`Workspace not found: ${clean(dir)}`); }
  if (!fs.statSync(ws).isDirectory()) throw new PipelineUsageError(`Workspace is not a folder: ${clean(ws)}`);
  const holds = (root) => { const rel = path.relative(root, ws); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  const known = registry.listProjects().map((p) => ({ p, root: real(p.workspace) })).filter(({ root }) => holds(root)).sort((a, b) => b.root.length - a.root.length)[0];
  return { project: known?.p ?? null, ws };
}

/** The project whose workspace holds `dir`, else `dir` registered as a new project. */
export function workspaceProject(registry, dir, stdout) {
  const { project: known, ws } = findWorkspaceProject(registry, dir);
  if (known) return known;
  try {
    const project = registry.addProject({ name: path.basename(ws) || 'project', workspace: ws });
    stdout.write(`Registered ${clean(ws)} as project ${project.id}\n`);
    return project;
  } catch (err) {
    if (err.status === 409) throw new PipelineUsageError(`${clean(ws)} contains registered projects; run in one of them or pass --project ID`);
    throw err;
  }
}

/** `scranton pipeline "<task>"`: one Pipeline run in a Registry project, with terminal approvals. */
export async function cmdPipeline(task, values, config, { stdout, stderr, stdin = process.stdin, env = process.env, cwd = process.cwd(), supervisorFactory = createPipelineSupervisor, auth, pollMs = 400, continueCommand = 'pipeline' }) {
  // Set by the interactive session (session.js), which already shows the project and chat and continues them itself.
  const inSession = env.SCRANTON_SESSION === '1';
  if (!task.trim()) throw new PipelineUsageError('pipeline needs a task, e.g. scranton pipeline "Fix the failing test" [--workspace DIR]');
  if (!config.dataDir) throw new PipelineUsageError('pipeline runs in a Registry project: --data DIR --project ID, or --workspace DIR');
  if (values.hive) throw new PipelineUsageError('Pipeline runs use the project workspace; --hive is not valid here');
  if (values.workspace && values.project) throw new PipelineUsageError('Use --project ID or --workspace DIR, not both');
  if (values.chat && !values.project) throw new PipelineUsageError('--chat requires --project ID');
  const sandbox = values.sandbox ?? 'scranton';
  if (sandbox === 'host' && !values['trusted-host']) throw new PipelineUsageError('--sandbox host requires --trusted-host');
  if (!values.yes && !stdin.isTTY) throw new PipelineUsageError('pipeline asks you to approve the plan and the delivery; without a terminal, pass --yes to approve both');
  const registry = createProjectRegistry({ dataDir: config.dataDir });
  const models = await pipelineModels({ config, env, model: values.model, thinking: values.thinking, auth });
  const project = values.project ? registry.getProject(values.project) : workspaceProject(registry, path.resolve(cwd, values.workspace ?? '.'), stdout);
  let chat;
  if (values.chat) {
    chat = registry.getChat(project.id, values.chat);
  } else chat = registry.createChat(project.id, { title: oneLine(task, 60), engine: 'pipeline' });

  const supervisor = supervisorFactory({ dataDir: registry.dataDir, registry, env, auth,
    checkCapacity: () => registry.checkCapacity(config.maxConcurrentRuns),
    onStarting: () => registry.updateChat(project.id, chat.id, { engine: 'pipeline', request: task }), context: createContext({ dataDir: registry.dataDir, registry }),
    dreaming: (projectId) => registry.dreaming(projectId) });
  let runId = null, stopping = false, finished = false, skipLearning = false;
  const reader = lineReader({ stdin, stdout });
  // Once the run is terminal there is nothing to cancel: an interrupt only means "do not wait for learning".
  const stopLearner = () => {
    if (skipLearning) return;
    skipLearning = true;
    stderr.write('\nStopping the skill learner...\n');
    supervisor.stopLearning?.();
  };
  const onSigint = () => {
    if (finished) { stopLearner(); return; }
    if (stopping) return;
    stopping = true;
    stderr.write('\nCancelling the Pipeline run...\n');
    reader.close();
  };
  process.on('SIGINT', onSigint);
  const started = Date.now();
  try {
    let checks = explicitChecks(values.check), setup = [];
    if (!checks.length) {
      try {
        const detected = await supervisor.detect(project, {});
        // Detection explains its suggestions; launch accepts executable fields only.
        checks = (detected.checks ?? []).map(({ reason, ...check }) => check);
        setup = (detected.setup ?? []).map(({ reason, ...step }) => step);
      } catch (err) { stderr.write(`Check detection unavailable (${clean(err.message)}); running without checks.\n`); }
    }
    const checkSummary = `Checks: ${checks.length ? checks.map((c) => `${clean(c.id)} (${clean(c.command)})`).join(', ') : 'none detected; the result is not verified by tests. Add one with --check "test=COMMAND"'}\n`;
    if (!inSession) {
      stdout.write(`Pipeline in ${visiblePath(project.workspace)}\n`);
      stdout.write(`Models: ${Object.entries(models).map(([role, m]) => `${role} ${m.provider}/${m.model}${m.thinking ? ` (${m.thinking})` : ''}`).join(', ')}\n`);
      stdout.write(checkSummary);
    }
    if (sandbox === 'host') stdout.write('Sandbox: none. Checks run directly on this machine (--trusted-host).\n');
    const body = { task, models, checks, setup, conversation: inSession || continueCommand === 'auto', delivery: values.patch ? 'patch' : 'apply',
      sandbox: sandbox === 'host' ? { mode: 'host', trustHost: true } : { mode: sandbox } };
    let result;
    if (stopping) return 1;
    try { result = await supervisor.start(project, chat, body); }
    catch (err) {
      const hint = /sandbox .*not available/i.test(err.message) ? '\nRun without isolation only if you trust the task: --sandbox host --trusted-host' : '';
      stderr.write(`scranton: ${clean(err.message)}${hint}\n`);
      return 1;
    }
    runId = result.runId;
    if (!inSession) stdout.write(`Project: ${project.id}; chat: ${chat.id}; run: ${runId}\n`);
    if (result.dreamingWarning) stderr.write(`${clean(result.dreamingWarning)}\n`);

    let after = 0, view, lastDecided = null, prompt = null, cancelSent = false;
    for (;;) {
      try { view = await supervisor.inspect(chat, runId, after); }
      catch (err) {
        // The engine writes status.json a moment after launch.
        if (err.status !== 404 || Date.now() - started > 120000) throw err;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      for (const e of view.events) {
        if (inSession && e.type === 'llm_call' && e.data?.ok !== false) continue;
        const line = eventLine(e);
        if (line) stdout.write(`${line}\n`);
      }
      const advancing = view.lastSeq > after;
      after = view.lastSeq;
      if (view.hasMore && advancing) continue;
      const status = view.status;
      if (status && TERMINAL.has(status.status)) finished = true;
      if (view.cancelError) { stderr.write(`scranton: ${oneLine(view.cancelError.message, 600)}\n`); return 1; }
      if (!finished && stopping && !cancelSent && status && !view.cancelling) {
        try { await supervisor.action(chat, runId, 'cancel', {}); }
        catch (err) { stderr.write(`Cancel failed: ${clean(err.message)}\n`); return 1; }
        cancelSent = true;
        continue;
      }
      if (!finished && (cancelSent || view.cancelling)) {
        await new Promise(resolve => setTimeout(resolve, pollMs));
        continue;
      }
      if (view.launchError) { stderr.write(`scranton: Pipeline could not start: ${oneLine(view.launchError.message ?? JSON.stringify(view.launchError), 400)}\n`); return 1; }
      if (lastDecided && !view.live) {
        if (status?.pending?.gate === lastDecided.gate && status.pending.digest === lastDecided.digest) {
          const why = oneLine(status.failure?.message ?? status.failure?.code ?? 'The engine did not accept the decision.', 300);
          stderr.write(`${why}\nThe ${lastDecided.gate} is still waiting for a decision. Review this run in Scranton.\n`);
          return 1;
        }
        if (values.yes && (status?.pending || status?.status === 'succeeded')) {
          stdout.write(`${lastDecided.gate === 'plan' ? 'Plan' : 'Delivery'} approved (--yes)\n`);
        }
        lastDecided = null;
      }
      if (status && TERMINAL.has(status.status) && !view.live) break;
      if (!finished && prompt && (prompt.digest !== status?.pending?.digest || prompt.gate !== status?.pending?.gate)) {
        stderr.write('The pending decision changed in another window. Continue there.\n');
        return 1;
      }
      if (status?.status === 'awaiting_approval' && !view.live && status.pending) {
        const { gate, digest } = status.pending;
        if (!prompt && gate === 'plan') {
          if (!view.plan || view.planError) {
            stderr.write('The pending plan could not be verified. No decision was sent. Review this run in Scranton.\n');
            return 1;
          }
          if (view.planMasked) stdout.write('Some plan text is hidden because it matches a credential.\n');
          stdout.write(`\n${planText(view.plan)}\n`);
          if (inSession) stdout.write(checkSummary);
        } else if (!prompt) {
          let preview;
          try { preview = await supervisor.artifact(chat, runId, 'diff'); } catch { /* no verified preview */ }
          if (!preview || preview.gateDigest !== digest || typeof preview.content !== 'string') {
            stderr.write('The pending patch could not be verified. No decision was sent. Review this run in Scranton.\n');
            return 1;
          }
          if (preview.masked) stdout.write('Some patch text is hidden because it matches a credential. The original patch is unchanged.\n');
          if (preview.truncated) stdout.write('Patch preview limited to the first MiB. The full diff is in the run folder.\n');
          const diff = preview.content;
          stdout.write(`\nDelivery${body.delivery === 'apply' ? ' (applies to the workspace)' : ' (patch only)'}:\n${diffStat(diff, status.pending.files).join('\n') || '  no file changes'}\n`);
          if (body.delivery === 'apply') stdout.write(`Destination: ${visiblePath(status.source_dir ?? project.workspace)}\n`);
          if (!values.yes) {
            stdout.write(patchExcerpt(diff));
            if (status.artifacts?.diff) stdout.write(`Full patch: ${quotePathArgument(status.artifacts.diff)}\n`);
          }
          if (status.pending.risk_flags?.length) stdout.write(`  risks: ${status.pending.risk_flags.map((r) => oneLine(typeof r === 'string' ? r : JSON.stringify(r), 120)).join('; ')}\n`);
        }
        let decision = 'approve', comment;
        if (!values.yes) {
          const question = prompt ? '' : gate === 'delivery'
            ? 'Approve the delivery? [y] apply, [n] keep as a patch: '
            : 'Approve the plan? [y]es, [n]o, or type feedback to reject with it: ';
          prompt = { gate, digest };
          const line = await reader.ask(question, Math.max(400, pollMs));
          if (line === null || stopping) continue;
          prompt = null;
          const answer = line.trim();
          if (/^y(es)?$/i.test(answer)) decision = 'approve';
          else { decision = 'reject'; if (answer && !/^no?$/i.test(answer)) comment = answer.slice(0, 4000); }
        }
        await supervisor.action(chat, runId, 'decision', { gate, decision, digest, ...(comment ? { comment } : {}) });
        lastDecided = { gate, digest };
        continue;
      }
      if (status?.status === 'suspended' && !view.live) { stderr.write('The Pipeline run is suspended; resume it in the desktop app or with the control API.\n'); return 1; }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    const status = view.status, usage = view.usage;
    const directAnswer = inSession && status.status === 'succeeded' && status.reply?.kind === 'answer' && status.reply.text;
    if (!directAnswer) stdout.write(`\nOutcome: ${status.status}${status.failure ? ` - ${oneLine(status.failure.message ?? status.failure.code ?? JSON.stringify(status.failure), 300)}` : ''}\n`);
    if (status.reply?.text) stdout.write(`${clean(status.reply.text).slice(0, 4000)}\n`);
    try {
      const report = JSON.parse((await supervisor.artifact(chat, runId, 'report-json')).content);
      const files = report.changed_files;
      if (Array.isArray(files) && files.length) stdout.write(`${body.delivery === 'apply' && status.delivery?.applied === true ? 'Workspace changes' : 'Changed in the candidate'}: ${files.length} file${files.length === 1 ? '' : 's'}\n${files.slice(0, 20).map((f) => `  ${visiblePath(typeof f === 'string' ? f : f.path)}`).join('\n')}\n`);
    } catch {}
    if ((body.delivery === 'patch' || status.delivery?.applied === false) && status.artifacts?.diff) stdout.write(`Patch: ${quotePathArgument(status.artifacts.diff)}\n`);
    if (!directAnswer) stdout.write(`Duration: ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
    if (!directAnswer && usage?.calls) stdout.write(`Usage: ${usage.input} input + ${usage.output} output tokens in ${usage.calls} model calls; ${usage.cost === null ? 'cost not reported' : `${usage.estimated ? 'estimated ' : ''}cost: ${formatCost(usage.cost)}`}\n`);
    if (!inSession) stdout.write(`Continue: scranton ${continueCommand} "<task>" --data ${quotePathArgument(registry.dataDir)} --project ${project.id} --chat ${chat.id}\n`);
    const code = status.status === 'succeeded' ? 0 : 1;
    // close() aborts learner cycles, so wait for the one this run started; learning never changes the exit code.
    // SIGTERM and SIGHUP stop the learner like Ctrl-C; the learner's parent guard covers a hard kill.
    process.on('SIGTERM', stopLearner); process.on('SIGHUP', stopLearner);
    try {
      const cycle = await supervisor.learning?.(project.id);
      if (cycle && !skipLearning) {
        stderr.write('Learning from this run (skills)...\n');
        stderr.write(`${learnLine(await cycle.done)}\n`);
      }
    } catch (err) { stderr.write(`Skills: learning failed: ${oneLine(err.message, 300)}\n`); }
    return code;
  } finally {
    process.off('SIGINT', onSigint); process.off('SIGTERM', stopLearner); process.off('SIGHUP', stopLearner);
    reader.close();
    await supervisor.close();
  }
}
