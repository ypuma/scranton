// The Follow up composer that starts the next run of a chat: the request with its count and mic host, Options, the
// hint under it, the context line that opens the Context drawer, the status line and Open Options when the drawer
// holds the fix. Rendered from thread.js's composer and context-store.js's line.
import { Dictation } from '../shared/dictation.jsx';
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { dialogTrigger, submitKey } from '../shared/focus.js';
import { useStore } from '../use-store.js';

const FOCUS = { text: 'followup-text', fix: 'followup-fix', status: 'followup-status' };
const field = (id) => {
  const el = document.getElementById(id);
  return el?.matches('textarea, button, [tabindex]') ? el : el?.querySelector('textarea, button') ?? el;
};
const NOTE = { color: 'var(--color-text-secondary)' };

export function Followup({ composer, context = null }) {
  const s = useStore(composer);
  const c = useStore(context);
  useEffect(() => {
    if (!s?.focus.to) return;
    const frame = requestAnimationFrame(() => field(FOCUS[s.focus.to])?.focus());
    return () => cancelAnimationFrame(frame);
  }, [s?.focus.seq]);
  if (!s?.shown) return null;
  const submit = (ev) => {
    ev.preventDefault();
    composer.submit();
  };
  const keys = (ev) => {
    if (submitKey(ev)) submit(ev);
  };
  const line = c?.line;
  const contextLine = line && (
    <Button id="context-line" size="sm" variant="ghost" label={line.text} tooltip={line.title || 'What the next turn of this chat receives as context'}
      aria-haspopup="dialog" data-tone={line.tone || undefined} style={line.tone ? undefined : NOTE} onClick={dialogTrigger(() => context.open())} />
  );
  // a run is going: one quiet line that says why, beside the button that waits for it
  if (s.off) {
    return (
      <form className="followup" id="followup" noValidate aria-labelledby="followup-label" data-off="true" onSubmit={submit}>
        <VStack gap={1}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <span id="followup-label" hidden>{s.label}</span>
            <Text type="supporting" id="followup-hint" style={{ flex: '1 1 16rem', minWidth: 0 }}>{s.hint}</Text>
            <Button id="followup-send" type="submit" size="sm" variant="primary" label={s.sendLabel} isDisabled={s.sendDisabled} />
          </HStack>
          {contextLine}
          <div id="followup-status" tabIndex={-1}><StatusLine text={s.status.text} tone={s.status.tone} /></div>
        </VStack>
      </form>
    );
  }
  return (
    <form className="followup" id="followup" noValidate aria-labelledby="followup-label" data-off={String(s.off)} onSubmit={submit}>
      <VStack gap={2}>
        <VStack gap={2} className="compose-box">
          <TextArea id="followup-text" label={<span id="followup-label">{s.label}</span>} isLabelHidden value={s.text} rows={2} htmlMaxLength={s.maxLength}
            placeholder={s.placeholder} isDisabled={s.textDisabled} onChange={composer.setText} onKeyDown={keys}
            status={s.invalid ? { type: 'error' } : undefined} aria-describedby="followup-hint followup-count" />
          <HStack gap={2} vAlign="center" hAlign="end" wrap="wrap" className="compose-tools">
            <Button id="followup-options" size="sm" variant="ghost" label="Options" icon={<svg viewBox="0 0 16 16" width="15" height="15" stroke="currentColor" strokeWidth="1.35" fill="none" strokeLinecap="round" aria-hidden="true"><path d="M2 5h3m4 0h5M2 11h6m4 0h2"/><circle cx="7" cy="5" r="1.8"/><circle cx="10" cy="11" r="1.8"/></svg>} aria-haspopup="dialog" isDisabled={s.optionsDisabled} onClick={() => composer.options()} />
            <Dictation target="followup-text" owner={s.scope} />
            <Text type="supporting" id="followup-count">{s.count}</Text>
            <IconButton id="followup-send" type="submit" size="sm" variant="primary" label={s.sendLabel} tooltip={s.sendLabel} isDisabled={s.sendDisabled}
              icon={<svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 15V3m-5 5 5-5 5 5"/></svg>} />
          </HStack>
        </VStack>
        {s.suggest && (
          <HStack gap={2} wrap="wrap" className="prompt-suggestions">
            <Button size="sm" label="Find a failing test" onClick={() => composer.useSuggestion('Find a failing test and explain what caused it.')} />
            <Button size="sm" label="Plan a migration" onClick={() => composer.useSuggestion('Split the migration into milestones and identify dependencies.')} />
          </HStack>
        )}
        {/* a task chat: its follow-ups run on this computer while this is on; switching it on asks first */}
        {s.host?.shown && (
          <CheckboxInput id="followup-host" label="Run on this computer (no sandbox)" value={s.host.on} isDisabled={s.textDisabled}
            onChange={(on) => composer.setHost(on)} description={s.host.on ? s.host.text : undefined} />
        )}
        <HStack className="compose-meta" gap={2} vAlign="center" wrap="wrap">
          {contextLine}
          <Text type="supporting" id="followup-hint" title={s.hint}>{s.automatic ? 'Automatic · Team or Pipeline' : s.hint}</Text>
        </HStack>
        <div id="followup-status" tabIndex={-1}><StatusLine text={s.status.text} tone={s.status.tone} /></div>
        {s.fix && <Button id="followup-fix" size="sm" variant="ghost" label="Open Options" aria-haspopup="dialog" onClick={() => composer.fix()} />}
      </VStack>
    </form>
  );
}
