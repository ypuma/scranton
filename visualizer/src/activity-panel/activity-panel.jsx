// The activity panel beside the Dashboard's work column: the Events and Messages tabs (one tab stop, the arrow keys
// between them), the event log, and the Messages transcript with the inboxes and the composer; the composer's news
// line sits outside both panels, so news on another tab shows until it is seen. Inactive panels are hidden, not
// removed, so they keep their place.
import { memo, useEffect, useState } from 'react';
import { useStore } from '../use-store.js';
import { EventLog } from '../log/event-log.jsx';
import { Inboxes } from '../dashboard/dashboard.jsx';
import { SteerComposer, SteerStatus } from '../chat/steer-composer.jsx';
import { MessagesList } from './messages.jsx';

const TABS = [
  { name: 'events', label: 'Events', panel: 'log-panel' },
  { name: 'chat', label: 'Messages', panel: 'chat-panel' },
];

const Grid = memo(EventLog);
const Transcript = memo(MessagesList);
const InboxList = memo(Inboxes);

export function ActivityPanel({ stores }) {
  const active = useStore(stores.visible) ?? true;
  const [shown, setShown] = useState(active);
  if (!shown && !active) return null;
  if (!shown) setShown(true);
  return <Panel stores={stores} active={active} />;
}

function Panel({ stores, active }) {
  const t = useStore(stores.tabs, active);
  const { count, aside } = useStore(stores.chat, active);
  const counts = { events: useStore(stores.log, active).counts.all, chat: count };
  const messaging = active && t.current === 'chat';
  useEffect(() => {
    if (t.focus.to) document.getElementById(t.focus.to)?.focus();
  }, [t.focus.seq]);
  return (
    <>
      <h2 className="sr-only" id="h-activity">Activity</h2>
      <div className="tabs" role="tablist" aria-labelledby="h-activity" id="activity-tabs" onKeyDown={(ev) => { if (ev.target.getAttribute('role') === 'tab' && stores.tabs.key(ev.key)) ev.preventDefault(); }}>
        {TABS.map((x) => (
          <button key={x.name} type="button" className="tab" role="tab" id={`tab-${x.name}`} data-tab={x.name} aria-controls={x.panel}
            aria-selected={t.current === x.name} tabIndex={t.current === x.name ? 0 : -1} onClick={() => stores.tabs.select(x.name)}>
            {x.label} <span className="tab-count" id={`tab-count-${x.name}`}>{String(counts[x.name])}</span>
          </button>
        ))}
      </div>
      <div className="tabpanel log-panel" role="tabpanel" id="log-panel" aria-labelledby="tab-events" hidden={t.current !== 'events'}>
        <Grid store={stores.log} active={active && t.current === 'events'} />
      </div>
      <div className="tabpanel chat-panel" role="tabpanel" id="chat-panel" aria-labelledby="tab-chat" hidden={t.current !== 'chat'}>
        <p className="panel-note" id="chat-aside">{aside}</p>
        <Transcript store={stores.chat} active={messaging} />
        <InboxList store={stores.dashboard} active={messaging} />
        <SteerComposer store={stores.chat.composer} label="Send a message to an agent instance" placeholder="Message the selected instance" ownStatus={false}
          style={{ padding: 'var(--spacing-3)' }} />
      </div>
      <SteerStatus store={stores.chat.composer} />
    </>
  );
}
