// A composer that messages a running agent instance: the recipient, the message with its count and mic host, why it
// cannot be sent or the shortcut, Send, and the status line. Rendered from one mount of chat-steer.js; the Messages
// tab and the Chat view each have one, with their own element ids, on one session.
import { Dictation } from '../shared/dictation.jsx';
import { submitKey } from '../shared/focus.js';
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const NONE = '__none';
const field = (id) => {
  const el = document.getElementById(id);
  return el?.matches('textarea, select, input, button') ? el : el?.querySelector('textarea, [role="combobox"], button') ?? el;
};

// The status line of a composer; the Messages tab draws it outside its panel, so news shows on the other tabs too.
// Always rendered: a live region that is not there announces nothing.
export function SteerStatus({ store }) {
  const s = useStore(store);
  return (
    <div id={s.ids.status} className="activity-status" tabIndex={-1} data-unseen={String(s.status.unseen)}>
      <StatusLine text={s.status.text} tone={s.status.tone} />
    </div>
  );
}

// label: what the form is called for a screen reader; placeholder: the message field's; ownStatus: false when the
// status line is drawn elsewhere (SteerStatus); style: where it sits in the page around it
export function SteerComposer({ store, label, placeholder, ownStatus = true, style = undefined }) {
  const s = useStore(store);
  const ids = s.ids;
  useEffect(() => {
    if (!s.focus.to) return;
    const frame = requestAnimationFrame(() => field(s.focus.to === 'to' ? ids.to : ids.text)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [s.focus.seq]);
  if (!s.shown) return null;
  const submit = (ev) => {
    ev.preventDefault();
    store.submit();
  };
  const keys = (ev) => {
    if (submitKey(ev)) submit(ev);
  };
  const options = s.recipients.length ? s.recipients.map((r) => ({ value: r.id, label: r.label })) : [{ value: NONE, label: 'no running instance' }];
  return (
    <VStack gap={1} style={style} className={ownStatus ? 'steer-dock' : undefined}>
      <form id={ids.form} noValidate aria-label={label} data-off={String(s.off)} onSubmit={submit}>
        <VStack gap={2} className={ownStatus ? 'compose-box' : undefined}>
          <TextArea id={ids.text} label="Message" isLabelHidden value={s.text} rows={ownStatus ? 1 : 2} htmlMaxLength={16000} placeholder={placeholder}
            onChange={store.setText} onKeyDown={keys} status={s.invalid.text ? { type: 'error' } : undefined}
            aria-describedby={`${ids.count} ${ids.block}`} />
          <HStack gap={2} vAlign="center" wrap="wrap" className="steer-actions">
            <VStack className="steer-target">
              <Selector id={ids.to} label="To" isLabelHidden={ownStatus} size="sm" variant={ownStatus ? 'secondary' : 'input'} options={options} value={s.to || NONE} isDisabled={s.toDisabled} status={s.invalid.to ? { type: 'error' } : undefined}
                onChange={(v) => v && v !== NONE && store.setTo(v)} aria-describedby={ids.block} />
            </VStack>
            <Text type="supporting" id={ids.block} style={{ flex: '1 1 auto', minWidth: 0 }}>{s.block}</Text>
            <Dictation target={ids.text} owner={s.scope} recipient={s.to} />
            <Text type="supporting" id={ids.count}>{s.count}</Text>
            <Button id={ids.send} type="submit" size="sm" variant="primary" label={s.sendLabel} isDisabled={s.sendDisabled} />
          </HStack>
        </VStack>
      </form>
      {ownStatus && (
        <div id={ids.status} tabIndex={-1} data-unseen={String(s.status.unseen)}>
          <StatusLine text={s.status.text} tone={s.status.tone} />
        </div>
      )}
    </VStack>
  );
}
