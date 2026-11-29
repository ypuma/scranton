// The Accounts drawer (.enma/auth-contract.md): one row per provider with its sign-in, key and removal, the sign-in
// in progress, an API key form and a custom provider form. Rendered from accounts-store.js; the store says where
// focus goes, this view finds the element.
import { useEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Code } from '@astryxdesign/core/Code';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Selector } from '@astryxdesign/core/Selector';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { shortcut } from '/js/platform.js';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const COPIED_MS = 2500;
const DOT = { on: 'success', loud: 'error' };
const ERROR = { color: 'var(--color-text-error)' };
const byId = (id) => document.getElementById(id);
const control = (id) => {
  const el = byId(id);
  return el?.matches('input, textarea, button, select, h3, code') ? el : el?.querySelector('input, textarea, button') ?? el;
};
const usable = (el) => el && el.isConnected && !el.closest('[hidden]') && el.getAttribute('aria-disabled') !== 'true' && !el.disabled;
const rowButton = (id, action) => document.querySelector(`[data-row="${CSS.escape(id)}"] [data-action="${action}"]`);
const closeButton = () => document.querySelector('#accounts-dialog [data-close]');

// a focus request of the store -> the element it means, or the drawer's Close button when that is gone
function focusTarget(to) {
  if (!to) return null;
  const [kind, id, what] = to.split(':');
  if (kind === 'row') {
    const pick = {
      signin: [rowButton(id, 'again'), rowButton(id, 'signin')],
      key: [rowButton(id, 'key')],
      'key-or-status': [rowButton(id, 'key'), byId('accounts-status')],
      'remove-or-status': [rowButton(id, 'remove'), byId('accounts-status')],
    }[what] ?? [];
    return pick.find(usable) ?? closeButton();
  }
  if (to === 'first-row') return [...(byId('accounts-list')?.querySelectorAll('button') ?? [])].find(usable) ?? closeButton();
  if (to === 'provider-models') return byId('provider-model-list')?.querySelector('input') ?? control('provider-manual');
  if (to === 'login-title-if-lost') return document.activeElement === document.body || !document.activeElement?.isConnected ? byId('login-title') : null;
  const ids = { 'provider-baseUrl': 'provider-url', 'provider-models-manual': 'provider-manual' };
  const el = control(ids[to] ?? to);
  return usable(el) || el?.id === 'login-title' || el?.id === 'accounts-status' ? el : (to === 'provider-add' || to === 'key-other' ? closeButton() : el);
}

function AccountRow({ r, store, children }) {
  return (
    <VStack gap={2} as="li" data-row={r.id} data-status={r.status}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text weight="semibold">{r.label}</Text>
        <HStack gap={1} vAlign="center">
          <StatusDot variant={DOT[r.state.tone] ?? 'neutral'} label={r.state.text} />
          <Text type="supporting" data-tone={r.state.tone || undefined}>{r.state.text}</Text>
        </HStack>
        {r.kind && <Token size="sm" label={r.kind} />}
        {r.custom && <Token size="sm" label="Custom" />}
      </HStack>
      {r.detail && <Text type="supporting" display="block">{r.detail}</Text>}
      <HStack gap={2} wrap="wrap">
        {r.signIn && <Button size="sm" variant="primary" data-action="signin" label={r.signIn.label} aria-label={`${r.signIn.label} to ${r.label}`} isDisabled={r.signIn.disabled} onClick={() => store.signIn(r.id)} />}
        {r.key && (
          <Button size="sm" variant={r.key.primary ? 'primary' : 'secondary'} data-action="key" label={r.key.label} aria-label={`${r.key.label} for ${r.label}`}
            aria-controls="key-panel" aria-expanded={r.key.open} isDisabled={r.key.disabled} onClick={() => store.toggleKey(r.id)} />
        )}
        {/* the same sign-in, quiet: the row still reads as signed in */}
        {r.again && <Button size="sm" variant="ghost" data-action="again" label="Sign in again" aria-label={`Sign in again to ${r.label}`} isDisabled={r.again.disabled} onClick={() => store.signIn(r.id)} />}
        {r.signOut && <Button size="sm" data-action="signout" label="Sign out" aria-label={`Sign out of ${r.label}`} isDisabled={r.signOut.disabled} onClick={() => store.signOut(r.id)} />}
        {r.unkey && <Button size="sm" data-action="unkey" label="Remove key" aria-label={`Remove the ${r.label} API key`} isDisabled={r.unkey.disabled} onClick={() => store.removeKey(r.id)} />}
        {r.remove && <Button size="sm" data-action="remove" label="Remove provider" aria-label={`Remove provider ${r.label}`} isDisabled={r.remove.disabled} onClick={() => store.removeProvider(r.id)} />}
      </HStack>
      {r.guidance && (
        <Collapsible trigger={<Text type="supporting">Usage and model availability</Text>} defaultIsOpen={false}>
          <Text type="supporting" display="block">{r.guidance}</Text>
        </Collapsible>
      )}
      {children}
    </VStack>
  );
}

function Login({ l, store }) {
  const [copied, setCopied] = useState('');
  const timer = useRef(0);
  const url = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(l.url);
      setCopied('Copied');
    } catch {
      // clipboard blocked: select the address so the copy shortcut copies it
      const range = document.createRange();
      range.selectNodeContents(url.current);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      setCopied(`Selected - press ${shortcut('C')} to copy`);
    }
    timer.current = setTimeout(() => setCopied(''), COPIED_MS);
  };
  return (
    <VStack gap={3} as="section" id="login-panel" aria-labelledby="login-title" data-tone={l.tone || undefined}>
      <HStack gap={2} vAlign="center">
        <StatusDot variant={l.tone === 'error' ? 'error' : l.tone === 'done' ? 'success' : 'accent'} label={l.title} isPulsing={l.tone === 'busy'} />
        <Heading level={3}><span id="login-title" tabIndex={-1}>{l.title}</span></Heading>
      </HStack>
      <StatusLine id="login-progress" text={l.text} tone={l.tone === 'error' ? 'error' : ''} />
      {l.url && (
        <VStack gap={1} id="login-url-row">
          <Text type="label" id="login-url-label">Sign-in address</Text>
          <Text type="supporting" display="block">The server opened it in your browser. If nothing opened, open it again or copy it into a browser on this computer.</Text>
          <Code id="login-url" ref={url} tabIndex={0} aria-labelledby="login-url-label" style={{ overflowWrap: 'anywhere', userSelect: 'all' }}>{l.url}</Code>
          <HStack gap={2}>
            {l.reopen && <Button id="login-reopen" size="sm" label="Open again" aria-disabled={l.reopen.cooling} aria-describedby="login-reopen-status" onClick={store.reopen} />}
            <Button id="login-copy" size="sm" label="Copy" onClick={copy} />
          </HStack>
          <StatusLine id="login-reopen-status" text={l.reopen?.note.text ?? ''} tone={l.reopen?.note.tone ?? ''} />
          <StatusLine id="login-copy-status" text={copied} />
        </VStack>
      )}
      {l.device && <Text type="code" display="block" id="login-device">{l.device}</Text>}
      {l.code && (
        <form id="login-code" noValidate onSubmit={(ev) => { ev.preventDefault(); store.submitCode(); }}>
          <VStack gap={1}>
            <HStack gap={2} vAlign="end">
              <TextInput id="login-code-input" label={l.code.label} description={l.code.hint} value={l.code.value} onChange={store.setCode}
                isDisabled={l.code.disabled} autoComplete="off" autoCapitalize="off" hasSpellCheck={false} containerStyle={{ flex: 1, minWidth: 0 }}
                status={l.code.invalid ? { type: 'error' } : undefined} aria-describedby="login-code-error" />
              <Button id="login-code-submit" type="submit" variant="primary" label="Submit" isDisabled={l.code.disabled} />
            </HStack>
            <StatusLine id="login-code-error" text={l.code.note.text} tone={l.code.note.tone} live={false} />
          </VStack>
        </form>
      )}
      <HStack gap={2}>
        {l.cancel && <Button id="login-cancel" label="Cancel sign-in" isDisabled={l.cancel.disabled} onClick={store.cancelLogin} />}
        {l.finished && <Button id="login-dismiss" label="Done" onClick={store.dismiss} />}
      </HStack>
    </VStack>
  );
}

function KeyForm({ k, store }) {
  return (
    <form id="key-panel" noValidate aria-labelledby="key-title" onSubmit={(ev) => { ev.preventDefault(); store.submitKey(); }}>
      <VStack gap={3}>
        <Heading level={4}><span id="key-title">{k.title}</span></Heading>
        {k.options && (
          <VStack gap={1} id="key-provider-row">
            <Selector id="key-provider" label="Provider" options={k.options} value={k.provider || null} placeholder={k.options.length ? 'Pick a provider' : 'No other provider'}
              isDisabled={!k.options.length || k.disabled} onChange={(v) => store.setKeyProvider(v ?? '')}
              status={k.invalid === 'provider' ? { type: 'error' } : undefined} />
            {k.pickerStatus && <Text type="supporting" display="block" id="key-provider-status">{k.pickerStatus}</Text>}
          </VStack>
        )}
        {k.hint && <Text type="supporting" display="block" id="key-note">{k.hint}</Text>}
        <TextInput id="key-input" type="password" label="API key" description="never shown again once saved" value={k.value} onChange={store.setKey}
          isDisabled={k.disabled} autoComplete="off" autoCapitalize="off" hasSpellCheck={false}
          status={k.invalid === 'key' ? { type: 'error' } : undefined} aria-describedby="key-error" />
        <StatusLine id="key-error" text={k.note.text} tone={k.note.tone} />
        <HStack gap={2} hAlign="end">
          <Button id="key-cancel" size="sm" label="Cancel" isDisabled={k.disabled} onClick={store.closeKey} />
          <Button id="key-submit" size="sm" type="submit" variant="primary" label="Save key" isDisabled={k.disabled} />
        </HStack>
      </VStack>
    </form>
  );
}

function ProviderForm({ p, store }) {
  const f = p.fields;
  const field = (name, props) => ({
    value: f[name], onChange: (v) => store.setProviderField(name, v), isDisabled: p.disabled, autoComplete: 'off', hasSpellCheck: false,
    status: p.invalid === name ? { type: 'error' } : undefined, ...props,
  });
  return (
    <form id="provider-panel" noValidate aria-labelledby="provider-title" onSubmit={(ev) => { ev.preventDefault(); store.submitProvider(); }}>
      <VStack gap={3}>
        <HStack gap={2} hAlign="between" vAlign="center">
          <Heading level={4}><span id="provider-title">Add custom provider</span></Heading>
          <Button id="provider-preset" size="sm" label="abliteration.ai preset" isDisabled={p.disabled} onClick={store.preset} />
        </HStack>
        <Text type="supporting" display="block">
          A server that speaks the OpenAI or Anthropic API. Scranton adds it to Scranton's provider configuration and keeps the key with Scranton's credentials on this computer, never in that configuration.
        </Text>
        <HStack gap={2} wrap="wrap">
          <TextInput id="provider-label" label="Name" {...field('label', { containerStyle: { flex: '1 1 10rem' } })} />
          <TextInput id="provider-id" label="Id" description="Starts with a letter, 2-32 characters: a-z, 0-9, -." {...field('id', { autoCapitalize: 'off', containerStyle: { flex: '1 1 10rem' } })} />
        </HStack>
        <TextInput id="provider-url" label="Base URL" description="https:// required; http:// only for localhost, 127.0.0.1 or [::1]."
          placeholder="https://api.example.com/v1" {...field('baseUrl', { inputMode: 'url', autoCapitalize: 'off' })} />
        <Selector id="provider-api" label="API type" options={p.apiTypes.map((t) => ({ value: t.id, label: t.label }))} value={f.api}
          isDisabled={p.disabled} onChange={(v) => v && store.setProviderField('api', v)} />
        <TextInput id="provider-key" type="password" label="API key" description="never shown again once saved" {...field('key', { autoCapitalize: 'off' })} />
        <VStack gap={2}>
          <HStack gap={2} hAlign="between" vAlign="center">
            <Text type="label">Models</Text>
            <Button id="provider-fetch" size="sm" label="Fetch models" aria-describedby="provider-fetch-status" isDisabled={p.disabled} onClick={store.fetchModels} />
          </HStack>
          <StatusLine id="provider-fetch-status" text={p.fetchNote.text} tone={p.fetchNote.tone} />
          {p.found && (
            <VStack gap={1} as="fieldset" id="provider-models" aria-label="Models the agents may use">
              <VStack gap={1} as="ul" id="provider-model-list">
                {p.discovered.map((m) => (
                  <li key={m.id}>
                    <CheckboxInput label={m.id} description={m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k context` : undefined}
                      value={p.checked.includes(m.id)} isDisabled={p.disabled} htmlName="provider-model"
                      onChange={(on) => store.setChecked(on ? [...p.checked, m.id] : p.checked.filter((x) => x !== m.id))} />
                  </li>
                ))}
              </VStack>
              <HStack><Button id="provider-all" size="sm" variant="ghost" label={p.all ? 'Clear all' : 'Select all'} isDisabled={p.disabled} onClick={store.toggleAll} /></HStack>
            </VStack>
          )}
          <TextInput id="provider-manual" label={p.found ? 'More model ids' : 'Model ids'} description="comma separated" placeholder="model-a, model-b"
            {...field('manual', { autoCapitalize: 'off' })} />
        </VStack>
        {p.error && <Text as="p" display="block" id="provider-error" role="alert" style={ERROR}>{p.error}</Text>}
        <HStack gap={2} hAlign="end" vAlign="center">
          <StatusLine id="provider-status" text={p.saveNote.text} tone={p.saveNote.tone} />
          <Button id="provider-cancel" size="sm" label="Cancel" isDisabled={p.disabled} onClick={store.closeProvider} />
          <Button id="provider-submit" size="sm" type="submit" variant="primary" label="Save provider" isDisabled={p.disabled} />
        </HStack>
      </VStack>
    </form>
  );
}

export function AccountsDrawer({ store }) {
  const s = useStore(store);
  const hadCode = useRef(false);
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    requestAnimationFrame(() => focusTarget(s.focus.to)?.focus());
  }, [s.open, s.focus.seq]);
  // the code field appears while the human waits in the sign-in panel: it takes focus, never from elsewhere
  useEffect(() => {
    const has = Boolean(s.login?.code);
    if (has && !hadCode.current && s.open) {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active === document.body || byId('login-panel')?.contains(active)) control('login-code-input')?.focus();
      });
    }
    hadCode.current = has;
  }, [s.login?.code, s.open]);
  const k = s.key;
  return (
    <Drawer isOpen={s.open} onOpenChange={(open) => { if (!open) store.close(); }} label="Accounts" width={480} id="accounts-dialog">
      <Layout
        header={<DrawerHeader title="Accounts" onOpenChange={(open) => { if (!open) store.close(); }} hasDivider />}
        content={(
          <LayoutContent padding={4}>
            <VStack gap={4}>
              <Text type="supporting" display="block">Everything is stored with Scranton's credentials on this computer; this page never shows a stored sign-in or key.</Text>
              <Collapsible trigger={<Text type="supporting">Supported accounts and providers</Text>} defaultIsOpen={false}>
                <Text type="supporting" display="block">
                  Sign in with your Claude Pro/Max or ChatGPT subscription or your Google account (Google Antigravity), or add API keys for Gemini, other providers and your own OpenAI- or Anthropic-compatible servers.
                </Text>
              </Collapsible>
              {s.error && <Text as="p" display="block" id="accounts-error" role="alert" style={ERROR}>{s.error}</Text>}
              <Text as="p" display="block" id="accounts-status" role="status" aria-live="polite" tabIndex={-1}>{s.status}</Text>
              {s.rows ? (
                <VStack gap={4} as="ul" id="accounts-list" aria-label="Model provider accounts">
                  {s.rows.map((r, i) => (
                    <VStack gap={4} key={r.id}>
                      {i > 0 && <Divider />}
                      <AccountRow r={r} store={store}>{k && k.for === r.id && <KeyForm k={k} store={store} />}</AccountRow>
                    </VStack>
                  ))}
                </VStack>
              ) : <Text type="supporting" display="block" id="accounts-empty">{s.empty}</Text>}
              {s.login && <Login l={s.login} store={store} />}
              {s.add && (
                <HStack gap={2} wrap="wrap" id="accounts-add">
                  <Button id="key-other" size="sm" label="Add API key for another provider" aria-controls="key-panel" aria-expanded={s.add.keyOther}
                    isDisabled={s.add.disabled} onClick={() => store.toggleKey(null)} />
                  <Button id="provider-add" size="sm" label="Add custom provider" aria-controls="provider-panel" aria-expanded={s.add.provider}
                    isDisabled={s.add.disabled} onClick={store.toggleProvider} />
                </HStack>
              )}
              {k && k.for === null && <KeyForm k={k} store={store} />}
              {s.provider && <ProviderForm p={s.provider} store={store} />}
            </VStack>
          </LayoutContent>
        )}
        footer={(
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} hAlign="between" vAlign="center">
              <Text type="supporting" id="accounts-foot">{s.foot}</Text>
              <Button label="Close" data-close onClick={() => store.close()} />
            </HStack>
          </LayoutFooter>
        )}
      />
    </Drawer>
  );
}
