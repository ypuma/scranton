// The chat header: the project and the chat title with its state, Rename, the Run toggle of the run rail, the run
// picker, the empty state of a project or page without a chat, the banner of a replayed run and the status line.
// Rendered from chat-head-store.js; thread.js, view-mode.js and run-rail.js fill it and answer its presses. The
// Chat | Dashboard switch is shown by the view bar. The section keeps the older page's .thread class for its place
// in the column.
import { Dictation } from '../shared/dictation.jsx';
import { dialogTrigger, submitKey } from '../shared/focus.js';
import { Mark } from '../shared/mark.jsx';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextArea } from '@astryxdesign/core/TextArea';
import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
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
  const [request, setRequest] = useState('');
  const review = () => request.trim() ? store.press('emptyAction', request) : store.press('emptyAction');
  const keys = (ev) => {
    if (submitKey(ev)) {
      ev.preventDefault();
      review();
    }
  };
  return (
    <VStack gap={3} id="thread-empty">
      <Mark size={44} />
      <Heading level={1} id="thread-empty-title">{e.title}</Heading>
      {e.detail && <Text id="thread-empty-detail">{e.detail}</Text>}
      <VStack gap={2} className={e.draft ? 'compose-box' : undefined}>
        {e.draft && <TextArea id="first-request" label="Request" isLabelHidden value={request} onChange={setRequest}
          htmlMaxLength={32768} rows={3} placeholder={e.draft === 'task' ? 'Describe a task…' : 'What should change in this project?'} onKeyDown={keys} />}
        <HStack gap={2} wrap="wrap" hAlign="end" className="compose-tools">
          {e.draft && <Dictation target="first-request" owner={e.draft} />}
          {e.alt && <Button id="thread-empty-alt" variant="ghost" label={e.alt} onClick={() => store.press('emptyAlt')} />}
          {e.action && <Button id="thread-empty-action" variant="primary" label={request.trim() ? 'Review request' : e.action} onClick={review} />}
        </HStack>
      </VStack>
      {e.accounts && (
        <Text type="supporting" id="thread-empty-accounts">Agents need a signed-in account unless an API key is set in the environment.{' '}
          <Button id="thread-empty-accounts-open" size="sm" variant="ghost" label="Open Accounts" onClick={dialogTrigger(() => store.press('accounts'))} />
        </Text>
      )}
    </VStack>
  );
}

export function ChatHead({ store }) {
  const s = useStore(store);
  useEffect(() => {
    if (!s.focus.to) return;
    const frame = requestAnimationFrame(() => control(s.focus.to)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [s.focus.seq]);
  const { name, picker, banner, rail } = s;
  const chat = s.thread.chat;
  return (
    <section className="thread" id="thread" hidden={!s.thread.shown} aria-labelledby={s.empty.shown && !chat ? 'thread-empty-title' : 'thread-title'} data-welcome={s.empty.shown && !chat || s.thread.fresh ? 'true' : undefined}>
      <HStack gap={3} vAlign="center" wrap="wrap" className="thread-head">
        <VStack gap={1} className="thread-identity">
          {name.project && <Text type="supporting" id="thread-project" title={name.projectTitle} maxLines={1}>{name.project}</Text>}
          {name.task && chat && <Text type="supporting" id="thread-kind" title="A task chat: one instruction for this computer, in no project">Task</Text>}
          <HStack gap={2} vAlign="center" className="thread-title-row">
            {name.title && <Heading level={1}><span id="thread-title" tabIndex={-1} title={name.title} style={CLAMP}>{name.title}</span></Heading>}
            {chat && name.rename && <IconButton id="thread-rename" icon={<svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.25" fill="none" strokeLinejoin="round" aria-hidden="true"><path d="m2 14 1-4L11.5 1.5l3 3L6 13l-4 1Zm7.5-10.5 3 3"/></svg>} size="sm" variant="ghost" label="Rename" aria-haspopup="dialog" onClick={() => store.press('rename')} />}
            {chat && name.host && <Token id="thread-host" label={name.host} />}
          </HStack>
          {chat && <VisuallyHidden><span id="thread-state" data-tone={name.loud ? 'loud' : undefined}>{name.state}</span></VisuallyHidden>}
        </VStack>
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
      {s.empty.shown && !chat && <Empty key={s.empty.draft} e={s.empty} store={store} />}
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
