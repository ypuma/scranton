// The Updates group of Settings and the "ready" line of the top bar, both rendered from update-store.js.
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { RELEASES_URL } from '/js/updates.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

export function UpdatesSection({ updates }) {
  const u = useStore(updates);
  if (!u) return null;
  if (u.unavailable) {
    return (
      <VStack gap={1} id="prefs-update-browser">
        <Text type="supporting" display="block" id="prefs-update-browser-text">{u.browserText}</Text>
        <Link href={RELEASES_URL} isExternalLink>Scranton releases on GitHub</Link>
      </VStack>
    );
  }
  return (
    <VStack gap={2} id="prefs-update-app">
      <HStack gap={2} hAlign="between" vAlign="center">
        <Text type="label">Version <Text type="code" id="prefs-update-version">{u.version}</Text></Text>
        <Text type="supporting" id="prefs-update-checked">{u.checked}</Text>
      </HStack>
      <StatusLine id="prefs-update-state" text={u.state.text} tone={u.state.tone} />
      <HStack gap={2} wrap="wrap">
        {u.check.shown && <Button id="prefs-update-check" label="Check now" isDisabled={u.check.disabled} onClick={updates.check} />}
        {u.download.shown && <Button id="prefs-update-download" label="Download" isDisabled={u.download.disabled} onClick={updates.download} />}
        {u.install.shown && (
          <Button id="prefs-update-install" label="Restart and update" variant="primary" isDisabled={u.install.disabled}
            aria-describedby={u.busy ? 'prefs-update-busy' : undefined} onClick={updates.install} />
        )}
      </HStack>
      {u.busy && <Text type="supporting" display="block" id="prefs-update-busy">{u.busy}</Text>}
      <StatusLine id="prefs-update-action" text={u.action.text} tone={u.action.tone} />
      <CheckboxInput id="prefs-update-auto-check" label="Check for updates automatically"
        description="30 seconds after the app starts, then every 6 hours"
        value={u.autoCheck} isDisabled={u.autoDisabled} onChange={(on) => updates.setAuto('autoCheck', on)} />
      <CheckboxInput id="prefs-update-auto-install" label="Install updates automatically at the next start"
        description="downloads in the background and installs before Scranton starts next, never during a run"
        value={u.autoInstall} isDisabled={u.autoDisabled} onChange={(on) => updates.setAuto('autoInstall', on)} />
      {u.notes && (
        <VStack gap={1} id="prefs-update-notes-box">
          <Text type="label" id="prefs-update-notes-title">{u.notes.title}</Text>
          <Text as="div" display="block" id="prefs-update-notes" role="region" aria-labelledby="prefs-update-notes-title" tabIndex={0}
            style={{ whiteSpace: 'pre-wrap', maxHeight: '12rem', overflow: 'auto' }}>{u.notes.text}</Text>
        </VStack>
      )}
    </VStack>
  );
}

// the top bar's line once an update waits to install
export function UpdateReady({ updates }) {
  const u = useStore(updates);
  const r = u?.ready;
  if (!r) return null;
  return (
    <HStack gap={2} vAlign="center" id="update-ready" role="status">
      <Text type="supporting" maxLines={1} id="update-ready-text">{r.text}</Text>
      {r.busy && <Text type="supporting" color="secondary" id="update-ready-busy">{r.busy}</Text>}
      <Button id="update-ready-restart" label="Restart now" variant="ghost" size="sm" isDisabled={r.disabled}
        aria-describedby={r.busy ? 'update-ready-busy' : undefined} onClick={updates.install} />
    </HStack>
  );
}
