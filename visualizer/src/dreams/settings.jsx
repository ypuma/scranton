import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { SheetSection } from '../shared/drawer-shell.jsx';
import { StatusLine } from '../status-line.jsx';

const NONE = '__none';
const toSelector = (options) => options.map((o) => (o.type === 'section' ? { ...o, options: toSelector(o.options) } : { ...o, value: o.value || NONE }));
const fromSelector = (v) => (v === NONE || v == null ? '' : v);

export function Settings({ s, r, store }) {
  const f = s.fields;
  const number = (id, name, label, hint, extra = {}) => (
    <TextInput id={id} size="sm" label={label} description={hint} value={f[name]} onChange={(v) => store.setField(name, v)}
      inputMode="numeric" autoComplete="off" isDisabled={s.disabled} status={s.invalid === name ? { type: 'error' } : undefined} {...extra} />
  );
  function save(event) {
    event.preventDefault();
    event.nativeEvent.submitter?.focus({ preventScroll: true });
    store.saveSettings();
  }
  return (
    <SheetSection id="dreams-settings-section" title="Settings" titleId="dreams-settings-title">
      <form id="dreams-settings" noValidate aria-labelledby="dreams-settings-title" onSubmit={save}>
        <VStack gap={3}>
          <CheckboxInput id="dreams-enabled" label="Sweep automatically" value={f.enabled} isDisabled={s.disabled}
            onChange={(v) => store.setField('enabled', v)} description="Runs while the project is idle. Switching it off keeps memory and history." />
          {number('dreams-interval', 'interval', 'Interval in minutes', '15–10,080', { 'aria-describedby': 'dreams-interval-hint' })}
          <Text type="supporting" display="block" id="dreams-interval-hint">{s.intervalHint}</Text>
          <CheckboxInput id="dreams-apply" label="Allow lower Pipeline retry limits" value={f.applyPolicy} isDisabled={s.disabled}
            onChange={(v) => store.setField('applyPolicy', v)}
            description="Only for future runs with the same checks and configured limit. Keeps checks and approvals in place. Team follows its own progress and token budget." />
          {s.reflection && (
            <VStack gap={3} as="fieldset" id="dreams-reflect-settings" aria-label="Model reflection">
              <h4>Model reflection</h4>
              <Selector id="dreams-model" size="sm" label="Model" options={toSelector(s.modelOptions)} value={f.model || NONE}
                isDisabled={s.disabled} onChange={(v) => store.setField('model', fromSelector(v))} status={s.invalid === 'model' ? { type: 'error' } : undefined} />
              <Text type="supporting" display="block" id="dreams-model-hint">{r?.modelHint}</Text>
              <HStack className="learning-controls" gap={3} wrap="wrap">
                {number('dreams-tokens', 'tokens', 'Output tokens', '256–4,096')}
                {number('dreams-timeout', 'timeout', 'Time limit in seconds', '10–60')}
              </HStack>
              <CheckboxInput id="dreams-reflect-auto" label="Generate proposals automatically" value={f.reflectionEnabled} isDisabled={s.disabled}
                onChange={(v) => store.setField('reflectionEnabled', v)}
                description="Requires scheduled sweeps, a signed-in model and new excerpts. Each request may incur a charge. You review every proposal before it changes memory." />
            </VStack>
          )}
          {s.reset && r?.proposal && <Text data-tone="warn">Changing these settings will make the pending proposal ineligible for approval.</Text>}
          {s.error && <Text id="dreams-settings-error" role="alert" display="block">{s.error}</Text>}
          {s.conflict && (
            <VStack gap={2} className="learning-copy" id="dreams-conflict">
              <Text display="block" role="alert">{s.conflict}</Text>
              <Text type="supporting">Use saved values or keep your edits and review them before saving.</Text>
              <HStack gap={2} wrap="wrap">
                <Button type="button" id="dreams-use-saved" size="sm" label="Use saved" isDisabled={s.disabled} onClick={store.resetSettings} />
                <Button type="button" id="dreams-keep-draft" size="sm" label="Keep my edits" isDisabled={s.disabled} onClick={store.keepDraft} />
              </HStack>
            </VStack>
          )}
          <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap">
            <StatusLine id="dreams-settings-status" text={s.status.text} tone={s.status.tone} />
            {s.reset && !s.conflict && <Button type="button" id="dreams-settings-reset" size="sm" label="Undo edits" isDisabled={s.disabled} onClick={store.resetSettings} />}
            <Button id="dreams-settings-save" size="sm" type="submit" variant={s.reset ? 'primary' : undefined} label="Save settings" isDisabled={s.saveDisabled} />
          </HStack>
        </VStack>
      </form>
    </SheetSection>
  );
}
