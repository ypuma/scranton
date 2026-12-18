// Command identity is the operation and its scope. Polling can change
// ordering and labels without changing which command Enter activates.
import { TASKS_ID } from './scope.js';
import { VIEW_NAMES } from './viewbar-store.js';
import { isMac } from './platform.js';

const fold = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ß', 'ss');
const PROJECT_COMMANDS = { git: 'Git', skills: 'Skills', dreams: 'Dreams' };

export const quickShortcut = (e, nav) => !e.defaultPrevented && !e.isComposing && !e.repeat && !e.altKey && !e.shiftKey &&
  (e.metaKey ? !e.ctrlKey : e.ctrlKey && !isMac(nav)) && e.key?.toLowerCase() === 'k';

export function quickEntries(s, views, goals = false) {
  const commands = [];
  function add(group, kind, title, detail, project = null, chat = null, part = null) {
    const key = JSON.stringify([kind, project, chat, part]);
    commands.push({ key, group, kind, title, detail, project, chat, part, index: fold(title + ' ' + detail) });
  }
  for (const p of s.projects) {
    for (const c of p.chats) add('Chats', 'chat', c.title, p.name, p.id, c.id);
  }
  for (const c of s.tasks?.chats ?? []) add('Chats', 'chat', c.title, 'Task', TASKS_ID, c.id);
  for (const p of s.projects) {
    if (s.canCreate) add('Actions', 'newChat', 'New chat in ' + p.name, 'Project', p.id);
    for (const [part, label] of Object.entries(PROJECT_COMMANDS)) {
      if (!s[part] || (part === 'skills' && s.single) || (part === 'dreams' && s.dreamsBlock)) continue;
      add('Actions', 'project', label, p.name, p.id, null, part);
    }
    if (goals && p.goalChatId) add('Actions', 'goal', 'View goal', p.name, p.id, p.goalChatId);
  }
  if (s.canCreate && s.tasks) add('Actions', 'newTask', 'New task', 'Action');
  if (s.canCreate) add('Actions', 'newProject', 'New project', 'Action');
  for (const [part, name] of Object.entries(VIEW_NAMES)) {
    const view = views?.[part];
    if (!view?.shown || view.disabled) continue;
    const hint = view.pressed ? ['chat', 'dash'].includes(part) ? 'Current' : 'Hide' : 'Open';
    add('Views', 'view', view.label || name, hint, null, null, part);
  }
  return commands;
}

// Prefer exact titles, then title prefixes. A project and a chat can be
// typed in either order. The original order breaks ties.
export function quickMatches(entries, query) {
  const text = fold(query).trim();
  if (!text) return entries;
  const words = text.split(/\s+/), exact = [], prefix = [], other = [];
  for (const entry of entries) {
    if (!words.every((word) => entry.index.includes(word))) continue;
    const title = fold(entry.title);
    if (title === text) exact.push(entry);
    else if (title.startsWith(text)) prefix.push(entry);
    else other.push(entry);
  }
  return [...exact, ...prefix, ...other];
}

export function quickStep(length, active, key) {
  if (!length) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (key === 'ArrowUp') return active <= 0 ? length - 1 : active - 1;
  return (active + 1) % length;
}
