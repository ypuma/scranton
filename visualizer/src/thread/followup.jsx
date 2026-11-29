// The Follow up composer that starts the next run of a chat: the request with its count and mic host, Options, the
// hint under it, the context line that opens the Context drawer, the status line and Open Options when the drawer
// holds the fix. Rendered from thread.js's composer and context-store.js's line.
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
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
    requestAnimationFrame(() => field(FOCUS[s.focus.to])?.focus());
  }, [s?.focus.seq]);
  if (!s?.shown) return null;
  const submit = (ev) => {
    ev.preventDefault();
    composer.submit();
  };
  const keys = (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) submit(ev);
  };
  const line = c?.line;
  const contextLine = line && (
    <Button id="context-line" size="sm" variant="ghost" label={line.text} tooltip={line.title || 'What the next turn of this chat receives as context'}
      aria-haspopup="dialog" data-tone={line.tone || undefined} style={line.tone ? undefined : NOTE} onClick={() => context.open()} />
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
        <TextArea id="followup-text" label={<span id="followup-label">{s.label}</span>} isLabelHidden value={s.text} rows={2} htmlMaxLength={s.maxLength}
          placeholder={s.placeholder} isDisabled={s.textDisabled} onChange={composer.setText} onKeyDown={keys}
          status={s.invalid ? { type: 'error' } : undefined} aria-describedby="followup-hint followup-count" />
        <HStack gap={2} vAlign="center" hAlign="end" wrap="wrap">
          <span className="dictate" data-dictate="followup-text" hidden />
          <Text type="supporting" id="followup-count">{s.count}</Text>
          <Button id="followup-options" size="sm" label="Options" aria-haspopup="dialog" isDisabled={s.optionsDisabled} onClick={() => composer.options()} />
          <Button id="followup-send" type="submit" size="sm" variant="primary" label={s.sendLabel} isDisabled={s.sendDisabled} />
        </HStack>
        <Text type="supporting" display="block" id="followup-hint">{s.hint}</Text>
        {contextLine}
        <div id="followup-status" tabIndex={-1}><StatusLine text={s.status.text} tone={s.status.tone} /></div>
        {s.fix && <Button id="followup-fix" size="sm" variant="ghost" label="Open Options" aria-haspopup="dialog" onClick={() => composer.fix()} />}
      </VStack>
    </form>
  );
}
