// The projects and chats sidebar: the task chats above (a Registry server's chats that belong to no project, with
// + New task), a collapsible row per project with its chats, the count of chats that need you, + New chat, the
// "..." rows (Rename, Remove, Dreams) and the foot line. Rendered from nav.js's view
// (.enma/multiproject-contract.md); nav.js polls, keeps the open state and answers each press. The <nav> keeps the
// older page's .sidebar class for its place in the shell (a column, an overlay when narrow).
import { dialogTrigger } from '../shared/focus.js';
import { PanelDivider } from '../shared/panel-divider.jsx';
import { useEffect, useRef, useState } from 'react';
import { QuickOpen, SearchButton } from './quick-open.jsx';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SideNav, SideNavItem } from '@astryxdesign/core/SideNav';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { hashFor } from '/js/scope.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const Plus = () => <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>;
const More = () => <span aria-hidden="true">⋯</span>;
const actionsId = (kind, p, c) => (kind === 'project' ? `nav-act-p-${p.id}` : kind === 'task' ? `nav-act-t-${c.id}`.replace(/[^A-Za-z0-9_-]/g, '_')
  : `nav-act-c-${p.id}-${c.id}`.replace(/[^A-Za-z0-9_-]/g, '_'));

// the "..." row of a project or chat: Rename and Remove where the server can, Dreams for a project, and its Pipeline
// Skills on a Registry server
function ActionsRow({ id, kind, item, project, s, act }) {
  const target = { project: project.id, chat: kind === 'chat' ? item.id : null };
  return (
    <HStack gap={2} wrap="wrap" id={id} role="group" aria-label={`Actions for ${kind} ${kind === 'chat' ? item.title : item.name}`}
      data-kind={kind} data-project={project.id} data-chat={kind === 'chat' ? item.id : undefined} className="nav-actions">
      {kind === 'project' && s.git && (
        <Button size="sm" label="Git" aria-label={`Git repository of ${project.name}`} data-act="git" aria-haspopup="dialog" onClick={dialogTrigger(() => act.row('git', kind, target))} />
      )}
      {kind === 'project' && s.skills && !s.single && (
        <Button size="sm" label="Skills" aria-label={`Pipeline skills of ${project.name}`} data-act="skills" aria-haspopup="dialog" onClick={dialogTrigger(() => act.row('skills', kind, target))} />
      )}
      {kind === 'project' && s.dreams && (
        <>
          <Button size="sm" label="Dreams" aria-label={`Dreams of ${project.name}`} data-act="dreams" aria-haspopup="dialog" tooltip={s.dreamsBlock || undefined}
            aria-disabled={s.dreamsBlock ? true : undefined} onClick={dialogTrigger(() => act.row('dreams', kind, target, s.dreamsBlock))} />
          {s.dreamsBlock && <Text type="supporting">{s.dreamsBlock}</Text>}
        </>
      )}
      {!s.single && (
        <>
          <Button size="sm" label="Rename" data-act="rename" onClick={dialogTrigger(() => act.row('rename', kind, target))} />
          <Button size="sm" label="Remove" data-act="remove" tooltip={item.removeBlock || undefined} aria-disabled={item.removeBlock ? true : undefined}
            onClick={dialogTrigger(() => act.row('remove', kind, target, item.removeBlock))} />
          {item.removeBlock && <Text type="supporting">{item.removeBlock}</Text>}
        </>
      )}
    </HStack>
  );
}

function MoreButton({ id, label, s, act }) {
  return <IconButton icon={<More />} label={label} variant="ghost" size="sm" data-more={id} aria-controls={s.open.includes(id) ? id : undefined} aria-expanded={s.open.includes(id)}
    onClick={dialogTrigger(() => act.toggleActions(id))} />;
}

function ChatGlyph({ chat }) {
  const attention = chat.status === 'needs_human';
  return (
    <Text aria-hidden="true" className={attention ? 'chat-glyph chat-attention' : 'chat-glyph'} data-status={chat.status} title={chat.label}>
      {attention ? '!' : chat.glyph}
    </Text>
  );
}

function Chat({ p, c, s, act }) {
  const id = actionsId('chat', p, c);
  const open = !s.single && s.open.includes(id);
  return (
    <>
      <SideNavItem label={c.title} href={hashFor({ project: p.id, chat: c.id })} isSelected={c.current} data-key={`c:${p.id}/${c.id}`} data-status={c.status}
        title={`${c.title} · ${c.label}${c.runs ? ` · ${c.runs} run${c.runs === 1 ? '' : 's'}` : ''}`}
        icon={<ChatGlyph chat={c} />}
        endContent={<Text className="sr-only">, {c.label}</Text>}
        actions={!s.single && <MoreButton id={id} label={`Actions for chat ${c.title}`} s={s} act={act} />}
        onClick={() => act.chosen()} />
      {open && <ActionsRow id={id} kind="chat" item={c} project={p} s={s} act={act} />}
    </>
  );
}

// A task chat: Rename and Remove only; it has no project, so no Dreams, Skills or project actions.
function TaskChat({ c, s, act }) {
  const id = actionsId('task', null, c);
  const target = { project: 'tasks', chat: c.id };
  return (
    <>
      <SideNavItem label={c.title} href={hashFor(target)} isSelected={c.current} data-key={`t:${c.id}`} data-status={c.status}
        title={`${c.title} · ${c.label}${c.runs ? ` · ${c.runs} run${c.runs === 1 ? '' : 's'}` : ''}`}
        icon={<ChatGlyph chat={c} />}
        endContent={<Text className="sr-only">, {c.label}</Text>}
        actions={<MoreButton id={id} label={`Actions for task ${c.title}`} s={s} act={act} />}
        onClick={() => act.chosen()} />
      {s.open.includes(id) && (
        <HStack gap={2} wrap="wrap" id={id} role="group" aria-label={`Actions for task ${c.title}`} data-kind="task" data-chat={c.id}
          className="nav-actions">
          <Button size="sm" label="Rename" data-act="rename" onClick={dialogTrigger(() => act.row('rename', 'chat', target))} />
          <Button size="sm" label="Remove" data-act="remove" tooltip={c.removeBlock || undefined} aria-disabled={c.removeBlock ? true : undefined}
            onClick={dialogTrigger(() => act.row('remove', 'chat', target, c.removeBlock))} />
          {c.removeBlock && <Text type="supporting">{c.removeBlock}</Text>}
        </HStack>
      )}
    </>
  );
}

function Tasks({ t, s, act }) {
  return (
    <VStack gap={1} as="section" id="tasks" aria-labelledby="nav-tasks-title">
      <Text as="h2" type="supporting" weight="semibold" id="nav-tasks-title" className={t.chats.length ? undefined : 'sr-only'}>Tasks</Text>
      {t.chats.map((c) => <TaskChat key={c.id} c={c} s={s} act={act} />)}
    </VStack>
  );
}

function ProjectsTitle({ s, view }) {
  return (
    <HStack gap={2} vAlign="center">
      <Text as="h2" type="supporting" weight="semibold" id="nav-title">Projects</Text>
      {s.single && <Token id="nav-mode" label="One project" title="This server shows one project folder. Start it with --data to keep several." />}
      {s.canCreate && (
        <IconButton id="project-new" icon={<Plus />} label="New project" variant="ghost" size="sm" aria-haspopup="dialog" onClick={dialogTrigger(view.act.newProject)} />
      )}
    </HStack>
  );
}

const Folder = () => (
  <svg aria-hidden="true" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5">
    <path d="M2.5 6a1.5 1.5 0 0 1 1.5-1.5h4l2 2h6a1.5 1.5 0 0 1 1.5 1.5v6.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5Z" />
  </svg>
);

function Project({ p, s, act }) {
  const id = actionsId('project', p);
  const hasActions = !s.single || s.dreams || s.git;
  const actions = hasActions && s.open.includes(id) && <ActionsRow id={id} kind="project" item={p} project={p} s={s} act={act} />;
  return (
    <>
      <SideNavItem label={p.name} title={p.workspace ? `${p.name}\n${p.workspace}` : p.name} icon={<Folder />} data-key={`p:${p.id}`} data-toggle={p.id}
        collapsible={{ isCollapsed: !p.expanded, onCollapsedChange: () => act.toggleProject(p.id) }}
        endContent={p.waiting || p.running ? <small className="nav-project-count" data-waiting={p.waiting ? 'true' : undefined}
          title={p.waiting ? `${p.waiting} need${p.waiting === 1 ? 's' : ''} you` : `${p.running} running`}>
          {p.waiting || p.running}<Text className="sr-only">{p.waiting ? p.waiting === 1 ? ' needs you' : ' need you' : ' running'}</Text>
        </small> : null}
        actions={(
          <>
            {s.canCreate && <IconButton icon={<Plus />} label={`New chat in ${p.name}`} variant="ghost" size="sm" data-new-chat={p.id} onClick={dialogTrigger(() => act.newChat(p.id))} />}
            {hasActions && <MoreButton id={id} label={`Actions for project ${p.name}`} s={s} act={act} />}
          </>
        )}>
        {p.expanded && actions}
        {p.goalChatId && act.goal && <Button size="sm" label="View goal" aria-label={`View goal for ${p.name}`} aria-haspopup="dialog" data-goal={p.id} onClick={dialogTrigger(() => act.goal(p))} />}
        {p.chats.length ? p.chats.map((c) => <Chat key={c.id} p={p} c={c} s={s} act={act} />) : <Text type="supporting" className="nav-first-chat">No chats yet</Text>}
      </SideNavItem>
      {!p.expanded && actions}
    </>
  );
}

export function Sidebar({ view, viewbar }) {
  const s = useStore(view);
  const list = useRef(null);
  const [search, setSearch] = useState(false);
  useEffect(() => {
    if (!s.focus.to) return;
    const frame = requestAnimationFrame(() => {
      if (s.focus.to === 'current') {
        const root = document.getElementById('sidebar');
        (root?.querySelector('[aria-current="page"]') ?? root?.querySelector('a, button:not([disabled])'))?.focus();
      } else document.getElementById(s.focus.to)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [s.focus.seq]);
  // Keep the native links and buttons. A collapsed group's children may
  // still be mounted during its closing animation, so consult the model.
  const keys = (ev) => {
    const current = ev.target;
    if (ev.key === 'Escape') {
      const row = current.closest?.('.nav-actions')?.id ?? current.dataset?.more;
      if (!row || !s.open.includes(row)) return;
      ev.preventDefault();
      ev.stopPropagation();
      const trigger = [...list.current.querySelectorAll('[data-more]')].find(x => x.dataset.more === row);
      view.act.toggleActions(row);
      trigger?.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key) ||
      !current.dataset?.key || ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
    const folded = new Set(s.projects.filter(p => !p.expanded).map(p => p.id));
    const parent = item => item.dataset.key.match(/^c:([^/]+)\//)?.[1];
    const items = [...list.current.querySelectorAll('[data-key]')].filter(item => !folded.has(parent(item)));
    const i = items.indexOf(current);
    if (i < 0) return;
    const project = current.dataset.toggle;
    const next = items[i + 1];
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      const right = ev.key === 'ArrowRight';
      if (project && right === folded.has(project)) view.act.toggleProject(project);
      else if (project && right && next && parent(next) === project) next.focus();
      else if (!right && parent(current)) items.find(item => item.dataset.toggle === parent(current))?.focus();
      else return;
    } else {
      const move = ev.key === 'Home' ? 0 : ev.key === 'End' ? items.length - 1 : i + (ev.key === 'ArrowDown' ? 1 : -1);
      items[Math.max(0, Math.min(items.length - 1, move))].focus();
    }
    ev.preventDefault();
  };
  return (
    <>
      <SideNav id="sidebar" className="sidebar" hidden={!s.shown} aria-label={undefined} aria-labelledby={s.tasks ? 'nav-tasks-title nav-title' : 'nav-title'} onKeyDown={keys}
        header={(
          <VStack gap={1}>
            {s.canCreate && s.tasks && <Button id="task-new" icon={<Plus />} label="New task" variant="ghost" aria-haspopup="dialog"
              tooltip={s.tasks.empty || 'Start a task outside a project'} onClick={dialogTrigger(view.act.newTask)} />}
            <SearchButton onClick={() => setSearch(true)} />
            {/* with task chats the Tasks section comes first, and the Projects title moves down to its list */}
            {!s.tasks && <ProjectsTitle s={s} view={view} />}
            <StatusLine id="nav-status" text={s.status.text} tone={s.status.tone} />
          </VStack>
        )}
        footer={<Text type="supporting" id="nav-capacity">{s.capacity}</Text>}>
        <VStack gap={0} ref={list}>
          {s.tasks && <Tasks t={s.tasks} s={s} act={view.act} />}
          {s.tasks && <VStack className={s.tasks.chats.length ? 'nav-after-tasks' : undefined}><ProjectsTitle s={s} view={view} /></VStack>}
          <VStack id="projects" gap={0}>
            {s.projects.map((p) => <Project key={p.id} p={p} s={s} act={view.act} />)}
            {!s.projects.length && <Text type="supporting" display="block" id="nav-empty">Use + to add a project folder.</Text>}
          </VStack>
        </VStack>
      </SideNav>
      {s.shown && <PanelDivider panel="projects" />}
      <QuickOpen viewbar={viewbar} s={s} act={view.act} open={search} setOpen={setSearch} />
    </>
  );
}

