// The Settings drawer: appearance, notifications and what the New run form starts with, all kept on this computer
// and applied as they change, the phone relay, voice dictation and the desktop app's updates. Accounts and agents
// keep their own drawers; Settings opens them.
import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { RELAY_LOGOUT } from '/js/phone-relay.js';
import { useStore } from '../use-store.js';
import { UpdatesSection } from './updates.jsx';
import { VoiceSection } from './voice.jsx';

const SANDBOXES = [
  // the Selector shows its placeholder for an empty value; the stored default is no sandbox at all
  { value: 'project', label: "The project's configuration" },
  { value: 'scranton', label: 'Scranton sandbox' },
  { value: 'docker', label: 'Docker container' },
  { value: 'host', label: 'Trusted host' },
];

function Group({ id, title, children }) {
  return (
    <VStack gap={3} as="section" id={id} aria-label={title}>
      <Heading level={3}>{title}</Heading>
      {children}
    </VStack>
  );
}

function Relay({ relay, paired, controls }) {
  if (!relay && !paired) return null;
  return (
    <Group id="prefs-relay" title="Phone relay">
      {relay && (
        <VStack gap={2} id="prefs-relay-local">
          <Text type="supporting" display="block">
            To use this dashboard from your phone, start the relay in a terminal on this computer. This dashboard listens on port <Text type="code" id="prefs-relay-port">{relay.port}</Text>.
          </Text>
          {relay.attached ? (
            <VStack gap={2} id="prefs-relay-commands">
              <Text type="label">From a Scranton checkout</Text>
              <Code id="prefs-relay-checkout">{relay.commands.checkout}</Code>
              <Text type="label">Windows desktop app, in PowerShell from its install folder <Text type="supporting">by default <Code>$env:LOCALAPPDATA\Scranton</Code></Text></Text>
              <Code id="prefs-relay-windows">{relay.commands.windows}</Code>
              <Text type="supporting" display="block">
                Replace YOUR-PRIVATE-HOST with this computer's private HTTPS address, for example from Tailscale Serve. Then open that address on the phone and enter the pairing code the relay prints. Setup: docs/RELAY.md.
              </Text>
            </VStack>
          ) : (
            <Text type="supporting" display="block" id="prefs-relay-loopback">
              The relay reaches the dashboard at 127.0.0.1 only. Start this dashboard on 127.0.0.1, the default, and open it there to attach a relay.
            </Text>
          )}
          {!controls && relay.attached && (
            <Text type="supporting" display="block" id="prefs-relay-control">
              The relay needs a dashboard that controls runs: the desktop app or <Code>scranton visualize --control</Code>.
            </Text>
          )}
        </VStack>
      )}
      {paired && (
        <VStack gap={2} id="prefs-relay-phone">
          <Text type="supporting" display="block">This browser is a phone paired through the relay. It operates the dashboard on your computer.</Text>
          <form method="post" action={RELAY_LOGOUT}>
            <Button type="submit" label="Disconnect this phone" aria-describedby="prefs-relay-logout-hint" />
          </form>
          <Text type="supporting" display="block" id="prefs-relay-logout-hint">
            Signs this browser out of the relay. Connecting again needs the pairing code from the relay terminal.
          </Text>
        </VStack>
      )}
    </Group>
  );
}

// open: register(fn) hands the drawer's opener to the page; onClosed: where focus goes back to
export function SettingsDrawer({ settings, page, updates, voice, confirm, register, onClosed }) {
  const [isOpen, setOpen] = useState(false);
  const s = useStore(settings);
  const p = useStore(page);
  useEffect(() => register?.(() => {
    settings.reload();
    settings.checkPaired();
    updates.refresh();
    voice?.refresh();
    setOpen(true);
  }), [register, settings, updates, voice]);
  const change = (open) => {
    setOpen(open);
    if (open) return;
    voice?.stop();
    onClosed?.();
  };
  // one modal at a time: Settings steps aside for the drawer it opens
  const handOver = (open) => () => {
    change(false);
    open();
  };

  return (
    <Drawer isOpen={isOpen} onOpenChange={change} label="Settings" width={440} id="prefs-dialog">
      <Layout
        header={<DrawerHeader title="Settings" onOpenChange={change} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={6}>
              <Group title="Appearance">
                <VStack gap={1}>
                  <Text type="label">Density</Text>
                  <SegmentedControl label="Density" value={s.prefs.density} onChange={(density) => settings.savePrefs({ density })} id="prefs-density">
                    <SegmentedControlItem value="compact" label="Compact" />
                    <SegmentedControlItem value="comfortable" label="Comfortable" />
                    <SegmentedControlItem value="airy" label="Airy" />
                  </SegmentedControl>
                </VStack>
                <VStack gap={1}>
                  <Text type="label">Animations</Text>
                  <SegmentedControl label="Animations" value={s.prefs.motion} onChange={(motion) => settings.savePrefs({ motion })} id="prefs-motion">
                    <SegmentedControlItem value="off" label="Off" />
                    <SegmentedControlItem value="subtle" label="Subtle" />
                    <SegmentedControlItem value="lively" label="Lively" />
                  </SegmentedControl>
                  <Text type="supporting" display="block">
                    Subtle keeps cross-fades and drops entrances, count-ups and moving cards. Your system's reduced-motion setting always wins.
                  </Text>
                </VStack>
                <CheckboxInput id="prefs-color" label="Status colors" value={s.prefs.color} onChange={(color) => settings.savePrefs({ color })}
                  description="a tone each for passed, failed, waiting on you and running; off is black and white" />
              </Group>
              <Divider />
              <Group title="Notifications">
                <CheckboxInput id="prefs-notify" label="Desktop notifications" description={p.notify.hint}
                  value={p.notify.on} isDisabled={!p.notify.available} onChange={page.toggleNotify} />
              </Group>
              <Divider />
              <Group title="Defaults for new runs">
                <Text type="supporting" display="block">What the New run form starts with. Every run can still change it.</Text>
                <TextInput id="prefs-parallel" label="Parallel milestones" value={s.parallel} onChange={settings.setParallel}
                  inputMode="numeric" autoComplete="off"
                  status={s.parallelBad ? { type: 'error', message: s.parallelHint } : undefined}
                  description={s.parallelBad ? undefined : s.parallelHint} />
                <Selector id="prefs-sandbox" label="Sandbox" options={SANDBOXES} value={s.sandbox || 'project'}
                  onChange={(v) => settings.setSandbox(v === 'project' ? '' : v ?? '')}
                  description="A trusted host still asks for your acknowledgement on every run." />
                <VStack gap={1} hAlign="start">
                  <Text type="label">Workflow</Text>
                  <Text type="supporting" display="block" id="prefs-workflow-note" tabIndex={-1}>
                    {s.workflowRemembered
                      ? 'New run starts with the gate stages you used last.'
                      : "New run starts with the stages of the project's configuration. The stages you pick for a run are remembered here."}
                  </Text>
                  {s.workflowRemembered && (
                    <Button id="prefs-workflow-reset" size="sm" label="Forget the remembered stages" onClick={() => {
                      settings.forgetWorkflow();
                      document.getElementById('prefs-workflow-note')?.focus();
                    }} />
                  )}
                </VStack>
              </Group>
              <Relay relay={s.relay} paired={s.paired} controls={p.controls} />
              <Divider />
              <Group title="Accounts and agents">
                {p.accounts || p.agents ? (
                  <HStack gap={2} wrap="wrap">
                    {p.accounts && <Button id="prefs-accounts" label="Accounts and API keys" aria-haspopup="dialog" onClick={handOver(page.openAccounts)} />}
                    {p.agents && <Button id="prefs-agents" label="Agents and prompts" aria-haspopup="dialog" onClick={handOver(page.openAgents)} />}
                  </HStack>
                ) : (
                  <Text type="supporting" display="block" id="prefs-links-note">
                    Accounts and agents can be changed where this page controls runs: the desktop app or the app server.
                  </Text>
                )}
              </Group>
              {voice && (
                <>
                  <Divider />
                  <Group title="Voice"><VoiceSection store={voice} confirm={confirm} /></Group>
                </>
              )}
              <Divider />
              <Group id="prefs-updates" title="Updates"><UpdatesSection updates={updates} /></Group>
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="between" vAlign="center">
              <Text type="supporting">Saved on this computer as you change them</Text>
              <Button label="Close" onClick={() => change(false)} />
            </HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}
