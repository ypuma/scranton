// The Voice group of Settings (.enma/voice-contract.md §1): whether dictation works here and why not, the language,
// the speech models with their sizes, download with progress and cancel, delete, and a microphone test that only
// shows the level. Rendered from voice-settings-store.js.
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { sizeText, percent, stateText, modelHint } from '/js/voice.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

function Model({ m, pending, store, confirm }) {
  const size = sizeText(m.bytes);
  const p = percent(m.download);
  const hint = [size, m.download ? 'downloading' : m.installed ? 'installed' : 'not downloaded'].filter(Boolean).join(' · ');
  return (
    <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap" data-model={m.id}>
      <Text type="supporting">{hint}</Text>
      {!m.installed && !m.download && (
        <Button size="sm" label={size ? `Download (${size})` : 'Download'} isDisabled={pending} onClick={() => store.download(m.id)} />
      )}
      {m.download && (
        <>
          <ProgressBar label={`Download of ${m.label}`} value={p ?? 0} isIndeterminate={p === null} hasValueLabel={p !== null} />
          {p === null && <Text type="supporting">{sizeText(m.download.received)}</Text>}
          <Button size="sm" label="Cancel" isDisabled={pending} onClick={() => store.cancel(m.id, m.download)} />
        </>
      )}
      {m.installed && !m.download && (
        <Button size="sm" variant="ghost" label="Delete" isDisabled={pending} onClick={() => store.remove(m.id, confirm)} />
      )}
    </HStack>
  );
}

export function VoiceSection({ store, confirm }) {
  const v = useStore(store);
  if (!v) return null;
  const s = v.status;
  const st = stateText(s, { loaded: v.loaded });
  const models = s?.models ?? [];
  return (
    <VStack gap={3} id="prefs-voice">
      <StatusLine id="prefs-voice-state" text={st.text} tone={st.tone} />
      {s?.available && (
        <VStack gap={3} id="prefs-voice-app">
          <VStack gap={1}>
            <Text type="label">Language</Text>
            <SegmentedControl label="Language" value={s.language ?? 'auto'} isDisabled={v.pending} onChange={store.setLanguage}>
              <SegmentedControlItem value="auto" label="Auto" />
              <SegmentedControlItem value="de" label="Deutsch" lang="de" />
              <SegmentedControlItem value="en" label="English" />
            </SegmentedControl>
            <Text type="supporting" display="block">Auto recognizes the language of each dictation.</Text>
          </VStack>
          <RadioList label="Speech model" value={s.model ?? ''} isDisabled={v.pending} onChange={store.setModel} htmlName="prefs-voice-model">
            {models.map((m) => (
              <RadioListItem key={m.id} value={m.id} label={m.label} description={modelHint(m.id) || undefined}
                endContent={<Model m={m} pending={v.pending} store={store} confirm={confirm} />} />
            ))}
          </RadioList>
          <StatusLine id="prefs-voice-action" text={v.action.text} tone={v.action.tone} />
          <VStack gap={1}>
            <Text type="label">Microphone test</Text>
            <HStack gap={2} vAlign="center">
              <Button id="prefs-voice-test" size="sm" label={v.testing ? 'Stop test' : 'Test microphone'} aria-pressed={v.testing}
                isDisabled={!s.available} onClick={store.toggleTest} />
              <ProgressBar label="Input level" isLabelHidden value={Math.round(v.level * 100)} variant="neutral" />
            </HStack>
            <StatusLine id="prefs-voice-test-note" text={v.testNote.text} tone={v.testNote.tone} />
            <Text type="supporting" display="block">Shows the input level only. Nothing is recorded or sent.</Text>
          </VStack>
          <Text type="supporting" display="block">
            Speech becomes text on this computer. The audio never leaves it and is not kept; after the one download, dictation works offline.
          </Text>
        </VStack>
      )}
    </VStack>
  );
}
