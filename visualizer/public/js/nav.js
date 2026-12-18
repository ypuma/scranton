// Projects and chats sidebar (.enma/multiproject-contract.md): GET /api/projects every few seconds, status per chat,
// a badge on background chats that need a human, and the New project / rename / remove dialogs. Switching chats
// only changes what this page shows; nothing on the server is stopped.
import { layoutStore } from './layout-store.js';
import { createFormDialogStore } from './form-dialog-store.js';
import { request } from './request.js';
import { isAbsolutePath, clip } from './control.js';
import { postJson } from './control-panel.js';
import {
  PROJECTS_POLL_MS, parseProjects, sidebarModel, capacityText, findProject, findChat, scopedUrl,
  buildProject, buildRename, buildRemove, projectError, projectErrorField, titleFromGoal, CHAT_STATUS, TASKS_ID, TASKS_EMPTY, isTaskScope,
} from './scope.js';
import { createTopbarStore } from './topbar-store.js';

const $ = (id) => document.getElementById(id);
const NARROW = '(max-width: 899px)';
const OPEN_KEY = 'scranton.nav';
const COLLAPSED_KEY = 'scranton.navCollapsed';
const enc = encodeURIComponent;
// the longest folder path the New project form takes
const FOLDER_MAX = 1024;
const SINGLE_DREAMS = 'Dreams need the project registry; this server serves a single project.';
const FOLDER_HINT = 'Absolute path of the folder the agents work in.';
// root: the folder GET /api/projects names as projectsRoot; a server from before it sends none
export const folderHint = (root) => `${FOLDER_HINT} Leave it empty to create a new folder for the project ${root
  ? `in ${root}` : 'under Documents/Scranton/projects in your user folder'}.`;

// The desktop app's folder picker (Tauri dialog plugin). A browser never hands out an absolute path, so it has none.
function dialogInvoke() {
  const invoke = globalThis.__TAURI__?.core?.invoke;
  return typeof invoke === 'function' ? invoke : null;
}

// -> { status, doc } ; status 0 = no answer
async function getDoc(url, signal) {
  const r = await request(url, { signal });
  return { status: r.status, doc: r.ok ? r.data : null };
}

// The reserved scope of task chats as the dialogs below read a project: it has no name of its own and no folder.
const TASK_SCOPE = Object.freeze({ id: TASKS_ID, name: '', workspace: '' });

// getScope(): the scope on screen. navigate(scope, { replace }) shows another one. openRun(opts): the New run drawer.
// openDreams(projectId): the project's Dreams drawer; it leaves the chat on screen as it is. openSkills(projectId): its
// Pipeline skills drawer, offered only by a Registry server. topbar: the top bar
// (topbar-store.js), whose projects toggle this fills and answers. taskHost: the per-chat choice to run a task chat
// on this computer (task-host.js), kept for a chat whose first run started that way.
export function createNav({ getScope, navigate, openRun, onProjects, announce, openDreams = null, openSkills = null, openGit = null, openGoal = null, viewbar = null, topbar = createTopbarStore(), taskHost = null }) {
  const e = { scrim: $('nav-scrim'), main: $('main-col') };
  // The sidebar as the island draws it (visualizer/src/nav/sidebar.jsx): shown, the projects and chats of the model,
  // the "..." rows that are open, the status line, and focus requests ('current': the chat on screen, else the first
  // control of the list).
  const viewListeners = new Set();
  // tasks: the task chats ({ chats, empty }), null on a server without them (Single mode, or one from before them)
  let view = { shown: false, single: false, canCreate: false, capacity: '', status: { text: '', tone: '' }, projects: [], tasks: null, open: [], dreams: Boolean(openDreams), skills: Boolean(openSkills), focus: { to: null, seq: 0 } };
  const setView = (patch) => {
    const next = { ...view, ...patch };
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    for (const fn of viewListeners) fn();
  };
  const want = (to) => setView({ focus: { to, seq: view.focus.seq + 1 } });
  const media = matchMedia(NARROW);
  let doc = null;
  let model = null;
  let timer = 0;
  let inflight = null;
  let started = false;
  let wideOpen = layoutStore.get(OPEN_KEY) !== 'closed';
  let overlayOpen = false;
  let collapsed = new Set();
  try {
    collapsed = new Set(JSON.parse(layoutStore.get(COLLAPSED_KEY) ?? '[]').filter((x) => typeof x === 'string'));
  } catch { /* a broken setting starts with every project open */ }
  // which "..." rows are open: 'p:<project>' | 'c:<project>/<chat>'
  const openActions = new Set();
  let statuses = new Map();
  // dialog -> its submit action; one per dialog, so a close event that arrives late never clears a newer one
  // New project, Rename and Remove: one form at a time (form-dialog-store.js, drawn by the nav island); focus goes
  // back to what had it, unless that left the page or hid meanwhile
  let returnFocus = null;
  const dialog = createFormDialogStore({
    onClosed(target) {
      const to = target ?? returnFocus;
      returnFocus = null;
      if (to?.isConnected !== false && !to?.hidden && !to?.closest?.('[hidden], [inert]') && typeof to?.focus === 'function') to.focus();
      else if (visible()) want('current');
      else topbar.want('nav-toggle');
    },
  });

  // ------------------------------------------------------------ open / collapse
  function visible() {
    return media.matches ? overlayOpen : wideOpen;
  }

  function syncOpen() {
    const show = started && Boolean(doc);
    setView({ shown: show });
    document.body.dataset.nav = !show ? 'none' : media.matches ? (overlayOpen ? 'overlay' : 'closed') : wideOpen ? 'open' : 'closed';
    const overlay = show && media.matches && overlayOpen;
    e.scrim.hidden = !overlay;
    // the narrow overlay is modal: the page behind it takes no focus or clicks until it closes
    // the top bar is an island: found when it is needed, as it may draw after this
    for (const x of [$('topbar'), e.main]) if (x) x.inert = overlay;
    const n = model?.attention ?? 0;
    // the list shows its own badges; the toggle carries them while the list is out of sight
    topbar.set('nav', {
      shown: show, expanded: show && visible(), label: visible() ? 'Hide projects and chats' : 'Show projects and chats',
      alert: !show || visible() ? 0 : n,
      title: n && !visible() ? `${n} chat${n === 1 ? '' : 's'} in the background need${n === 1 ? 's' : ''} you` : '',
    });
  }

  function setOpen(next, { focus = true } = {}) {
    if (media.matches) overlayOpen = next;
    else {
      wideOpen = next;
      layoutStore.set(OPEN_KEY, next ? 'open' : 'closed');
    }
    syncOpen();
    if (!focus) return;
    if (next) want('current');
    else topbar.want('nav-toggle');
  }

  topbar.on('nav', () => setOpen(!visible()));
  e.scrim.addEventListener('click', () => setOpen(false));
  // Escape closes the overlay wherever focus is, unless a dialog above it takes the key for itself
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || !media.matches || !overlayOpen || ev.defaultPrevented || document.querySelector('dialog[open]')) return;
    ev.preventDefault();
    setOpen(false);
  });
  media.addEventListener('change', () => {
    overlayOpen = false;
    syncOpen();
  });

  // ------------------------------------------------------------ data
  function status(text, tone = '') {
    setView({ status: { text, tone } });
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(refresh, PROJECTS_POLL_MS);
  }

  // -> the parsed document, null (no projects API: an older server) or undefined (no answer)
  function refresh(fresh = false) {
    if (inflight && !fresh) return inflight.promise;
    clearTimeout(timer);
    // A list requested before a successful mutation cannot describe its
    // result. Older callers follow the replacement, even if abort is ignored.
    const previous = inflight;
    const read = { controller: new AbortController() };
    inflight = read;
    read.promise = getDoc('/api/projects', read.controller.signal).then(({ status: code, doc: answer }) => {
      if (read !== inflight) return read.replacement;
      inflight = null;
      const parsed = parseProjects(answer);
      if (started) schedule();
      if (!parsed) {
        if (started) status(code === 0 ? 'The server did not answer. Retrying...' : `The project list could not be loaded (HTTP ${code}).`, 'error');
        return code === 0 || code >= 500 ? undefined : null;
      }
      if (view.status.tone === 'error') status('');
      tellNews(parsed);
      doc = parsed;
      render();
      onProjects?.(doc);
      return doc;
    });
    if (previous) {
      previous.replacement = read.promise;
      previous.controller.abort();
    }
    return read.promise;
  }

  // A background chat that starts waiting for a human is announced once.
  function tellNews(next) {
    const now = new Map();
    const here = getScope();
    const task = { id: TASKS_ID, chats: next.tasks?.chats ?? [] };
    for (const p of [...next.projects, task]) {
      for (const c of p.chats) {
        const id = `${p.id}/${c.id}`;
        now.set(id, c.status);
        const was = statuses.get(id);
        if (doc && was !== undefined && was !== 'needs_human' && c.status === 'needs_human' && !(here?.project === p.id && here?.chat === c.id)) {
          announce?.(p === task ? `Task ${c.title} needs you` : `${c.title} in ${p.name} needs you`);
        }
      }
    }
    statuses = now;
  }

  // ------------------------------------------------------------ rendering
  const newest = (chats) => [...chats].sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));
  function render() {
    model = sidebarModel(doc, getScope(), { collapsed });
    syncOpen();
    if (!model) return;
    setView({
      single: model.single, git: Boolean(openGit && doc.git), canCreate: model.canCreate, capacity: capacityText(doc),
      // why Dreams cannot open here: said beside the action
      dreamsBlock: model.single ? SINGLE_DREAMS : '',
      // newest first within a project, as the list has always been read
      projects: model.projects.map((p) => ({ ...p, chats: newest(p.chats) })),
      tasks: model.tasks && { chats: newest(model.tasks), empty: TASKS_EMPTY },
      open: [...openActions],
    });
  }

  // the island's presses: a project folded or unfolded, a "..." row, + New chat, an action of a row, a chat chosen
  const act = {
    toggleProject(id) {
      if (collapsed.has(id)) collapsed.delete(id);
      else collapsed.add(id);
      layoutStore.set(COLLAPSED_KEY, JSON.stringify([...collapsed]));
      render();
    },
    toggleActions(id) {
      if (openActions.has(id)) openActions.delete(id);
      else openActions.add(id);
      render();
    },
    newChat: (projectId) => newChat(projectId),
    goal: openGoal,
    newProject: () => newProject(),
    newTask: () => newTask(),
    // name: 'rename' | 'remove' | 'dreams' | 'skills'; block: why it cannot be done, said in the status line instead
    row(name, kind, target, block = '') {
      if (block) return status(block, 'error');
      if (name === 'rename') return rename(kind, target);
      if (name === 'dreams') return openDreams?.(target.project);
      if (name === 'git') return openGit?.(target.project);
      if (name === 'skills') return openSkills?.(target.project);
      if (name === 'remove') return remove(kind, target);
    },
    // a chosen chat closes the overlay so the chat is visible
    chosen() {
      if (media.matches) setOpen(false, { focus: false });
    },
  };

  // ------------------------------------------------------------ dialogs
  function openDialog(view, action, focus) {
    returnFocus = document.activeElement;
    dialog.open(view, action, focus);
  }

  // the folder picker request still on its way; a closed or reopened dialog drops it, so its answer is ignored
  let picking = null;
  const pickNote = (text, tone = '') => dialog.patch({ note: { text, tone } });
  const browseState = () => {
    const can = Boolean(dialogInvoke());
    return { enabled: can && !picking, title: can ? 'Choose the project folder' : 'Choosing a folder needs the desktop app' };
  };
  dialog.subscribe(() => {
    if (!dialog.isOpen()) picking = null;
  });

  async function browse() {
    const invoke = dialogInvoke();
    const d = dialog.snapshot();
    // a submit on its way blocks Create project; the picker waits for its answer too
    if (!d.open || d.kind !== 'project' || picking || d.busy) return;
    if (!invoke) return pickNote('Choosing a folder needs the Scranton desktop app. Type the absolute path instead.');
    const ticket = {};
    picking = ticket;
    dialog.patch({ waiting: true, browse: browseState(), note: { text: 'Waiting for the folder picker...', tone: 'busy' } });
    const options = { directory: true, multiple: false, title: 'Choose project folder' };
    const current = d.fields.folder.trim();
    if (current.length <= FOLDER_MAX && isAbsolutePath(current)) options.defaultPath = current;
    let result;
    let failed = null;
    try {
      result = await invoke('plugin:dialog|open', { options });
    } catch (err) {
      failed = { why: clip(typeof err === 'string' ? err : err?.message, 160) };
    }
    if (picking !== ticket) return;
    picking = null;
    dialog.patch({ waiting: false, browse: browseState() });
    if (failed) {
      pickNote(`The folder picker did not open${failed.why ? ` (${failed.why})` : ''}. Type the absolute path instead.`, 'error');
      return dialog.focus('folder');
    }
    // cancelled: every field stays as it was
    if (result === null || result === undefined) {
      pickNote('');
      return dialog.focus('browse');
    }
    if (typeof result !== 'string' || !result.trim()) {
      pickNote('The folder picker returned no folder. Type the absolute path instead.', 'error');
      return dialog.focus('folder');
    }
    // cut to the field's limit it would name another folder
    if (result.length > FOLDER_MAX) {
      pickNote(`The path of that folder has ${result.length} characters; at most ${FOLDER_MAX} fit. Choose a folder with a shorter path.`, 'error');
      return dialog.focus('browse');
    }
    const clears = dialog.snapshot().invalid === 'folder';
    dialog.patch({ fields: { folder: result }, note: { text: '', tone: '' }, ...(clears && { invalid: null, error: '' }) });
    dialog.focus('folder');
  }

  function newProject() {
    if (!model?.canCreate) return;
    picking = null;
    openDialog({
      kind: 'project', title: 'New project', submitLabel: 'Create project',
      fields: { name: '', folder: '', create: true }, limits: { folder: FOLDER_MAX },
      hint: folderHint(doc?.projectsRoot), browse: browseState(),
      // a browser cannot open a folder picker: said in the dialog, not only in a tooltip
      note: { text: dialogInvoke() ? '' : 'Browse works in the Scranton desktop app. In a browser, type or paste the absolute path.', tone: '' },
    }, async (f) => {
      const built = buildProject({ name: f.name, workspace: f.folder, create: f.create });
      if (built.error) return { error: built.error, field: built.field === 'workspace' ? 'folder' : built.field };
      const r = await request('/api/projects', { body: built.body });
      if (r.ok) {
        const id = r.data?.project?.id;
        dialog.close();
        await refresh(true);
        if (typeof id === 'string' && findProject(doc, id)) {
          act.chosen();
          navigate({ project: id, chat: null });
          announce?.(`Project ${findProject(doc, id).name} created`);
        }
        return {};
      }
      const field = r.status === 400 || r.status === 409 ? projectErrorField(r.data?.error ?? '') : null;
      return { error: projectError(r.status, r.data), field: field === 'workspace' ? 'folder' : field };
    }, 'name');
  }

  // the project a chat belongs to as the dialogs read it; a task chat's scope has no name and no folder
  const scopeOf = (id) => (id === TASKS_ID && doc?.tasks ? TASK_SCOPE : findProject(doc, id));

  function rename(kind, target) {
    const p = kind === 'chat' ? scopeOf(target.project) : findProject(doc, target.project);
    const c = kind === 'chat' ? findChat(doc, target) : null;
    if (!p || (kind === 'chat' && !c) || doc.mode === 'single') return;
    openDialog({
      kind: 'rename', title: kind === 'project' ? 'Rename project' : p === TASK_SCOPE ? 'Rename task' : 'Rename chat', submitLabel: 'Rename',
      label: kind === 'project' ? 'Name' : 'Title', limits: { value: kind === 'project' ? 80 : 120 },
      fields: { value: kind === 'project' ? p.name : c.title },
    }, async (f) => {
      const built = buildRename(kind, { id: kind === 'project' ? p.id : c.id, value: f.value });
      if (built.error) return { error: built.error };
      const url = kind === 'project' ? '/api/projects/rename' : `/api/projects/${enc(p.id)}/chats/rename`;
      const r = await request(url, { body: built.body });
      if (!r.ok) return { error: projectError(r.status, r.data) };
      dialog.close();
      announce?.(`Renamed to ${f.value.trim()}`);
      await refresh(true);
      return {};
    }, 'value-select');
  }

  function remove(kind, target) {
    const p = kind === 'chat' ? scopeOf(target.project) : findProject(doc, target.project);
    const c = kind === 'chat' ? findChat(doc, target) : null;
    if (!p || (kind === 'chat' && !c) || model.single) return;
    const task = p === TASK_SCOPE;
    const block = kind === 'project' ? model.projects.find((x) => x.id === p.id)?.removeBlock
      : (task ? model.tasks : model.projects.find((x) => x.id === p.id)?.chats)?.find((x) => x.id === c.id)?.removeBlock;
    if (block) return status(block, 'error');
    openDialog({
      kind: 'remove', title: kind === 'project' ? `Remove project ${p.name}?` : task ? `Remove task ${c.title}?` : `Remove chat ${c.title}?`,
      detail: kind === 'project'
        ? `${p.name} leaves the project list. Its folder${p.workspace ? ` ${p.workspace}` : ''} and every file in it stay exactly as they are.`
        : task ? 'The task leaves the list with its private folder. What the Assistant changed on this computer stays as it is.'
          : 'The chat and its run history leave this project. Files the agents wrote into the project folder stay as they are.',
      submitLabel: kind === 'project' ? 'Remove project' : task ? 'Remove task' : 'Remove chat',
      fields: kind === 'project' ? { history: false } : {},
    }, async (f) => {
      const built = buildRemove(kind, { id: kind === 'project' ? p.id : c.id, deleteHistory: Boolean(f.history) });
      const url = kind === 'project' ? '/api/projects/remove' : `/api/projects/${enc(p.id)}/chats/remove`;
      const r = await request(url, { body: built.body, timeoutMs: 180000 });
      if (!r.ok) {
        refresh(true);
        return { error: projectError(r.status, r.data) };
      }
      dialog.close(model?.canCreate ? { hidden: false, focus: () => want(task ? 'task-new' : 'project-new') } : topbar.target('nav'));
      openActions.clear();
      announce?.(kind === 'project' ? `Project ${p.name} removed` : task ? `Task ${c.title} removed` : `Chat ${c.title} removed`);
      await refresh(true);
      if (r.data?.cleanupWarning) {
        status(r.data.cleanupWarning, 'warning');
        announce?.(r.data.cleanupWarning);
      }
      return {};
    }, 'cancel');
  }

  // + New chat: the New run drawer, and the run starts in a chat made for it. The chat is created on the first
  // submit and reused if that run is refused (429), and removed again when the drawer closes after a refusal.
  function newChat(projectId, request = '') {
    const p = findProject(doc, projectId);
    if (!p || !model?.canCreate) return;
    let chatId = null;
    let ran = false;
    // the answer to the last run POST, and the submit still on its way
    let last = null;
    let pending = null;
    const attempt = (engine, body) => {
      const a = startIn(engine, body);
      pending = a;
      return a.finally(() => { if (pending === a) pending = null; });
    };
    // Removes the chat only when the server certainly refused its run and it still has no history: a POST
    // without an answer (status 0) may have started the run anyway.
    async function dropRefused() {
      if (!chatId || ran || !last || last.ok || last.status < 400 || last.status >= 500) return;
      const fresh = await getDoc('/api/projects');
      const c = findChat(parseProjects(fresh.doc), { project: p.id, chat: chatId });
      if (c && c.runs === 0 && c.status === 'idle') await postJson(`/api/projects/${enc(p.id)}/chats/remove`, { id: chatId });
    }
    openRun({
      ...(request ? { request } : {}),
      target: {
        title: `New chat in ${p.name}`,
        workspace: p.workspace || null,
        project: p.id,
        start: (body) => attempt('team', body),
        startPipeline: (body) => attempt('pipeline', body),
        async cancel() {
          await pending;
          await dropRefused();
          refresh(true);
        },
      },
    });

    async function startIn(engine, body) {
      if (!chatId) {
        const title = engine === 'pipeline'
          ? titleFromGoal(body.task ?? '') || 'Pipeline run'
          : titleFromGoal(body.request ?? '') || `Demo: ${body.demo?.scenario ?? 'run'}`;
        const c = await postJson(`/api/projects/${enc(p.id)}/chats`, engine === 'pipeline' ? { title, engine } : { title });
        if (!c.ok) return { ...c, error: projectError(c.status, c.data) };
        chatId = typeof c.data?.chat?.id === 'string' ? c.data.chat.id : null;
        if (!chatId) return { ok: false, status: 0, error: 'The server did not return the new chat.' };
      }
      const r = await postJson(scopedUrl({ project: p.id, chat: chatId }, engine === 'pipeline' ? 'pipeline/runs' : 'runs'), body);
      last = r;
      if (r.ok) {
        ran = true;
        await refresh(true);
        act.chosen();
        navigate({ project: p.id, chat: chatId });
        // the chat the run started in: the drawer keeps the no-sandbox acknowledgement for it
        return { ...r, chat: { project: p.id, chat: chatId } };
      }
      return r;
    }
  }

  // + New task: the run drawer in its task form; the task chat is made on the first submit, then its run starts and
  // the chat is shown, as + New chat does it. A chat whose run the server refused is removed again when the drawer
  // closes.
  function newTask(request = '') {
    if (!doc?.tasks || !model?.canCreate) return;
    let chatId = null;
    let ran = false;
    let last = null;
    let pending = null;
    async function dropRefused() {
      if (!chatId || ran || !last || last.ok || last.status < 400 || last.status >= 500) return;
      const fresh = await getDoc('/api/projects');
      const c = findChat(parseProjects(fresh.doc), { project: TASKS_ID, chat: chatId });
      if (c && c.runs === 0 && c.status === 'idle') await postJson(`/api/projects/${TASKS_ID}/chats/remove`, { id: chatId });
    }
    async function start(body) {
      if (!chatId) {
        const c = await postJson(`/api/projects/${TASKS_ID}/chats`, { title: titleFromGoal(body.request ?? '') || 'New task' });
        if (!c.ok) return { ...c, error: projectError(c.status, c.data) };
        chatId = typeof c.data?.chat?.id === 'string' ? c.data.chat.id : null;
        if (!chatId) return { ok: false, status: 0, error: 'The server did not return the new task.' };
      }
      const scope = { project: TASKS_ID, chat: chatId };
      const r = await postJson(scopedUrl(scope, 'runs'), body);
      last = r;
      if (!r.ok) return r;
      ran = true;
      // the chat keeps running on this computer while its first run did
      if (body.sandbox === 'host') taskHost?.set(`${TASKS_ID}/${chatId}`, true);
      await refresh(true);
      act.chosen();
      navigate(scope);
      return { ...r, chat: scope };
    }
    openRun({
      ...(request ? { request } : {}),
      taskRun: { host: false },
      target: {
        title: 'New task',
        workspace: null,
        start(body) {
          const a = start(body);
          pending = a;
          return a.finally(() => { if (pending === a) pending = null; });
        },
        async cancel() {
          await pending;
          await dropRefused();
          refresh(true);
        },
      },
    });
  }

  // The task form for the task chat on screen (New run, or the composer's Options): its run starts in that chat.
  // request: the composer's text; onStarted: what the composer does once it started.
  function openTask(scope, { request = '', onStarted = null } = {}) {
    if (!isTaskScope(scope) || !findChat(doc, scope)) return;
    const key = `${TASKS_ID}/${scope.chat}`;
    const hostEnabled = () => Boolean(taskHost?.get(key));
    openRun({
      request, onStarted,
      taskRun: { host: hostEnabled(), hostEnabled, submitLabel: 'Start' },
      target: {
        title: `Task: ${findChat(doc, scope).title}`,
        workspace: null,
        async start(body) {
          const host = body.sandbox === 'host';
          const changed = host !== hostEnabled();
          const r = await postJson(scopedUrl(scope, 'runs'), body);
          if (r.ok) {
            if (changed) taskHost?.set(key, host);
            refresh(true);
          }
          return r;
        },
      },
    });
  }

  // ------------------------------------------------------------ api
  return {
    topbar, viewbar,
    // the sidebar for its island: snapshot + subscribe, and the presses it hands back
    view: {
      snapshot: () => view,
      subscribe(fn) {
        viewListeners.add(fn);
        return () => viewListeners.delete(fn);
      },
      act,
    },
    // first load: null = no projects API (an older server or no control), so the page stays single-hive
    async start() {
      const first = await refresh();
      if (first === null || first === undefined) return null;
      started = true;
      syncOpen();
      schedule();
      return first;
    },
    refresh,
    render,
    doc: () => doc,
    newProject,
    newChat,
    newTask,
    openTask,
    // task chats are offered: a Registry server that lists them
    hasTasks: () => Boolean(doc?.tasks) && Boolean(model?.canCreate),
    rename,
    // the form dialogs, for the island that draws them; browse() is its Browse button
    dialog,
    browse,
    statusLabel: (s) => CHAT_STATUS[s]?.label ?? s,
  };
}
