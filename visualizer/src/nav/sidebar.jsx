// The projects and chats sidebar: a collapsible row per project with its chats, the count of chats that need you,
// + New chat, the "..." rows (Rename, Remove, Dreams) and the foot line. Rendered from nav.js's view
// (.enma/multiproject-contract.md); nav.js polls, keeps the open state and answers each press. The <nav> keeps the
// older page's .sidebar class for its place in the shell (a column, an overlay when narrow).
import { useEffect, useRef } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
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
// the glyph of a chat's state, in the theme's status tones (grayscale while Status colors is off)
const TONE = { running: 'var(--color-text-info)', needs_human: 'var(--color-text-warning)', failed: 'var(--color-text-error)', done: 'var(--color-text-success)' };
const actionsId = (kind, p, c) => (kind === 'project' ? `nav-act-p-${p.id}` : `nav-act-c-${p.id}-${c.id}`.replace(/[^A-Za-z0-9_-]/g, '_'));

// the "..." row of a project or chat: Rename and Remove where the server can, Dreams for a project, and its Pipeline
// Skills on a Registry server
function ActionsRow({ id, kind, item, project, s, act }) {
  const target = { project: project.id, chat: kind === 'chat' ? item.id : null };
  return (
    <HStack gap={2} wrap="wrap" id={id} role="group" aria-label={`Actions for ${kind} ${kind === 'chat' ? item.title : item.name}`}
      data-kind={kind} data-project={project.id} data-chat={kind === 'chat' ? item.id : undefined} style={{ padding: 'var(--spacing-1) var(--spacing-2)' }}>
      {!s.single && (
        <>
          <Button size="sm" label="Rename" data-act="rename" onClick={() => act.row('rename', kind, target)} />
          <Button size="sm" label="Remove" data-act="remove" tooltip={item.removeBlock || undefined} aria-disabled={item.removeBlock ? true : undefined}
            onClick={() => act.row('remove', kind, target, item.removeBlock)} />
          {item.removeBlock && <Text type="supporting">{item.removeBlock}</Text>}
        </>
      )}
      {kind === 'project' && s.dreams && (
        <>
          <Button size="sm" label="Dreams" aria-label={`Dreams of ${project.name}`} data-act="dreams" aria-haspopup="dialog" tooltip={s.dreamsBlock || undefined}
            aria-disabled={s.dreamsBlock ? true : undefined} onClick={() => act.row('dreams', kind, target, s.dreamsBlock)} />
          {s.dreamsBlock && <Text type="supporting">{s.dreamsBlock}</Text>}
        </>
      )}
      {kind === 'project' && s.skills && !s.single && (
        <Button size="sm" label="Skills" aria-label={`Pipeline skills of ${project.name}`} data-act="skills" aria-haspopup="dialog" onClick={() => act.row('skills', kind, target)} />
      )}
    </HStack>
  );
}

function MoreButton({ id, label, s, act }) {
  return <IconButton icon={<More />} label={label} variant="ghost" size="sm" data-more={id} aria-controls={id} aria-expanded={s.open.includes(id)} onClick={() => act.toggleActions(id)} />;
}

function Chat({ p, c, s, act }) {
  const id = actionsId('chat', p, c);
  const open = !s.single && s.open.includes(id);
  return (
    <>
      <SideNavItem label={c.title} href={hashFor({ project: p.id, chat: c.id })} isSelected={c.current} data-key={`c:${p.id}/${c.id}`} data-status={c.status}
        title={`${c.title} · ${c.label}${c.runs ? ` · ${c.runs} run${c.runs === 1 ? '' : 's'}` : ''}`}
        icon={<span aria-hidden="true" className="chat-glyph" data-status={c.status} style={{ color: TONE[c.status] ?? 'var(--color-text-secondary)' }}>{c.glyph}</span>}
        endContent={c.status === 'needs_human' ? <Badge variant={c.attention ? 'warning' : 'neutral'} label="needs you" /> : <span className="sr-only">, {c.label}</span>}
        actions={!s.single && <MoreButton id={id} label={`Actions for chat ${c.title}`} s={s} act={act} />}
        onClick={() => act.chosen()} />
      {open && <ActionsRow id={id} kind="chat" item={c} project={p} s={s} act={act} />}
    </>
  );
}

function Project({ p, s, act }) {
  const id = actionsId('project', p);
  const hasActions = !s.single || s.dreams;
  return (
    <>
      <SideNavItem label={p.name} title={p.workspace ? `${p.name}\n${p.workspace}` : p.name} data-key={`p:${p.id}`} data-toggle={p.id}
        collapsible={{ isCollapsed: !p.expanded, onCollapsedChange: () => act.toggleProject(p.id) }}
        endContent={p.waiting ? <Badge variant="warning" label={`${p.waiting} need${p.waiting === 1 ? 's' : ''} you`} />
          : p.running ? <Text type="supporting">{p.running} running</Text> : null}
        actions={(
          <>
            {s.canCreate && <IconButton icon={<Plus />} label={`New chat in ${p.name}`} variant="ghost" size="sm" data-new-chat={p.id} onClick={() => act.newChat(p.id)} />}
            {hasActions && <MoreButton id={id} label={`Actions for project ${p.name}`} s={s} act={act} />}
          </>
        )}>
        {p.chats.length ? p.chats.map((c) => <Chat key={c.id} p={p} c={c} s={s} act={act} />) : <Text type="supporting" style={{ padding: 'var(--spacing-1) var(--spacing-3)' }}>No chats yet</Text>}
      </SideNavItem>
      {hasActions && s.open.includes(id) && <ActionsRow id={id} kind="project" item={p} project={p} s={s} act={act} />}
    </>
  );
}

export function Sidebar({ view }) {
  const s = useStore(view);
  const list = useRef(null);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => {
      if (s.focus.to === 'current') {
        const root = document.getElementById('sidebar');
        (root?.querySelector('[aria-current="page"]') ?? root?.querySelector('a, button:not([disabled])'))?.focus();
      } else document.getElementById(s.focus.to)?.focus();
    });
  }, [s.focus.seq]);
  // the arrow keys move between the projects and chats of the list
  const keys = (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const items = [...(list.current?.querySelectorAll('[data-key]') ?? [])].map((x) => (x.matches('a, button') ? x : x.querySelector('a, button'))).filter(Boolean);
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    ev.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))].focus();
  };
  return (
    <SideNav id="sidebar" className="sidebar" hidden={!s.shown} aria-label={undefined} aria-labelledby="nav-title" onKeyDown={keys}
      style={{ borderRight: '1px solid var(--color-border)' }}
      header={(
        <VStack gap={1}>
          <HStack gap={2} vAlign="center">
            <Text as="h2" type="supporting" weight="semibold" id="nav-title" style={{ margin: 0 }}>Projects</Text>
            {s.single && <Token id="nav-mode" label="One project" title="This server shows one project folder. Start it with --data to keep several." />}
            {s.canCreate && (
              <span style={{ marginLeft: 'auto' }}>
                <IconButton id="project-new" icon={<Plus />} label="New project" variant="ghost" size="sm" aria-haspopup="dialog" onClick={view.act.newProject} />
              </span>
            )}
          </HStack>
          <StatusLine id="nav-status" text={s.status.text} tone={s.status.tone} />
        </VStack>
      )}
      footer={<Text type="supporting" id="nav-capacity">{s.capacity}</Text>}>
      <div ref={list} id="projects">
        {s.projects.map((p) => <Project key={p.id} p={p} s={s} act={view.act} />)}
        {!s.projects.length && <Text type="supporting" display="block" id="nav-empty">No project yet. Create one for a folder on this computer; each project keeps its own chats.</Text>}
      </div>
    </SideNav>
  );
}

