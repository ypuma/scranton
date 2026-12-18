import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { commitRegistry, createRegistryLock } from './registry-lock.js';
import { ID, validateId, key, within, canonical, workspacePaths } from './registry-paths.js';
import { pipelinePending } from './pipeline-listing.js';
export { validateId } from './registry-paths.js';
import { sameFileIdentity } from './context/file-identity.js';
import { writeFileAtomicSync } from './util.js';
import { listRuns } from './thread.js';
import { acquireRunLease, readRunLease, releaseRunLease, runOwnerStatus } from './run-lease.js';
import { isolationRemovalTargets } from './worktree.js';
import { commitRemoval, finishRemoval } from './removal.js';
import { createDreaming } from './dreaming/index.js';
import { createStorage as createDreamingStorage } from './dreaming/storage.js';
import { createDreamingSources } from './dreaming-sources.js';
import { createDreamingReflectionSources } from './dreaming-reflection-sources.js';

/** The desktop app's data folder (Tauri app_data_dir), so CLI runs and the app share projects. */
export function defaultDataDir(env = process.env, platform = process.platform, home = env.HOME || os.homedir()) {
  const base = platform === 'win32' ? env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, 'dev.scranton.desktop');
}
import { completeDreaming } from './dreaming-completion.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
// Task chats live in this reserved scope: no project, no workspace, never listed among projects.
export const TASKS = 'tasks';
export const NOT_A_PROJECT = 'Task chats belong to no project; this is only available for projects';
function label(value, max, fallback) {
  value ??= fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw fail(400, 'Invalid name or title');
  return value.trim();
}
export const derivedChatTitle = (request) => request.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 60).toWellFormed() || 'New chat';
function read(file, optional = false) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid metadata');
    return value;
  }
  catch (err) { if (optional && err.code === 'ENOENT') return null; throw fail(409, 'Corrupt registry metadata; file was not changed'); }
}
const write = (file, value) => writeFileAtomicSync(file, JSON.stringify(value, null, 2) + '\n');

/** Why `dir` can never be a project workspace (filesystem root, home, the data directory...), or null. */
export function forbiddenWorkspace(dir, dataDir) {
  const real = canonical(path.resolve(dir));
  const realData = canonical(path.resolve(dataDir));
  const pi = canonical(path.join(os.homedir(), '.pi'));
  const forbidden = [path.parse(real).root, os.homedir(), process.env.WINDIR].filter(Boolean).map((p) => canonical(path.resolve(p)));
  if (within(real, realData) || within(realData, real) || within(pi, real) || within(real, pi) || forbidden.some((p) => key(real) === key(p)) || (process.env.WINDIR && within(real, canonical(process.env.WINDIR)))) return 'Forbidden workspace';
  return null;
}

export function createProjectRegistry({ dataDir, nonBlocking = false, projectsRoot = path.join(os.homedir(), 'Documents', 'Scranton', 'projects') } = {}) {
  if (!dataDir) throw fail(400, 'Data directory required');
  const data = path.resolve(dataDir);
  fs.mkdirSync(data, { recursive: true });
  const realData = fs.realpathSync.native(data);
  const file = path.join(data, 'projects.json');
  const locked = createRegistryLock(realData, { nonBlocking });
  function safePath(...parts) {
    const target = path.join(data, 'projects', ...parts);
    if (!within(canonical(target), realData)) throw fail(409, 'Registry path escapes data directory');
    return target;
  }
  function listProjects({ required = false } = {}) {
    const record = read(file, !required);
    if (!record) return [];
    if (record.v !== 1 || !Array.isArray(record.projects)) throw fail(409, 'Corrupt projects.json');
    const ids = new Set(), workspaces = new Set();
    for (const p of record.projects) {
      if (!p || typeof p.id !== 'string' || !ID.test(p.id) || typeof p.name !== 'string' || !p.name.trim() || typeof p.workspace !== 'string' || !path.isAbsolute(p.workspace) || typeof p.createdAt !== 'string' || ids.has(p.id) || workspaces.has(key(p.workspace))) throw fail(409, 'Corrupt projects.json');
      ids.add(p.id); workspaces.add(key(p.workspace));
    }
    // A hand-written entry cannot take over the reserved task scope.
    return record.projects.filter((p) => p.id !== TASKS);
  }
  function getProject(id, { requireWorkspace = false } = {}) {
    validateId(id);
    if (id === TASKS) throw fail(400, NOT_A_PROJECT);
    const project = listProjects().find((p) => p.id === id);
    if (!project) throw fail(404, 'Project not found');
    // History stays readable even when the project drive has been disconnected.
    if (requireWorkspace) {
      let folder;
      try { folder = fs.statSync(project.workspace, { throwIfNoEntry: false }); }
      catch { throw fail(409, `Cannot access the workspace for project ${id}. Check the folder permissions before running.`); }
      if (!folder?.isDirectory()) throw fail(409, `The workspace for project ${id} does not exist or is not a folder. Restore the folder before running.`);
    }
    return project;
  }
  /** A project, or the task scope `{ id: 'tasks', tasks: true }`; what chats belong to. */
  function getScope(id) {
    if (id === TASKS) return { id: TASKS, tasks: true };
    return getProject(id);
  }
  // The private working folder of a task chat; never a project workspace (it is inside the data directory).
  function demoWorkspace(projectId, chatId, runId) {
    const parts = [validateId(projectId), 'chats', validateId(chatId), 'demo-' + validateId(runId)];
    const dir = safePath(...parts);
    if (key(canonical(dir)) !== key(path.join(realData, 'projects', ...parts))) throw fail(409, 'Demo folder moved');
    return dir;
  }
  const taskWorkspace = (chatId) => safePath(TASKS, 'chats', validateId(chatId), 'work');
  function readChat(projectId, id, checkedParent, snapshot) {
    const dir = checkedParent ? path.join(checkedParent, id) : safePath(projectId, 'chats', id);
    const chatFile = path.join(dir, 'chat.json');
    try {
      if (checkedParent && !fs.lstatSync(dir).isDirectory()) throw fail(409, 'Invalid chat directory');
      const file = fs.lstatSync(chatFile, { bigint: Boolean(snapshot), throwIfNoEntry: false });
      if (!file) return null;
      if (!file.isFile()) throw fail(409, 'Corrupt chat metadata');
      const prior = checkedParent && snapshot?.get(id);
      if (prior && prior.file.mode === file.mode && sameFileIdentity(prior.file, file)) return prior.chat;
      const chat = read(chatFile, true);
      if (!chat) return null;
      if (chat.id !== id || chat.projectId !== projectId || typeof chat.title !== 'string' ||
          typeof chat.hiveDir !== 'string' || !path.isAbsolute(chat.hiveDir) ||
          typeof chat.createdAt !== 'string' || typeof chat.updatedAt !== 'string') throw fail(409, 'Corrupt chat metadata');
      if (!checkedParent && snapshot && file.ctimeNs < BigInt(Date.now() - 2000) * 1000000n)
        snapshot.set(id, { file, chat });
      return chat;
    } catch {
      return { id, projectId, title: 'Unreadable chat', error: 'Corrupt chat metadata',
        hiveDir: safePath(projectId, 'chats', id, 'hive'), createdAt: '', updatedAt: null };
    }
  }
  function *chatRows(projectId, locked = false, snapshot) {
    const dir = safePath(projectId, 'chats');
    let ids;
    try { ids = fs.readdirSync(dir); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
    // Only the synchronous destructive pass can reuse the checked parent.
    if (locked && fs.realpathSync.native(dir) !== path.join(realData, 'projects', projectId, 'chats'))
      throw fail(409, 'Chat storage location changed');
    // Yield even for a removed chat so a desktop sweep can pause between
    // file reads in a registry with a long history of deletions.
    for (const id of ids) if (ID.test(id)) yield readChat(projectId, id, locked ? dir : undefined, snapshot);
  }
  const byDate = (a, b) => a.createdAt.localeCompare(b.createdAt);
  const walkChats = (projectId, snapshot) => chatRows(getScope(projectId).id, false, snapshot);
  function listChats(projectId) {
    return [...walkChats(projectId)].filter(Boolean).sort(byDate);
  }
  function *walkScopes() {
    for (const project of [...listProjects(), getScope(TASKS)]) {
      const chats = [];
      yield { project, chats };
      for (const chat of chatRows(project.id)) {
        if (chat) chats.push(chat);
        yield { project, chat };
      }
      chats.sort(byDate);
    }
  }
  function listScopes() {
    const scopes = [];
    for (const row of walkScopes()) if (row.chats) scopes.push(row);
    return scopes;
  }
  // Admission always runs synchronously under locked(). Other processes
  // may hold leases that this server has never observed.
  function checkCapacity(limit, owned = [], detached = []) {
    const busy = new Set(owned);
    const check = () => { if (busy.size >= limit) throw fail(429, 'too_many_runs'); };
    check();
    const seen = new Set(busy);
    function count(hive) {
      if (seen.has(hive)) return;
      seen.add(hive);
      if (readRunLease(hive)) { busy.add(hive); check(); }
    }
    for (const hive of detached) count(hive);
    for (const { chat } of walkScopes()) if (chat) count(chat.hiveDir);
  }
  function getChat(projectId, id) {
    validateId(id);
    getScope(projectId);
    const chat = readChat(projectId, id);
    if (!chat) throw fail(404, 'Chat not found');
    if (chat.error) throw fail(409, chat.error);
    return chat;
  }
  function workspacePath(workspace, create) {
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw fail(400, 'Workspace must be absolute');
    const real = canonical(path.resolve(workspace));
    if (forbiddenWorkspace(real, realData)) throw fail(400, 'Forbidden workspace');
    if (!fs.existsSync(real)) {
      if (!create) throw fail(400, 'Workspace does not exist');
      fs.mkdirSync(real, { recursive: true });
    }
    if (!fs.statSync(real).isDirectory()) throw fail(400, 'Workspace must be a directory');
    return fs.realpathSync.native(real);
  }
  function addProject({ name, workspace, create = false } = {}) {
    return locked(() => {
      const projects = listProjects();
      name = label(name, 120);
      if (typeof create !== 'boolean') throw fail(400, 'Invalid create');
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 25) || 'project';
      let id;
      do { id = `${slug}-${randomUUID().slice(0, 8)}`; }
      while (projects.some(p => p.id === id) || fs.lstatSync(safePath(id), { throwIfNoEntry: false }));
      const ws = workspacePath(workspace ?? path.join(projectsRoot, id), create || workspace === undefined);
      if (projects.some((p) => within(canonical(p.workspace), ws) || within(ws, canonical(p.workspace)))) throw fail(409, 'Workspace already registered or nested');
      const project = { id, name, workspace: ws, createdAt: new Date().toISOString() };
      write(file, { v: 1, projects: [...projects, project] });
      return project;
    });
  }
  function renameProject(id, name) {
    return locked(() => {
      getProject(id); name = label(name, 120);
      const projects = listProjects().map((p) => p.id === id ? { ...p, name } : p);
      write(file, { v: 1, projects }); return projects.find((p) => p.id === id);
    });
  }
  function knownAttempts({ attemptLog, runId, attempts, outcome }) {
    if (attemptLog) return attemptLog;
    if (!runId) return [];
    // Older chat metadata only identifies the last attempt.
    return [{ runId, number: attempts, ...(outcome && { status: outcome.status, summary: String(outcome.summary ?? '').slice(0, 600) }) }];
  }
  function projectGoal(projectId) {
    getProject(projectId);
    const chats = listChats(projectId).filter(chat => chat.goal);
    const chat = chats.at(-1);
    if (!chat) return null;
    const { objective, attempts, runId, abandoned, outcome, tokenLimit = null, options = {}, expectedTests = [] } = chat.goal;
    const lease = readRunLease(chat.hiveDir);
    // A crash between the terminal event and the metadata write can leave just the journal.
    const run = outcome ?? (runId && !lease && listRuns(chat.hiveDir).find(row => row.runId === runId));
    let status = 'ready';
    if (abandoned) status = 'abandoned';
    else if (lease) status = runOwnerStatus(chat.hiveDir, lease) === 'alive' ? 'running' : 'owned';
    else if (runId) status = run?.status === 'success' ? 'complete' : 'paused';
    return { objective, attempts, runId, status, chatId: chat.id, projectId, tokenLimit, options, expectedTests, attemptLog: knownAttempts(chat.goal),
      summary: run?.summary ?? null, feedback: outcome?.feedback ?? null };
  }

  // Check and write the attempt identity under the same registry lock as run acquisition.
  function beginAttempt(chat, expected, runId, { tokenLimit, options } = {}) {
    if (!chat.goal || chat.goal.abandoned || chat.goal.runId !== expected)
      throw fail(409, 'Goal changed; inspect it with scranton goal status');
    // Record ownership before the first event. A killed process may leave no final result.
    const history = knownAttempts(chat.goal);
    history.push({ runId, number: chat.goal.attempts + 1, startedAt: new Date().toISOString() });
    chat.goal = { ...chat.goal, attempts: chat.goal.attempts + 1, runId, outcome: null,
      attemptLog: history,
      ...(tokenLimit !== undefined ? { tokenLimit } : {}), ...(options ? { options } : {}) };
  }
  function claimGoal(projectId, chatId, expected, runId, options) {
    return locked(() => {
      const chat = getChat(projectId, chatId);
      beginAttempt(chat, expected, runId, options);
      write(safePath(projectId, 'chats', chatId, 'chat.json'), chat);
    });
  }

  function finishGoalAttempt(projectId, chatId, result, feedback, stats) {
    locked(() => {
      const chat = getChat(projectId, chatId);
      if (chat.goal?.runId !== result.runId) throw fail(409, 'Goal attempt changed before finishing');
      const attempt = chat.goal.attemptLog?.at(-1);
      if (attempt?.runId === result.runId) Object.assign(attempt, stats, {
        endedAt: new Date().toISOString(), status: result.status, summary: String(result.summary ?? '').slice(0, 600)
      });
      chat.goal.outcome = { status: result.status, summary: result.summary, feedback: feedback ?? null };
      write(safePath(projectId, 'chats', chatId, 'chat.json'), chat);
    });
  }

  function abandonGoal(projectId, chatId) {
    return locked(() => {
      const current = projectGoal(projectId);
      if (!current || current.chatId !== chatId || !['ready', 'paused'].includes(current.status)) throw fail(409, 'Only the current ready or paused goal can be abandoned');
      const chat = getChat(projectId, current.chatId);
      chat.goal.abandoned = true;
      write(safePath(projectId, 'chats', chat.id, 'chat.json'), chat);
      return { ...current, status: 'abandoned' };
    });
  }

  function createChat(projectId, { title, hiveDir, engine, goalOptions } = {}, objective) {
    return locked(() => {
      const scope = getScope(projectId);
      if (scope.tasks) {
        engine ??= 'task';
        if (engine !== 'task') throw fail(400, 'Task chats always use the task engine');
        if (hiveDir !== undefined) throw fail(400, 'Task chats keep their own hive');
      } else if (engine === 'task') throw fail(400, 'The task engine is only for task chats');
      else if (engine !== undefined && engine !== 'pipeline') throw fail(400, 'Invalid chat engine');
      let goal, previous;
      if (objective !== undefined) {
        previous = projectGoal(projectId);
        if (previous && !['complete', 'abandoned'].includes(previous.status))
          throw fail(409, 'This project already has a goal; use scranton goal resume or scranton goal abandon');
        goal = { objective, attempts: 0, runId: null, ...goalOptions };
      }
      const id = randomUUID();
      const lastCreated = previous ? Date.parse(getChat(projectId, previous.chatId).createdAt) : 0;
      const now = new Date(Math.max(Date.now(), lastCreated + 1)).toISOString();
      const chat = { id, projectId, ...(goal ? { goal } : {}), ...(engine ? { engine } : {}), title: label(title, 120, 'New chat'), hiveDir: hiveDir ? path.resolve(hiveDir) : safePath(projectId, 'chats', id, 'hive'), createdAt: now, updatedAt: now };
      if (scope.tasks) fs.mkdirSync(taskWorkspace(id), { recursive: true });
      write(path.join(safePath(projectId, 'chats', id), 'chat.json'), chat); return chat;
    });
  }
  function saveChat(chat, changes) {
    const { projectId, id } = chat;
    if (changes.engine && changes.engine !== (chat.engine ?? 'team')) {
      if (projectId === TASKS || !['team', 'pipeline'].includes(changes.engine)) throw fail(400, 'Invalid project run engine');
      chat.mixed = true;
      if (changes.engine === 'team') delete chat.engine;
      else chat.engine = 'pipeline';
    }
    if (changes.title !== undefined) chat.title = label(changes.title, 120);
    else if (chat.title === 'New chat' && changes.request) chat.title = derivedChatTitle(changes.request);
    chat.updatedAt = new Date().toISOString();
    write(path.join(safePath(projectId, 'chats', id), 'chat.json'), chat); return chat;
  }
  function updateChat(projectId, id, changes) {
    return locked(() => saveChat(getChat(projectId, id), changes));
  }
  // Admission, reservation and the title/engine change share one lock.
  // Never wait on another writer while holding a lease before spawn.
  function claimTeamChat(projectId, id, info, guard, goal) {
    return locked(() => {
      const chat = getChat(projectId, id);
      guard(chat);
      if (goal) beginAttempt(chat, goal.runId, info.runId, goal);
      const lease = acquireRunLease(chat.hiveDir, info);
      try {
        saveChat(chat, { request: info.request, ...(projectId !== TASKS && { engine: 'team' }) });
        return lease;
      } catch (error) {
        releaseRunLease(chat.hiveDir, lease.token);
        throw error;
      }
    });
  }
  const recheckWorkspaces = nonBlocking ? work => commitRegistry(() => locked(() => {
    if (fs.realpathSync.native(data) !== realData) throw fail(409, 'Data location changed');
    work(workspacePaths(listProjects({ required: true })));
  })) : undefined;
  function removalTargets(chat, cleanupChat) {
    let targets;
    const location = within(chat.hiveDir, data) ? path.join(realData, path.relative(data, chat.hiveDir)) : chat.hiveDir;
    try { targets = isolationRemovalTargets(chat.hiveDir, location); }
    catch (err) { throw fail(409, `Cannot remove isolation storage: ${err.message}`); }
    return targets.concat(cleanupChat?.(chat) ?? []);
  }
  const pending = chat => chat.projectId !== TASKS && pipelinePending(data, chat);
  function removeChat(projectId, id, isRunning = pending, cleanupChat) {
    const plan = locked(() => {
      if (fs.realpathSync.native(data) !== realData) throw fail(409, 'Data location changed');
      const chat = getChat(projectId, id);
      const check = () => {
        if (readRunLease(chat.hiveDir) || isRunning(chat, realData)) throw fail(409, 'Chat is running or requires recovery');
      };
      check();
      const targets = removalTargets(chat, cleanupChat);
      const dir = path.join(realData, 'projects', projectId, 'chats', id);
      const metadata = path.join(dir, 'chat.json');
      if (projectId === TASKS) targets.push({ source: path.join(dir, 'work'), directory: true });
      return commitRemoval(realData, listProjects(), targets, () => {
        check();
        if (fs.realpathSync.native(metadata) !== metadata || fs.lstatSync(metadata).nlink !== 1)
          throw fail(409, 'Cannot verify chat metadata');
        fs.unlinkSync(metadata);
      }, () => !fs.lstatSync(metadata, { throwIfNoEntry: false }), recheckWorkspaces);
    });
    return finishRemoval(plan, nonBlocking);
  }
  function removeProject(id, { deleteHistory = false, isRunning = pending, cleanupChat, checkChats, snapshot } = {}) {
    const plan = locked(() => {
      if (fs.realpathSync.native(data) !== realData) throw fail(409, 'Data location changed');
      getProject(id);
      if (typeof deleteHistory !== 'boolean') throw fail(400, 'Invalid deleteHistory');
      return createDreamingStorage(realData, id).removing(() => {
        const chats = [...chatRows(id, true, snapshot)].filter(Boolean);
        checkChats?.(chats);
        const busy = () => fail(409, 'Project has running chats or requires recovery');
        if (chats.some(c => c.error)) throw busy();
        const projects = listProjects(), next = projects.filter(p => p.id !== id);
        const targets = deleteHistory ? chats.flatMap(chat => removalTargets(chat, cleanupChat)) : [];
        if (deleteHistory) targets.push({ source: path.join(realData, 'projects', id), directory: true, history: true });
        return commitRemoval(realData, projects, targets, () => {
          if (chats.some(c => isRunning(c, realData) || readRunLease(c.hiveDir))) throw busy();
          write(file, { v: 1, projects: next });
        }, () => {
          read(file);
          return !listProjects().some(p => p.id === id);
        }, recheckWorkspaces);
      });
    });
    return finishRemoval(plan, nonBlocking);
  }
  // Called only for desktop startup; existing history stays exactly where it is.
  function importLegacy(workspace) {
    if (fs.existsSync(file) || !fs.existsSync(path.join(data, 'hive'))) return;
    locked(() => {
      if (fs.existsSync(file)) return;
      const project = { id: 'scranton', name: 'Scranton', workspace: workspacePath(workspace, true), createdAt: new Date().toISOString() };
      const chat = { id: 'legacy', projectId: project.id, title: 'Previous runs', hiveDir: path.join(data, 'hive'), createdAt: project.createdAt, updatedAt: project.createdAt };
      write(path.join(safePath(project.id, 'chats', chat.id), 'chat.json'), chat);
      write(file, { v: 1, projects: [project] });
    });
  }
  function dreaming(projectId, options = {}) {
    const registered = getProject(projectId);
    const current = () => {
      const project = getProject(projectId);
      if (project.createdAt !== registered.createdAt || project.workspace !== registered.workspace) throw fail(409, 'Project changed');
    };
    const source = createDreamingSources({ dataDir: data, projectId });
    const reflection = createDreamingReflectionSources({ dataDir: data, projectId });
    return createDreaming({ dataDir: data, projectId, current, collect: source.collect, collectReflection: reflection.collectReflection,
      completeReflection: options.completeReflection ?? ((request) => completeDreaming({ ...request, dataDir: data })), isBusy: () => source.isBusy() || Boolean(options.isBusy?.()), ...(options.now ? { now: options.now } : {}) });
  }
  return { dreaming, projectGoal, claimGoal, finishGoalAttempt, abandonGoal, get projectsRoot() { return path.resolve(projectsRoot); }, dataDir: data, locked, listProjects, getProject, getScope, taskWorkspace, demoWorkspace, addProject, renameProject, removeProject, listScopes, walkScopes, checkCapacity, walkChats, listChats, getChat, createChat, updateChat, claimTeamChat, removeChat, importLegacy };
}
