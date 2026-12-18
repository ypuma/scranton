import { layoutStore } from '/js/layout-store.js';
import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';

export function readPrefs(key) {
  try {
    const prefs = JSON.parse(layoutStore.get(key));
    return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  } catch { return {}; }
}

export function savePrefs(key, prefs) {
  layoutStore.set(key, JSON.stringify(prefs));
}

export const Glyph = ({ path }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
    <path d={path} />
  </svg>
);

const GRID = 'M2 2h4.5v4.5H2z M9.5 2H14v4.5H9.5z M2 9.5h4.5V14H2z M9.5 9.5H14V14H9.5z';
const LIST = 'M2 3h12M2 8h12M2 13h12';

export function Arrange({ items, move }) {
  const dragged = useRef(null);
  const list = useRef(null);
  const nextFocus = useRef(null);
  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    const { name, index } = nextFocus.current;
    nextFocus.current = null;
    const row = [...list.current.children].find(r => r.dataset.item === name);
    const buttons = row?.querySelectorAll('button');
    if (buttons?.length) (buttons[index]?.disabled ? buttons[1 - index] : buttons[index])?.focus();
  }, [items]);
  const [target, setTarget] = useState(null);
  const [message, setMessage] = useState('');
  function place(from, to) {
    if (!from || !to || from === to) return;
    if (!dragged.current) nextFocus.current = { name: from.name, index: items.indexOf(from) > items.indexOf(to) ? 0 : 1 };
    move(from.name, to.name);
    setMessage(from.title + ' moved to position ' + (items.indexOf(to) + 1));
  }
  return (
    <ol ref={list} className="pv-arrange" aria-label="Module order for all runs">
      {items.map((item, i) => (
        <li key={item.name} data-item={item.name} data-drop={target === item.name || undefined} draggable
          onDragStart={e => { dragged.current = item; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.title); }}
          onDragOver={e => { if (dragged.current) { e.preventDefault(); setTarget(item.name); } }}
          onDrop={e => { e.preventDefault(); place(dragged.current, item); setTarget(null); }}
          onDragEnd={() => { dragged.current = null; setTarget(null); }}>
          <Glyph path="M5 4h1m4 0h1M5 8h1m4 0h1M5 12h1m4 0h1" />
          <strong>{item.title}</strong>
          <IconButton icon={<Glyph path="M4 10l4-4 4 4" />} size="sm" variant="ghost" label={'Move ' + item.title + ' up'}
            isDisabled={i === 0} onClick={() => place(item, items[i - 1])} />
          <IconButton icon={<Glyph path="M4 6l4 4 4-4" />} size="sm" variant="ghost" label={'Move ' + item.title + ' down'}
            isDisabled={i === items.length - 1} onClick={() => place(item, items[i + 1])} />
        </li>
      ))}
      <li className="sr-only" role="status">{message}</li>
    </ol>
  );
}


// Keep unavailable modules in their saved slots. New agents follow the saved order.
export function useModuleLayout(key, defaults, items) {
  const [prefs, setPrefs] = useState(() => readPrefs(key));
  const [editing, setEditing] = useState(false);
  const known = Array.isArray(prefs.order) ? prefs.order.filter(name => typeof name === 'string') : [];
  const order = [...new Set([...known, ...defaults])];
  const list = prefs.list === true;
  const byName = new Map(items.map(item => [item.name, item]));
  const ordered = order.filter(name => byName.has(name)).map(name => byName.get(name));
  const change = patch => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    savePrefs(key, next);
  };
  function move(from, to) {
    const names = ordered.map(m => m.name);
    const index = names.indexOf(to);
    if (index < 0 || !byName.has(from)) return;
    names.splice(names.indexOf(from), 1);
    names.splice(index, 0, from);
    change({ order: order.map(name => byName.has(name) ? names.shift() : name) });
  }
  return {
    ordered, list, editing, move,
    toggleEdit: () => setEditing(!editing), toggleList: () => change({ list: !list }),
    reset: () => change({ order: [], list: false }),
  };
}

export function ModuleTools({ layout, heading, all, toggleAll, children }) {
  const { ordered, list, editing, toggleEdit, toggleList, reset } = layout;
  return (
    <HStack className="pv-module-tools" vAlign="center" gap={1} wrap="wrap">
      <h3 className="pv-h">{editing ? 'All runs' : heading}</h3>
      {!editing && children}
      {editing
        ? <Button variant="ghost" size="sm" label="Reset layout" onClick={reset} />
        : <Button variant="ghost" size="sm" label={all ? 'Collapse all' : 'Expand all'} onClick={toggleAll} />}
      {(ordered.length > 1 || editing) && <Button variant="ghost" size="sm" label={editing ? 'Done' : 'Arrange'}
        aria-pressed={editing} onClick={toggleEdit} />}
      <IconButton icon={<Glyph path={list ? GRID : LIST} />} variant="ghost" size="sm"
        label={list ? 'Use grid layout' : 'Use list layout'} onClick={toggleList} />
    </HStack>
  );
}
