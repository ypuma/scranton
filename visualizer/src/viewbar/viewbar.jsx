// The view bar on the right edge: Chat and Dashboard (Details in a pipeline chat), Thinking, the side panels Plan,
// Browser and Changes, the Agents and Accounts dialogs, and Settings. Rendered from viewbar-store.js; each part's
// owner answers its press. Every button shows its name under its icon. The <nav> keeps the older page's .viewbar
// class for its place in the shell (a column at the right edge, a tab bar on a phone).
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { useStore } from '../use-store.js';

const ICONS = {
  chat: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>,
  dash: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 2.5H7v5H2.5zM9 2.5h4.5v3H9zM9 7.5h4.5v6H9zM2.5 9.5H7v4H2.5z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>,
  think: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M5.2 10.5A4 4 0 1 1 11 8.6c0 1.9-1.6 2.6-3.3 2.4-.9-.1-1.6 0-2.5-.5z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /><circle cx="4.3" cy="12.6" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.1" /><circle cx="2.6" cy="14.2" r="0.5" fill="currentColor" /></svg>,
  plan: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6.5 4h7M6.5 8h7M6.5 12h7" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /><path d="M2.3 4l.9.9L4.7 3.2M2.3 8l.9.9 1.5-1.7" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /><circle cx="3.5" cy="12" r="1" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>,
  browser: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M2.5 8h11M8 2.5c2.2 1.7 2.2 9.3 0 11M8 2.5c-2.2 1.7-2.2 9.3 0 11" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>,
  changes: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2.5v5M5.5 5h5M5.5 11.5h5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>,
  agents: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="6" cy="5.5" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M2 13c.4-2.3 2-3.5 4-3.5s3.6 1.2 4 3.5M10.6 3.9a1.9 1.9 0 0 1 0 3.6M11.6 9.8c1.3.4 2.1 1.5 2.4 3.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>,
  accounts: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="5.5" r="2.7" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M2.8 14c.6-2.8 2.7-4.3 5.2-4.3s4.6 1.5 5.2 4.3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>,
  settings: <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 5H9M12 5h1.5M2.5 11H4M7 11h6.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /><circle cx="10.5" cy="5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" /><circle cx="5.5" cy="11" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>,
};
// the side panels a button opens, and the dialogs
const CONTROLS = { think: 'think-view', plan: 'side-panel', browser: 'side-panel', changes: 'side-panel' };
const TITLES = {
  chat: 'Chat', think: 'Thinking: what every agent reasons, writes and does', plan: 'Plan of this run', browser: 'Browser: preview what the agents built',
  changes: 'Changes of this run', agents: 'Agents and their prompts', settings: 'Settings',
};
const NAMES = { chat: 'Chat', think: 'Thinking', plan: 'Plan', browser: 'Browser', changes: 'Changes', agents: 'Agents', accounts: 'Accounts', settings: 'Settings' };

function Label({ part, name, mark }) {
  return (
    <>
      {ICONS[part]}
      {mark ? <span className="btn-mark" id="bar-accounts-mark" aria-hidden="true">{mark}</span> : null}
      <span className="bar-label" id={part === 'chat' || part === 'dash' ? `bar-${part}-label` : undefined}>{name}</span>
    </>
  );
}

function Toggle({ part, p, store, name, title }) {
  if (!p.shown) return null;
  return (
    <ToggleButton id={`bar-${part}`} label={name} isPressed={p.pressed} variant="ghost" title={title} aria-controls={CONTROLS[part]}
      onPressedChange={() => store.press(part)} className="bar-btn">
      <Label part={part} name={name} />
    </ToggleButton>
  );
}

function Dialog({ part, p, store, name, title }) {
  if (!p.shown) return null;
  return (
    <Button id={`bar-${part}`} label={name} variant="ghost" title={title} aria-haspopup="dialog" data-login={p.login ? 'active' : undefined}
      aria-describedby={part === 'accounts' ? 'accounts-open-state' : undefined} onClick={() => store.press(part)} className="bar-btn">
      <Label part={part} name={name} mark={p.mark} />
    </Button>
  );
}

export function Viewbar({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => document.getElementById(s.focus.to)?.focus());
  }, [s.focus.seq]);
  const dash = s.dash.label || 'Dashboard';
  return (
    <nav className="viewbar" id="viewbar" aria-label="Views and panels">
      <div className="viewbar-group" role="group" aria-label="View">
        <Toggle part="chat" p={s.chat} store={store} name="Chat" title={TITLES.chat} />
        <Toggle part="dash" p={s.dash} store={store} name={dash} title={dash} />
        <Toggle part="think" p={s.think} store={store} name={NAMES.think} title={TITLES.think} />
      </div>
      <div className="viewbar-group" role="group" aria-label="Side panel">
        {['plan', 'browser', 'changes'].map((part) => <Toggle key={part} part={part} p={s[part]} store={store} name={NAMES[part]} title={TITLES[part]} />)}
      </div>
      <div className="viewbar-group" role="group" aria-label="Setup">
        <Dialog part="agents" p={s.agents} store={store} name={NAMES.agents} title={TITLES.agents} />
        <Dialog part="accounts" p={s.accounts} store={store} name={NAMES.accounts} title={s.accounts.title} />
      </div>
      <span className="bar-end">
        <Dialog part="settings" p={s.settings} store={store} name={NAMES.settings} title={TITLES.settings} />
      </span>
      {/* the Accounts button says when a sign-in is going on */}
      <span className="sr-only" id="accounts-open-state">{s.accounts.login ? ', sign-in in progress' : ''}</span>
    </nav>
  );
}
