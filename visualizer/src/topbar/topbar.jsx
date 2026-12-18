// The top bar: the projects toggle with the count of chats that need you, the wordmark, the update line, Stop run
// and New run, and the desktop app's window controls. Rendered from topbar-store.js; the modules that own each part
// answer its press. The header keeps the older page's .topbar class for its place in the shell (sticky, its height,
// room for the window controls) until the shell itself is an island. The window controls are the window's own
// chrome, pressed through window-controls.js, which finds them by id and position.
import { dialogTrigger } from '../shared/focus.js';
import { Mark } from '../shared/mark.jsx';
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { UpdateReady } from '../settings/updates.jsx';
import { useStore } from '../use-store.js';

const Menu = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.3 2.5h9.4a1.8 1.8 0 0 1 1.8 1.8v7.4a1.8 1.8 0 0 1-1.8 1.8H3.3a1.8 1.8 0 0 1-1.8-1.8V4.3a1.8 1.8 0 0 1 1.8-1.8ZM6 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
);
const GLYPHS = {
  'win-minimize': <path d="M0 5.5h10" fill="none" stroke="currentColor" strokeWidth="1" />,
  'win-maximize': (
    <>
      <path className="glyph-maximize" d="M.5.5h9v9h-9z" fill="none" stroke="currentColor" strokeWidth="1" />
      <path className="glyph-restore" d="M2.5 2.5v-2h7v7h-2M.5 2.5h7v7h-7z" fill="none" stroke="currentColor" strokeWidth="1" />
    </>
  ),
  'win-close': <path d="M.5.5l9 9M9.5.5l-9 9" fill="none" stroke="currentColor" strokeWidth="1" />,
};

function WindowControls({ w }) {
  if (!w.shown) return null;
  const label = { 'win-minimize': 'Minimize', 'win-maximize': w.maximized ? 'Restore' : 'Maximize', 'win-close': 'Close' };
  return (
    <div className="window-controls" id="window-controls">
      {Object.keys(GLYPHS).map((id) => (
        // never in the tab order: the keyboard has the system's own shortcuts for the window
        <button key={id} type="button" tabIndex={-1} id={id} aria-label={label[id]} data-hot={w.hot === id ? 'true' : undefined}
          data-maximized={id === 'win-maximize' && typeof w.maximized === 'boolean' ? String(w.maximized) : undefined}>
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">{GLYPHS[id]}</svg>
        </button>
      ))}
    </div>
  );
}

export function Topbar({ store, updates }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => document.getElementById(s.focus.to)?.focus());
  }, [s.focus.seq]);
  const { nav, stop, newRun } = s;
  return (
    <header className="topbar" id="topbar">
      <HStack gap={2} vAlign="center" style={{ minWidth: 0 }}>
        {nav.shown && (
          <span style={{ position: 'relative', display: 'inline-flex' }}>
            <IconButton id="nav-toggle" icon={<Menu />} label={nav.label} variant="ghost" aria-controls="sidebar" aria-expanded={nav.expanded}
              tooltip={nav.title || undefined} onClick={() => store.press('nav')} />
            {nav.alert > 0 && <span className="nav-alert" id="nav-alert" aria-hidden="true">{nav.alert}</span>}
          </span>
        )}
        <strong title="Scranton - Agent Orchestration" className="wordmark"><Mark size={17} />Scranton</strong>
      </HStack>
      {updates && <span className="update-ready"><UpdateReady updates={updates} /></span>}
      <HStack gap={2} vAlign="center" style={{ flex: 'none' }} className="top-actions">
        {s.actions.shown && (
          <HStack gap={2} vAlign="center" id="run-actions">
            {stop.shown && <Button id="stop-run" label={stop.label} tooltip={stop.title} aria-disabled={stop.disabled || undefined} onClick={() => !stop.disabled && store.press('stop')} />}
            {/* a New run that cannot start still says why when pressed, so it stays focusable */}
            <Button id="new-run" variant="ghost" label="New run" icon={<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" strokeLinecap="round"><path d="M8 3H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2V8M6 10l.5-2.5L12.7 1.3a1.4 1.4 0 0 1 2 2L8.5 9.5Z"/></svg>} tooltip={newRun.title} aria-disabled={newRun.disabled || undefined} onClick={dialogTrigger(() => store.press('newRun'))} />
          </HStack>
        )}
        <WindowControls w={s.windowControls} />
      </HStack>
    </header>
  );
}
