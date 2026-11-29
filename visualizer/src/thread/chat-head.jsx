// The chat header: the project and the chat title with its state, Rename, the Run toggle of the run rail, the run
// picker, the empty state of a project or page without a chat, the banner of a replayed run and the status line.
// Rendered from chat-head-store.js; thread.js, view-mode.js and run-rail.js fill it and answer its presses. The
// Chat | Dashboard switch is shown by the view bar. The section keeps the older page's .thread class for its place
// in the column.
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const RailIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2.5 3.5h11v9h-11zM10 3.5v9" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
);
// two lines of a long title are drawn; the whole title is a hover away
const CLAMP = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden', overflowWrap: 'anywhere', minWidth: 0, flex: '0 1 auto' };
const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, button, select, [tabindex]') ? el : el?.querySelector('button, input, [role="combobox"]') ?? el;
};

function Empty({ e, store }) {
  return (
    <Text as="p" display="block" id="thread-empty">
      <Text weight="semibold" id="thread-empty-title">{e.title}</Text> {e.detail && <span id="thread-empty-detail">{e.detail}</span>}{' '}
      {e.action && <Button id="thread-empty-action" size="sm" label={e.action} onClick={() => store.press('emptyAction')} />}
      {e.accounts && (
        <span id="thread-empty-accounts"> No account is signed in and no API key was found, so the agents have no model to use unless an API key is set in the environment.{' '}
          <Button id="thread-empty-accounts-open" size="sm" variant="ghost" label="Open Accounts" onClick={() => store.press('accounts')} />
        </span>
      )}
    </Text>
  );
}

export function ChatHead({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    requestAnimationFrame(() => control(s.focus.to)?.focus());
  }, [s.focus.seq]);
  const { name, picker, banner, rail } = s;
  const chat = s.thread.chat;
  return (
    <section className="thread" id="thread" hidden={!s.thread.shown} aria-labelledby="thread-title">
      <HStack gap={3} vAlign="center" wrap="wrap" className="thread-head">
        <HStack gap={2} vAlign="center" style={{ flex: '1 1 16rem', minWidth: 0 }}>
          {name.project && <Text type="supporting" id="thread-project" title={name.projectTitle} maxLines={1} style={{ flex: '0 0 auto', maxWidth: '50%' }}>{name.project}</Text>}
          {name.project && chat && <Text type="supporting" aria-hidden="true">/</Text>}
          <Heading level={1}><span id="thread-title" tabIndex={-1} title={name.title} style={CLAMP}>{name.title}</span></Heading>
          {chat && <VisuallyHidden><span id="thread-state" data-tone={name.loud ? 'loud' : undefined}>{name.state}</span></VisuallyHidden>}
          {chat && name.rename && <Button id="thread-rename" size="sm" variant="ghost" label="Rename" aria-haspopup="dialog" onClick={() => store.press('rename')} />}
        </HStack>
        {rail.shown && (
          <Button id="rail-toggle" size="sm" icon={<RailIcon />} label={rail.fig ? `${rail.label} ${rail.fig}` : rail.label} tooltip="Agents, cost and board of this run"
            aria-expanded={rail.expanded} aria-controls={rail.controls} aria-haspopup={rail.popup ? 'dialog' : undefined} onClick={() => store.press('rail')} />
        )}
        {/* one choice is no choice: drawn once the chat has an earlier run to replay */}
        {chat && picker.shown && picker.choices.length > 1 && (
          <div id="thread-runs" title={picker.title} style={{ flex: '0 1 20rem', minWidth: '12rem' }}>
            <Selector id="run-picker" label="Run" options={picker.choices.map((c) => ({ value: c.value, label: c.text, description: c.title }))} value={picker.value}
              isDisabled={picker.disabled} onChange={(v) => v && store.press('picker', v)} aria-describedby="thread-status" />
          </div>
        )}
      </HStack>
      {s.empty.shown && !chat && <Empty e={s.empty} store={store} />}
      {chat && banner.shown && (
        <HStack gap={2} vAlign="center" wrap="wrap" id="replay-banner" role="status">
          <Text aria-hidden="true">◐</Text>
          <Text weight="semibold">Viewing earlier run</Text>
          <Text type="supporting" id="replay-detail" title={banner.title} style={{ fontFamily: 'var(--font-family-code)', overflowWrap: 'anywhere', minWidth: 0 }}>{banner.detail}</Text>
          <Text type="supporting">read only</Text>
          <Button id="replay-back" size="sm" variant="primary" label="Back to live" onClick={() => store.press('back')} />
        </HStack>
      )}
      <VStack><StatusLine id="thread-status" text={s.status.text} tone={s.status.tone} /></VStack>
    </section>
  );
}
