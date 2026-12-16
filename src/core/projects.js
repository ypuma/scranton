import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { sleepSync, writeFileAtomicSync } from './util.js';
import { listRuns } from './thread.js';
import { readRunLease, runOwnerStatus } from './run-lease.js';
import { cleanupIsolationStorage } from './worktree.js';
import { createDreaming } from './dreaming/index.js';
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

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
// Task chats live in this reserved scope: no project, no workspace, never listed among projects.
export const TASKS = 'tasks';
export const NOT_A_PROJECT = 'Task chats belong to no project; this is only available for projects';
export function validateId(id) {
  if (typeof id !== 'string' || !ID.test(id) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)) throw fail(400, 'Invalid ID');
  return id;
}
function label(value, max, fallback) {
  value ??= fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw fail(400, 'Invalid name or title');
  return value.trim();
}
export const derivedChatTitle = (request) => request.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 60).toWellFormed() || 'New chat';
const key = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
const within = (p, root) => key(p) === key(root) || key(p).startsWith(key(root) + path.sep);
function canonical(p) {
  if (fs.existsSync(p)) return fs.realpathSync.native(p);
  return path.join(canonical(path.dirname(p)), path.basename(p));
}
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

export function createProjectRegistry({ dataDir, projectsRoot = path.join(os.homedir(), 'Documents', 'Scranton', 'projects') } = {}) {
  if (!dataDir) throw fail(400, 'Data directory required');
  const data = path.resolve(dataDir);
  fs.mkdirSync(data, { recursive: true });
  const realData = fs.realpathSync.native(data);
  const file = path.join(data, 'projects.json');
  const lock = path.join(data, '.registry-lock');
  function locked(fn) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const fd = fs.openSync(lock, 'wx');
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          const stat = fs.statSync(lock);
          const raw = fs.readFileSync(lock, 'utf8');
          let owner;
          try { owner = JSON.parse(raw); } catch { if (raw.trim()) throw fail(409, 'Corrupt registry lock'); }
          let stale = !raw.trim() && Date.now() - stat.mtimeMs > 30000;
          if (Number.isInteger(owner?.pid) && owner.pid > 0) {
            try { process.kill(owner.pid, 0); } catch (e) { stale = e.code === 'ESRCH'; }
          }
          if (stale) {
            const current = fs.statSync(lock);
            if (current.ino === stat.ino && current.mtimeMs === stat.mtimeMs && fs.readFileSync(lock, 'utf8') === raw) fs.rmSync(lock, { force: true });
            continue;
          }
        } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (Date.now() >= deadline) throw fail(409, 'Registry is busy');
        sleepSync(20);
      }
    }
    try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
  }
  function safePath(...parts) {
    const target = path.join(data, 'projects', ...parts);
    if (!within(canonical(target), realData)) throw fail(409, 'Registry path escapes data directory');
    return target;
  }
  function listProjects() {
    const record = read(file, true);
    if (!record) return [];
    if (record.v !== 1 || !Array.isArray(record.projects)) throw fail(409, 'Corrupt projects.json');
    const ids = new Set(), workspaces = new Set();
    for (const p of record.projects) {
      if (!p || !ID.test(p.id) || typeof p.name !== 'string' || !p.name.trim() || typeof p.workspace !== 'string' || !path.isAbsolute(p.workspace) || typeof p.createdAt !== 'string' || ids.has(p.id) || workspaces.has(key(p.workspace))) throw fail(409, 'Corrupt projects.json');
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
  const taskWorkspace = (chatId) => safePath(TASKS, 'chats', validateId(chatId), 'work');
  function listChats(projectId) {
    getScope(projectId);
    const dir = safePath(projectId, 'chats');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((id) => ID.test(id)).flatMap((id) => {
      try {
        const chat = read(path.join(safePath(projectId, 'chats', id), 'chat.json'), true);
        if (!chat) return [];
        if (chat.id !== id || chat.projectId !== projectId || typeof chat.title !== 'string' || typeof chat.hiveDir !== 'string' || !path.isAbsolute(chat.hiveDir) || typeof chat.createdAt !== 'string' || typeof chat.updatedAt !== 'string') throw fail(409, 'Corrupt chat metadata');
        return [chat];
      } catch { return [{ id, projectId, title: 'Unreadable chat', error: 'Corrupt chat metadata', hiveDir: safePath(projectId, 'chats', id, 'hive'), createdAt: '', updatedAt: null }]; }
    }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  function getChat(projectId, id) {
    validateId(id);
    const chat = listChats(projectId).find((c) => c.id === id);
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
      const id = `${slug}-${randomUUID().slice(0, 8)}`;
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
  function claimGoal(projectId, chatId, expected, runId, { tokenLimit, options } = {}) {
    const chat = getChat(projectId, chatId);
    if (!chat.goal || chat.goal.abandoned || chat.goal.runId !== expected)
      throw fail(409, 'Goal changed; inspect it with scranton goal status');
    // Record ownership before the first event. A killed process may leave no final result.
    const history = knownAttempts(chat.goal);
    history.push({ runId, number: chat.goal.attempts + 1, startedAt: new Date().toISOString() });
    chat.goal = { ...chat.goal, attempts: chat.goal.attempts + 1, runId, outcome: null,
      attemptLog: history,
      ...(tokenLimit !== undefined ? { tokenLimit } : {}), ...(options ? { options } : {}) };
    write(safePath(projectId, 'chats', chatId, 'chat.json'), chat);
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
  function updateChat(projectId, id, changes) {
    return locked(() => {
      const chat = getChat(projectId, id);
      if (changes.engine && changes.engine !== (chat.engine ?? 'team')) {
        if (projectId === TASKS || !['team', 'pipeline'].includes(changes.engine)) throw fail(400, 'Invalid project run engine');
        chat.mixed = true;
        if (changes.engine === 'team') delete chat.engine;
        else chat.engine = 'pipeline';
      }
      if (changes.title !== undefined) chat.title = label(changes.title, 120);
      chat.updatedAt = new Date().toISOString();
      write(path.join(safePath(projectId, 'chats', id), 'chat.json'), chat); return chat;
    });
  }
  function removeChat(projectId, id, isRunning = () => false, cleanupChat = () => {}) {
    return locked(() => {
      const chat = getChat(projectId, id);
      if (readRunLease(chat.hiveDir) || isRunning(chat)) throw fail(409, 'Chat is running or requires recovery');
      try { cleanupIsolationStorage(chat.hiveDir); }
      catch (err) { throw fail(409, `Cannot remove chat isolation storage: ${err.message}`); }
      cleanupChat(chat);
      fs.rmSync(path.join(safePath(projectId, 'chats', id), 'chat.json'));
      if (projectId === TASKS) fs.rmSync(taskWorkspace(id), { recursive: true, force: true });
    });
  }
  function removeProject(id, { deleteHistory = false, isRunning = () => false, cleanupChat = () => {} } = {}) {
    return locked(() => {
      getProject(id);
      if (typeof deleteHistory !== 'boolean') throw fail(400, 'Invalid deleteHistory');
      const chats = listChats(id);
      if (chats.some((c) => c.error || readRunLease(c.hiveDir) || isRunning(c))) throw fail(409, 'Project has running chats or requires recovery');
      if (deleteHistory) {
        for (const chat of chats) {
          try { cleanupIsolationStorage(chat.hiveDir); }
          catch (err) { throw fail(409, `Cannot remove project isolation storage: ${err.message}`); }
        }
        for (const chat of chats) cleanupChat(chat);
      }
      write(file, { v: 1, projects: listProjects().filter((p) => p.id !== id) });
      if (deleteHistory) fs.rmSync(safePath(id), { recursive: true, force: true });
    });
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
    getProject(projectId);
    const source = createDreamingSources({ dataDir: data, projectId });
    const reflection = createDreamingReflectionSources({ dataDir: data, projectId });
    return createDreaming({ dataDir: data, projectId, collect: source.collect, collectReflection: reflection.collectReflection,
      completeReflection: options.completeReflection ?? ((request) => completeDreaming({ ...request, dataDir: data })), isBusy: () => source.isBusy() || Boolean(options.isBusy?.()), ...(options.now ? { now: options.now } : {}) });
  }
  return { dreaming, projectGoal, claimGoal, finishGoalAttempt, abandonGoal, get projectsRoot() { return path.resolve(projectsRoot); }, dataDir: data, locked, listProjects, getProject, getScope, taskWorkspace, addProject, renameProject, removeProject, listChats, getChat, createChat, updateChat, removeChat, importLegacy };
}
