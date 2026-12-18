import fs from 'node:fs';
import path from 'node:path';
import { prepareRemoval } from './project-removal.js';
import { createProjectRegistry, validateId, derivedChatTitle, TASKS, NOT_A_PROJECT } from '../core/projects.js';
import { readThoughts } from '../core/live-activity.js';
import { readRunLease } from '../core/run-lease.js';
import { orphanSnapshot } from '../core/run-recovery.js';
import { createRunBriefs, listRuns } from '../core/thread.js';
import { listRestorePoints, undoRun } from '../core/restore-points.js';
import { projectGit } from '../core/project-git.js';
import { createGoalReader, goalUndoPreview } from '../core/goal-status.js';
import { goalReportProse } from '../core/goal-progress.js';
import { readRunDiff } from '../core/worktree.js';
import { isLoopbackAddress } from '../core/network.js';
import { commitRegistry } from '../core/registry-lock.js';
import { createRegistryReads, immediate } from './registry-reads.js';
import { registryState } from './registry-state.js';
import { createControl, readBody, json } from './control.js';
import { createPipelineSupervisor } from '../core/pipeline-supervisor.js';
import { projectSkills } from './skill-routes.js';
import { createProjectJobs } from './project-jobs.js';
import { projectDreams, startDreamTimer } from './dream-routes.js';
import { loadConfig, PACKAGE_ROOT } from '../core/config.js';
import { createModelWindows } from '../core/model-windows.js';
import { createContext } from '../core/context/index.js';
import { notesRevision } from '../core/context/store.js';
import { UNKNOWN_RECIPIENT } from '../core/context/limits.js';
import { desktopLayout } from './app-layout.js';
import { createAgentRoutes } from './agent-routes.js';
import { ASSISTANT_ID } from '../core/state.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
export function authorize(req) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!isLoopbackAddress(req.socket.remoteAddress) || !(host === 'localhost' || isLoopbackAddress(host)) || req.headers['x-scranton-client'] !== '1') throw fail(403, 'Forbidden');
  if (req.headers.origin !== undefined && req.headers.origin !== `http://${host.includes(':') ? `[${host}]` : host}:${req.socket.localPort}`) throw fail(403, 'Forbidden origin');
}
function currentId(hive) {
  try { return JSON.parse(fs.readFileSync(path.join(hive, 'state.json'), 'utf8')).runId; } catch { return null; }
}
function runsFor(hive) {
  const current = currentId(hive);
  return listRuns(hive).map((run) => ({ ...run, current: run.runId === current }));
}
function replay(hive, runId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId)) throw fail(400, 'Invalid run ID');
  const file = path.join(hive, 'runs', runId, 'events.jsonl');
  try {
    const dir = fs.realpathSync(path.join(hive, 'runs'));
    const real = fs.realpathSync(file);
    if (!dir.startsWith(fs.realpathSync(hive) + path.sep) || !real.startsWith(dir + path.sep)) throw fail(403, 'Forbidden archive path');
    if (fs.statSync(file).size > 20 * 1024 * 1024) throw fail(413, 'Archive exceeds 20 MiB');
    const text = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(text) > 20 * 1024 * 1024) throw fail(413, 'Archive exceeds 20 MiB');
    return text.split('\n').slice(0, -1).flatMap((line) => { try { const e = JSON.parse(line); return e && typeof e === 'object' ? [e] : []; } catch { return []; } });
  } catch (err) { if (err.code === 'ENOENT') throw fail(404, 'Run archive not found'); throw err; }
}

export function createRegistryRouter({ dataDir, hiveDir, control, maxConcurrentRuns, projectsRoot, legacyWorkspace, contextFactory, single, reserveUpdate, completeReflection = control?.completeReflection, modelWindows = control?.modelWindows ?? (dataDir ? createModelWindows() : undefined) }) {
  if (!Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns < 1) throw fail(400, 'Invalid maxConcurrentRuns');
  const registry = dataDir ? createProjectRegistry({ dataDir, projectsRoot, nonBlocking: true }) : null;
  if (registry && legacyWorkspace) createProjectRegistry({ dataDir, projectsRoot }).importLegacy(legacyWorkspace);
  registry?.listProjects();
  const chatContext = registry ? createContext({ dataDir, registry }) : null;
  const agentRoutes = createAgentRoutes();
  const contexts = new Map();
  const jobs = createProjectJobs(registry);
  const completed = new Map(), dreams = new Map(), lastSweep = new Map();
  function dreaming(projectId) {
    jobs.current(projectId);
    if (!dreams.has(projectId)) dreams.set(projectId, registry.dreaming(projectId, { completeReflection, isBusy: () => closing || registry.listChats(projectId).some((c) => c.error || live(c)) }));
    return dreams.get(projectId);
  }
  let recent = null;
  let closing = false;
  const reads = createRegistryReads(projection, () => closing);
  const commit = write => commitRegistry(() => {
    const result = write();
    reads.changed();
    return result;
  }, () => closing);
  const goalStatus = createGoalReader();
  const authController = registry ? createControl({ hive: dataDir, ...control, modelWindows, promptsDir: path.join(dataDir, 'prompts') }) : null;
  const pipeline = createPipelineSupervisor({ dataDir: dataDir ?? path.dirname(hiveDir), registry, auth: control?.auth, context: chatContext, modelWindows,
    dreaming: registry ? (projectId) => dreaming(projectId) : undefined,
    checkCapacity, onActivity: reads.changed,
    onStarting(chat, request) {
      return commit(() => registry.updateChat(chat.projectId, chat.id, { engine: 'pipeline', request }));
    }
  });
  const removals = new Set();
  async function remove(work) {
    if (closing) throw fail(409, 'Server is closing');
    const pending = Promise.resolve().then(work);
    removals.add(pending);
    try { return { ok: true, ...await pending }; }
    finally { removals.delete(pending); }
  }
  function forget(project, chat, write) {
    return commit(() => {
      const result = write();
      if (recent?.projectId === project && (!chat || recent.chatId === chat)) recent = null;
      return result;
    });
  }
  const teamLive = (chat, checkingLease = false) =>
    Boolean(contexts.get(chat.hiveDir)?.controller?.activeRun || (!checkingLease && readRunLease(chat.hiveDir)));
  const live = chat => teamLive(chat) || (chat.projectId !== TASKS && pipeline.busy(chat));
  const removalChecks = (chats, deleteHistory) =>
    prepareRemoval(chats, pipeline, teamLive, deleteHistory, () => closing, reads.interactive);
  function checkCapacity() {
    if (!registry) return;
    const owned = pipeline.liveHives();
    for (const [hive, ctx] of contexts) if (ctx.controller?.activeRun) owned.add(hive);
    registry.checkCapacity(maxConcurrentRuns, owned, contexts.keys());
  }
  const defaultProject = () => ({ id: 'default', name: 'Default', workspace: path.resolve(control?.workspace ?? 'workspace') });
  const defaultChat = () => ({ id: 'default', projectId: 'default', title: 'Default', hiveDir: path.resolve(hiveDir), updatedAt: null });
  function context(project, chat) {
    if (single) return single;
    let ctx = contexts.get(chat.hiveDir);
    if (!ctx) {
      const task = Boolean(project.tasks);
      ctx = contextFactory({ hive: chat.hiveDir, control: { ...control, modelWindows, promptsDir: path.join(dataDir, 'prompts'), workspace: task ? registry.taskWorkspace(chat.id) : project.workspace, task, closeAuth: false, prepareThread: true, fixedWorkspace: true,
        demoWorkspace: id => registry.demoWorkspace(project.id, chat.id, id),
        dreaming: task ? undefined : () => dreaming(project.id),
        threadContext: ({ memory, recipients }) => chatContext.forTeam(project.id, chat.id, { memory, recipients }),
        onActivity: reads.changed,
        onStarting() { recent = { projectId: project.id, chatId: chat.id }; },
        acquire(hive, info) {
          return commit(() => registry.claimTeamChat(project.id, chat.id, info, current => {
            if (closing) throw fail(409, 'Server is closing');
            if (current.hiveDir !== hive) throw fail(409, 'Chat location changed');
            if (!task && pipeline.busy(current)) throw fail(409, 'Chat has a non-terminal Pipeline run');
            const lease = readRunLease(hive);
            if (lease) throw fail(409, lease.mode === 'undo' ? 'An undo is running in this chat; wait for it to finish or recover it before starting a run.' : 'Chat is running or requires recovery');
            checkCapacity();
          }));
        }
      } });
      contexts.set(chat.hiveDir, ctx);
    }
    return ctx;
  }
  let lastRecoveryScan = -Infinity;
  function recover(project, chat) {
    // Metadata may have changed during an earlier slice. Do not construct
    // a controller for a removed or relocated chat.
    try {
      if (registry.getChat(project.id, chat.id).hiveDir === chat.hiveDir)
        void context(project, chat).controller?.recoverGone();
    } catch (error) {
      if (![404, 409].includes(error.status)) throw error;
    }
  }
  function *projection(kind, cancelled) {
    const due = Date.now() - lastRecoveryScan >= 1000;
    const briefs = kind === 'guard' ? undefined : pipeline.beginBriefs();
    const view = yield* registryState(registry, pipeline, contexts, due ? recover : null, briefs);
    if (due) lastRecoveryScan = Date.now();
    if (kind === 'projects') {
      const result = yield* projectListing(view, cancelled);
      yield* briefs.complete();
      return result;
    }
    if (kind === 'busy' || kind === 'guard') return yield* view.busy();
    if (kind === 'control') return yield* view.aggregate(authController, snapshot);
    if (kind === 'recent') return view.chats.filter(c => !c.error)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0];
  }
  function recoverGone() {
    if (single) { void single.controller?.recoverGone(); return; }
    if (Date.now() - lastRecoveryScan >= 1000) return reads.read('recover');
  }
  // HTTP requests report any persistent registry errors. A failed
  // background scan must not become an unhandled rejection on startup.
  const startup = recoverGone()?.catch(() => { lastRecoveryScan = -Infinity; });
  function snapshot(chat) {
    if (chat.engine === 'pipeline') return pipeline.snapshot(chat);
    const ctx = single ?? contexts.get(chat.hiveDir);
    if (ctx?.controller) return ctx.controller.snapshot();
    const lease = readRunLease(chat.hiveDir);
    return { v: 1, enabled: true, run: null, pendingHuman: null, lastExit: completed.get(chat.hiveDir) ?? null, recoveryRequired: Boolean(lease), orphan: lease ? orphanSnapshot(chat.hiveDir) : null };
  }
  const runBriefs = createRunBriefs();
  function *chatSummary(chat, view, historyFor) {
    if (chat.engine === 'pipeline' && !chat.error) {
      const history = yield* view.history(chat), { runs } = history, last = runs.at(-1);
      if (history.active) pipeline.recoverCancellation(chat, history.active);
      const statuses = { running: 'running', awaiting_approval: 'needs_human', succeeded: 'done', failed: 'failed', suspended: 'stopped', rejected: 'stopped', cancelled: 'stopped' };
      return { id: chat.id, title: chat.title, ...(chat.mixed ? { mixed: true } : {}), engine: 'pipeline', status: pipeline.snapshot(chat, history).run ? 'running' : statuses[last?.status] ?? 'idle', updatedAt: last?.updatedAt ?? chat.updatedAt, runs: runs.length + (chat.mixed ? (yield* historyFor(chat.hiveDir)).length : 0) };
    }
    if (chat.error) return { id: chat.id, title: chat.title, status: 'error', error: chat.error, updatedAt: chat.updatedAt, runs: 0 };
    const s = view ? { run: view.occupied.has(chat.hiveDir), pendingHuman: contexts.get(chat.hiveDir)?.controller?.pendingHuman }
      : snapshot(chat);
    const runs = view ? yield* historyFor(chat.hiveDir) : listRuns(chat.hiveDir);
    const last = runs.at(-1);
    const statuses = { success: 'done', partial: 'done', finished: 'done', aborted: 'stopped', failed: 'failed' };
    // without a registry the one chat has no title of its own: it is called what it was first asked
    const title = !registry && runs[0]?.goal ? derivedChatTitle(String(runs[0].goal)) : chat.title;
    return { id: chat.id, title, ...(chat.mixed ? { mixed: true } : {}), ...(chat.engine === 'task' ? { engine: 'task' } : {}), status: s.pendingHuman ? 'needs_human' : s.run || s.recoveryRequired ? 'running' : statuses[last?.status] ?? 'idle', updatedAt: last?.endedAt ?? last?.startedAt ?? chat.updatedAt, runs: runs.length + (chat.mixed ? (yield* view.history(chat)).runs.length : 0) };
  }
  function *projectListing(view, cancelled) {
    const historyFor = view && runBriefs(cancelled);
    const projects = [];
    let tasks;
    const scopes = view?.scopes ?? [{ project: defaultProject(), chats: [defaultChat()] }];
    for (const { project, chats } of scopes) {
      const summaries = [];
      for (const chat of chats) {
        try { summaries.push(yield* chatSummary(chat, view, historyFor)); }
        catch (error) {
          if (![403, 409].includes(error.status) || !(chat.engine === 'pipeline' || chat.mixed)) throw error;
          summaries.push({ id: chat.id, title: chat.title, ...(chat.engine && { engine: chat.engine }),
            ...(chat.mixed && { mixed: true }), status: 'error', error: 'Unreadable Pipeline history', updatedAt: chat.updatedAt, runs: 0 });
        }
        yield;
      }
      if (project.id === TASKS) tasks = { id: TASKS, chats: summaries };
      else {
        const saved = chats.findLast(chat => chat.goal);
        projects.push({ ...project, ...(saved ? { goalChatId: saved.id } : {}), chats: summaries });
      }
    }
    if (view) yield* historyFor.complete();
    return { mode: registry ? 'registry' : 'single', ...(registry ? { projectsRoot: registry.projectsRoot, git: Boolean(control) } : {}),
      maxConcurrentRuns, running: view ? view.occupied.size : Number(Boolean(single.controller?.activeRun)), projects, ...(tasks && { tasks }) };
  }
  const reaper = registry ? setInterval(() => {
    for (const [hive, ctx] of contexts) {
      void ctx.controller.recoverGone();
      if (!ctx.inFlight && !ctx.subscribers && !ctx.controller.activeRun && !readRunLease(hive)) {
        const exit = ctx.controller.lastExit;
        if (exit) completed.set(hive, exit);
        contexts.delete(hive);
        void ctx.close();
      }
    }
  }, 1000) : null;
  reaper?.unref();
  const dreamTimer = registry ? startDreamTimer({
    registry, auth: control?.auth, lastSweep, dreaming,
    current: (id, dream) => !closing && dreams.get(id) === dream && !jobs.removing(id)
  }) : null;
  async function inspectContext(project, chat, req) {
    let activeRunId;
    try {
      activeRunId = chat.engine === 'pipeline' ? pipeline.list(chat).active
        : contexts.get(chat.hiveDir)?.controller?.activeRun?.runId ?? readRunLease(chat.hiveDir)?.runId;
    } catch {}
    let memory = chat.engine === 'pipeline' ? [] : '';
    if (!project.tasks) try { const dream = dreaming(project.id); memory = chat.engine === 'pipeline' ? dream.structuredContext() : dream.context(); } catch {}
    let recipients;
    if (chat.engine === 'pipeline') {
      const query = new URL(req?.url ?? '/', 'http://localhost').searchParams;
      const provider = query.get('provider'), model = query.get('model');
      if (provider !== null || model !== null) {
        if ([provider, model].some((v) => typeof v !== 'string' || v.length < 1 || v.length > 256 || /[\s\x00-\x1f\x7f-\x9f]/.test(v)) || query.getAll('provider').length !== 1 || query.getAll('model').length !== 1) throw fail(400, 'Invalid context model');
        try { recipients = { planner: await modelWindows.resolve({ provider, model }) }; } catch {}
      }
    } else {
      recipients = { planner: UNKNOWN_RECIPIENT, developer: UNKNOWN_RECIPIENT };
      try {
        const config = loadConfig({ cwd: PACKAGE_ROOT, validateWorkflow: false, env: { ...process.env, SCRANTON_DATA: '', SCRANTON_SETTINGS_DIR: dataDir }, flags: { workspace: project.workspace, hive: chat.hiveDir, gates: control?.gates } });
        const [planner, developer] = await Promise.all((project.tasks ? [ASSISTANT_ID, ASSISTANT_ID] : ['michael', 'dwight']).map((id) => modelWindows.resolve(config.agents[id].modelSetting.value)));
        recipients = { planner, developer };
      } catch { /* Invalid configuration must not hide the context document. */ }
    }
    return chatContext.inspect(project.id, chat.id, { activeRunId, memory, recipients });
  }
  async function scoped(req, res, project, chat, suffix) {
    if (suffix === '/restore-points' || suffix === '/undo') {
      if (!registry) throw fail(404, 'Not found');
      const demoWorkspace = id => registry.demoWorkspace(project.id, chat.id, id);
      if (suffix === '/restore-points' && req.method === 'GET') return json(res, 200, { points: chat.engine === 'pipeline' && !chat.mixed ? [] : listRestorePoints(chat.hiveDir, { demoWorkspace }).map(({ workspace, ...point }) => point) });
      if (suffix === '/undo' && req.method === 'POST') {
        const body = await readBody(req);
        if (Object.keys(body).some((key) => !['runId', 'force'].includes(key)) || body.runId !== undefined && (typeof body.runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.runId)) || body.force !== undefined && typeof body.force !== 'boolean') throw fail(400, 'Expected only optional runId (restore point ID) and force (boolean)');
        // A task run integrates nothing into a workspace (outside writes are never covered), so it keeps no restore point.
        if (chat.engine === 'task') throw fail(404, 'No restore point available');
        if (snapshot(chat).run || (chat.mixed && pipeline.busy(chat))) throw fail(409, 'A run is active in this chat; stop it before undo.');
        const siblings = registry.listChats(project.id).filter((c) => c.id !== chat.id);
        if (siblings.some((c) => snapshot(c).run)) throw fail(409, 'A run is active in another chat of this project; stop or recover it before undo.');
        if (chat.engine === 'pipeline' && !chat.mixed) throw fail(404, 'No restore point available');
        try { return json(res, 200, await undoRun({ hiveDir: chat.hiveDir, demoWorkspace, siblings: siblings.map((c) => c.hiveDir), ...body })); }
        catch (err) {
          if (err.message === 'No restore point available') throw fail(404, err.message);
          if (err.status === 409 && err.message.startsWith('Newer runs must be undone first:')) throw fail(409, err.message.replace('undo it with --force or leave both.', 'force its undo or leave both.'));
          throw err;
        }
      }
      throw fail(404, 'Not found');
    }
    if (suffix === '/context' || suffix.startsWith('/context/')) {
      if (!chatContext) throw fail(404, 'Not found');
      if (suffix === '/context' && req.method === 'GET') return json(res, 200, await inspectContext(project, chat, req));
      if (['/context/reset', '/context/restore'].includes(suffix) && req.method === 'POST') {
        const body = await readBody(req);
        if (Object.keys(body).length) throw fail(400, 'Expected an empty JSON object');
        await chatContext[suffix.endsWith('/reset') ? 'reset' : 'restore'](project.id, chat.id);
        return json(res, 200, await inspectContext(project, chat));
      }
      throw fail(404, 'Not found');
    }
    if (suffix === '/pipeline' || suffix.startsWith('/pipeline/')) {
      if (!registry || project.tasks) throw fail(409, 'This chat does not use the pipeline engine');
      if (suffix === '/pipeline' && req.method === 'GET') return json(res, 200, pipeline.list(chat));
      if (suffix === '/pipeline/runs' && req.method === 'POST') return json(res, 202, await pipeline.start(project, chat, await readBody(req)));
      const run = /^\/pipeline\/runs\/([^/]+)(?:\/(decision|resume|cancel|artifacts\/[^/]+))?$/.exec(suffix);
      if (run) {
        if (!run[2] && req.method === 'GET') {
          const raw = new URL(req.url, 'http://localhost').searchParams.get('after') ?? '0';
          if (!/^\d+$/.test(raw)) throw fail(400, 'Invalid event sequence');
          return json(res, 200, await pipeline.inspect(chat, run[1], Number(raw)));
        }
        if (run[2]?.startsWith('artifacts/') && req.method === 'GET') return json(res, 200, await pipeline.artifact(chat, run[1], run[2].slice(10)));
        if (['decision', 'resume', 'cancel'].includes(run[2]) && req.method === 'POST') return json(res, 202, await pipeline.action(chat, run[1], run[2], await readBody(req)));
      }
      return json(res, 404, { error: 'Not found' });
    }
    if (chat.engine === 'pipeline' && req.method === 'POST' && ['/chat', '/hitl', '/stop', '/release', '/runs/stop', '/runs/release'].includes(suffix)) throw fail(409, 'This chat uses the pipeline engine');
    if (suffix === '/approvals') {
      if (req.method === 'POST' && single && !single.controller) throw fail(404, 'Not found');
      return agentRoutes.approvals(req, res, chat.hiveDir, registry ? { projectId: project.id, chatId: chat.id } : undefined);
    }
    const agentStream = /^\/runs\/([^/]+)\/agents\/([^/]+)\/stream$/.exec(suffix);
    if (agentStream && req.method === 'GET') return agentRoutes.stream(req, res, chat.hiveDir, agentStream[1], agentStream[2], registry ? { projectId: project.id, chatId: chat.id } : undefined);
    if (suffix === '/runs' && req.method === 'GET') { json(res, 200, { runs: runsFor(chat.hiveDir) }); return; }
    const archive = /^\/runs\/([^/]+)\/events$/.exec(suffix);
    if (archive && req.method === 'GET') { json(res, 200, { events: replay(chat.hiveDir, archive[1]) }); return; }
    // what the run integrated into the workspace, read from its private repository; 404: it kept none
    const changes = /^\/runs\/([^/]+)\/diff$/.exec(suffix);
    if (changes && req.method === 'GET') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(changes[1])) throw fail(400, 'Invalid run ID');
      const diff = await readRunDiff({ hiveDir: chat.hiveDir, runId: changes[1] });
      if (!diff) throw fail(404, 'This run kept no diff');
      json(res, 200, { runId: changes[1], content: diff.content, truncated: diff.truncated }); return;
    }
    // what the run's models reasoned and wrote, block by block (thoughts.jsonl); 404: the run kept none
    const thoughts = /^\/runs\/([^/]+)\/thoughts$/.exec(suffix);
    if (thoughts && req.method === 'GET') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(thoughts[1])) throw fail(400, 'Invalid run ID');
      const raw = new URL(req.url, 'http://localhost').searchParams.get('after') ?? '0';
      if (!/^\d{1,12}$/.test(raw)) throw fail(400, 'Invalid sequence');
      const doc = readThoughts(chat.hiveDir, thoughts[1], Number(raw));
      if (!doc) throw fail(404, 'This run kept no thoughts');
      json(res, 200, doc); return;
    }
    const ctx = context(project, chat);
    if (suffix === '/events' && req.method === 'GET') return ctx.handleEvents(req, res);
    if (suffix === '/live' && req.method === 'GET') return ctx.handleLive(req, res);
    if (suffix === '/state' && req.method === 'GET') return ctx.handleState(req, res);
    if (suffix === '/control' && req.method === 'GET') {
      const s = ctx.controller?.snapshot() ?? { v: 1, enabled: false };
      if (s.lastExit == null && completed.has(chat.hiveDir)) s.lastExit = completed.get(chat.hiveDir);
      return json(res, 200, s);
    }
    const mapped = { '/runs': '/api/runs', '/chat': '/api/chat', '/hitl': '/api/hitl', '/stop': '/api/runs/stop', '/runs/stop': '/api/runs/stop', '/release': '/api/runs/release', '/runs/release': '/api/runs/release' }[suffix];
    if (mapped && req.method === 'POST' && ctx.controller) {
      ctx.inFlight = (ctx.inFlight ?? 0) + 1;
      try { return await ctx.controller.handle(req, res, mapped); }
      finally { ctx.inFlight--; }
    }
    json(res, 404, { error: 'Not found' });
  }
  return {
    authController,
    recoverGone,
    async handle(req, res, pathname) {
      const scopedPath = /^\/api\/projects\/([^/]+)\/chats\/([^/]+)(\/.*)$/.exec(pathname);
      const chatRoute = /^\/api\/projects\/([^/]+)\/chats(?:\/(rename|remove))?$/.exec(pathname);
      const projectsRoute = ['/api/projects', '/api/projects/rename', '/api/projects/remove'].includes(pathname);
      const agentPath = pathname === '/api/approvals' || /^\/api\/runs\/[^/]+\/agents\/[^/]+\/stream$/.test(pathname);
      const alias = registry && (agentPath || ['/events', '/api/live', '/api/state', '/api/runs', '/api/chat', '/api/hitl', '/api/stop', '/api/runs/stop', '/api/runs/release', '/api/control'].includes(pathname));
      const dreamPath = /^\/api\/projects\/([^/]+)\/dreaming(?:\/(preview|sweep|settings|rollback|proposal|propose|proposal\/apply|proposal\/reject|cancel))?$/.exec(pathname);
      const contextPath = /^\/api\/projects\/([^/]+)\/context(?:\/(.*))?$/.exec(pathname);
      const gitPath = /^\/api\/projects\/([^/]+)\/git$/.exec(pathname);
      const goalPath = /^\/api\/projects\/([^/]+)\/goal(\/undo-preview)?$/.exec(pathname);
      const skillsPath = /^\/api\/projects\/([^/]+)\/skills(\/journal)?$/.exec(pathname);
      const detectPath = /^\/api\/projects\/([^/]+)\/pipeline\/detect$/.exec(pathname);
      const busyPath = pathname === '/api/app/busy';
      const layoutPath = registry && control && pathname === '/api/app/layout';
      if (!layoutPath && !busyPath && !scopedPath && !chatRoute && !projectsRoute && !alias && !agentPath && !['/api/runs', '/api/pipeline', '/api/pipeline/sandbox/build'].includes(pathname) && !detectPath && !dreamPath && !contextPath && !skillsPath && !gitPath && !goalPath) return false;
      if (!registry && (contextPath || scopedPath?.[3] === '/context' || scopedPath?.[3].startsWith('/context/'))) throw fail(404, 'Not found');
      if (!registry && !scopedPath && !chatRoute && !projectsRoute && pathname === '/api/runs' && req.method !== 'GET') return false;
      authorize(req);
      if (!registry && pathname === '/api/runs' && req.method === 'GET') { json(res, 200, { runs: runsFor(defaultChat().hiveDir) }); return true; }
      if (!registry && agentPath) { await scoped(req, res, defaultProject(), defaultChat(), pathname.slice(4)); return true; }
      if (closing) throw fail(409, 'Server is closing');
      if (layoutPath) {
        if (req.method !== 'GET' && req.method !== 'POST') throw fail(405, 'Method not allowed');
        const patch = req.method === 'POST' ? await readBody(req) : undefined;
        json(res, 200, await commitRegistry(() => desktopLayout(registry, patch), () => closing));
        return true;
      }
      if (goalPath) {
        if (!registry) throw fail(409, 'single_mode');
        if (req.method !== 'GET') throw fail(405, 'Method not allowed');
        const project = registry.getProject(goalPath[1]);
        const saved = registry.projectGoal(project.id);
        if (!saved) {
          if (goalPath[2]) throw fail(404, 'No saved goal in this project');
          json(res, 200, { goal: null }); return true;
        }
        const { hiveDir } = registry.getChat(project.id, saved.chatId);
        if (goalPath[2]) {
          const preview = await goalUndoPreview(registry, project, saved, hiveDir, live);
          json(res, 200, { preview }); return true;
        }
        // Keep private checkout locations, fingerprints and raw gate reports out of the panel.
        const { milestones, feedback, finalQA, ...goal } = await goalStatus(saved, hiveDir, registry.dataDir);
        const current = registry.projectGoal(project.id);
        if (current?.chatId !== saved.chatId || current.runId !== saved.runId || current.status !== saved.status)
          throw fail(409, 'Goal changed while reading. Refresh its status.');
        goal.milestones = milestones.map(({ id, title, status, openChecks }) => ({ id, title, status, openChecks }));
        goal.finalQA = finalQA && { keyword: finalQA.keyword, runId: finalQA.runId, at: finalQA.at,
          checks: finalQA.checks, scripted: finalQA.shell?.scripted, revalidate: finalQA.revalidate, report: goalReportProse(finalQA.text) };
        json(res, 200, { goal }); return true;
      }
      if (busyPath) {
        if (req.method !== 'GET') throw fail(405, 'Method not allowed');
        const guard = req.headers['x-scranton-update-guard'];
        let counts;
        if (registry) counts = guard === undefined ? await reads.read('busy', res) : immediate(projection('guard'));
        else {
          const chat = defaultChat(), s = snapshot(chat);
          counts = { running: Number(Boolean(s.run || readRunLease(chat.hiveDir) || s.recoveryRequired)), waitingForHuman: Number(Boolean(s.pendingHuman)) };
        }
        if (!counts) return true;
        json(res, 200, guard === undefined ? counts : reserveUpdate(guard, counts)); return true;
      }
      if (contextPath) {
        const projectId = contextPath[1], action = contextPath[2];
        registry.getProject(projectId);
        const reply = (document) => {
          res.setHeader('X-Scranton-Notes-Revision', notesRevision(document.notes.text));
          json(res, 200, document);
          return true;
        };
        if (action === undefined && req.method === 'GET') return reply(await chatContext.status(projectId));
        if (!['settings', 'notes'].includes(action) || req.method !== 'POST') throw fail(404, 'Not found');
        const { expected, ...body } = await readBody(req);
        if (action === 'settings' && (!Object.keys(body).length || Object.keys(body).some((key) => !['crossChat', 'budget', 'models'].includes(key)))) throw fail(400, 'Expected a context settings patch');
        if (action === 'notes' && (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'text'))) throw fail(400, 'Expected only text');
        if (action === 'notes' && (typeof body.text !== 'string' || body.text.length > 16000)) throw fail(400, 'text must be a string of at most 16000 characters');
        return reply(await jobs.run(projectId, () => action === 'settings'
          ? chatContext.configure(projectId, body, expected) : chatContext.setNotes(projectId, body.text, expected)));
      }
      if (dreamPath) {
        if (!registry) throw fail(409, 'single_mode');
        return projectDreams(req, res, dreamPath, { dreaming, jobs, auth: control?.auth, lastSweep });
      }
      if (gitPath) {
        if (!registry || !control) throw fail(404, 'Not found');
        if (req.method !== 'POST') throw fail(405, 'Method not allowed');
        const project = registry.getProject(gitPath[1]);
        const body = await readBody(req);
        if (typeof body.action !== 'string' || Object.keys(body).some((key) => !['action', 'args'].includes(key))) throw fail(400, 'Expected a Git action and optional arguments.');
        // A dismissed preview or question no longer has a reader. Writes
        // run to completion even if the drawer closes or the socket drops.
        const abort = new AbortController();
        const disconnect = () => abort.abort();
        if (['status', 'diff', 'log', 'show', 'ask'].includes(body.action)) {
          res.once('close', disconnect);
          if (res.destroyed) disconnect();
        }
        try {
          const result = await projectGit(project.workspace, body.action, body.args, { dataDir, registered: true, signal: abort.signal });
          json(res, 200, result); return true;
        } finally { res.off('close', disconnect); }
      }
      if (skillsPath) {
        if (!registry) throw fail(409, 'single_mode');
        return projectSkills(req, res, skillsPath, { dataDir, pipeline, jobs });
      }
      if (pathname === '/api/pipeline' && req.method === 'GET') { json(res, 200, await pipeline.capability()); return true; }
      if (pathname === '/api/pipeline/sandbox/build' && req.method === 'POST') { json(res, 202, await pipeline.buildSandbox(await readBody(req))); return true; }
      if (detectPath && req.method === 'POST') {
        if (!registry) throw fail(409, 'single_mode');
        json(res, 200, await pipeline.detect(registry.getProject(detectPath[1]), await readBody(req))); return true;
      }
      if (pathname === '/api/projects' && req.method === 'GET') {
        const result = registry ? await reads.read('projects', res) : immediate(projectListing(null));
        if (result) json(res, 200, result);
        return true;
      }
      if (alias && pathname === '/api/control' && req.method === 'GET') {
        const result = await reads.read('control', res);
        if (result) json(res, 200, result);
        return true;
      }
      if (scopedPath || (alias && !projectsRoute)) {
        const suffix = scopedPath?.[3] ?? (pathname === '/events' ? '/events' : pathname.slice(4));
        // Let startup discover dead owners before the first admission.
        // Never wait on unrelated asynchronous container cleanup.
        if (startup && req.method === 'POST' && (suffix === '/runs' || suffix === '/pipeline/runs' ||
            /^\/pipeline\/runs\/[^/]+\/(?:decision|resume)$/.test(suffix))) {
          await startup;
          if (closing) throw fail(409, 'Server is closing');
        }
        let p = scopedPath?.[1] ?? recent?.projectId;
        let c = scopedPath?.[2] ?? recent?.chatId;
        if (registry && !p) {
          const chat = await reads.read('recent', res);
          if (res.destroyed) return true;
          p = recent?.projectId ?? chat?.projectId; c = recent?.chatId ?? chat?.id;
        }
        if (!p && registry) throw fail(404, 'No active chat');
        const project = registry ? registry.getScope(p) : defaultProject();
        const chat = registry ? registry.getChat(p, c) : defaultChat();
        if (!registry && (p !== 'default' || c !== 'default')) throw fail(404, 'Chat not found');
        await scoped(req, res, project, chat, suffix); return true;
      }
      if (req.method !== 'POST') throw fail(404, 'Not found');
      const body = await readBody(req);
      if (!registry) throw fail(409, 'single_mode');
      if (projectsRoute) {
        const allowed = pathname === '/api/projects' ? ['name', 'workspace', 'create'] : pathname.endsWith('/rename') ? ['id', 'name'] : ['id', 'deleteHistory'];
        if (Object.keys(body).some((k) => !allowed.includes(k))) throw fail(400, 'Unexpected request field');
        if (pathname !== '/api/projects' && body.id === TASKS) throw fail(400, NOT_A_PROJECT);
        if (pathname === '/api/projects') json(res, 201, { project: await commit(() => registry.addProject(body)) });
        else if (pathname.endsWith('/rename')) json(res, 200, { project: await commit(() => registry.renameProject(body.id, body.name)) });
        else {
          if (body.deleteHistory !== undefined && typeof body.deleteHistory !== 'boolean') throw fail(400, 'Invalid deleteHistory');
          const snapshot = new Map();
          const checks = await removalChecks(registry.walkChats(body.id, snapshot), body.deleteHistory);
          const result = await remove(() => jobs.remove(body.id, async () => {
            await dreams.get(body.id)?.close(); dreams.delete(body.id); lastSweep.delete(body.id);
            await pipeline.cancelLearning(body.id);
            return forget(body.id, null, () => registry.removeProject(body.id, { deleteHistory: body.deleteHistory, snapshot, ...checks }));
          }));
          json(res, 200, result);
        }
        return true;
      }
      if (chatRoute) {
        const p = validateId(chatRoute[1]), action = chatRoute[2];
        const allowed = action === 'remove' ? ['id'] : action === 'rename' ? ['id', 'title'] : ['title', 'engine'];
        if (Object.keys(body).some((k) => !allowed.includes(k))) throw fail(400, 'Unexpected request field');
        if (!action) json(res, 201, { chat: await commit(() => registry.createChat(p, body)) });
        else if (action === 'rename') json(res, 200, { chat: await commit(() => registry.updateChat(p, body.id, { title: body.title })) });
        else {
          const checks = await removalChecks([registry.getChat(p, body.id)], true);
          const result = await remove(() => forget(p, body.id, () =>
            registry.removeChat(p, body.id, checks.isRunning, checks.cleanupChat)));
          json(res, 200, result);
        }
        return true;
      }
      throw fail(404, 'Not found');
    },
    async close() {
      closing = true; clearInterval(reaper); clearInterval(dreamTimer);
      agentRoutes.close();
      const errors = [];
      const drain = async (closers) => {
        const results = await Promise.allSettled(closers.map((close) => Promise.resolve().then(close)));
        errors.push(...results.filter((r) => r.status === 'rejected').map((r) => r.reason));
      };
      await Promise.allSettled(removals);
      await drain([...dreams.values()].map((dream) => () => dream.close()));
      dreams.clear(); lastSweep.clear();
      await drain([...contexts.values()].map((ctx) => () => ctx.close()));
      await drain([() => pipeline.close(), () => authController?.close()]);
      if (errors.length) throw new AggregateError(errors, 'Registry resource cleanup failed');
    }
  };
}
