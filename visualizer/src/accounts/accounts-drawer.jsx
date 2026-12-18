// The Accounts drawer (.enma/auth-contract.md): one row per provider with its sign-in, key and removal, the sign-in
// in progress, an API key form and a custom provider form. Rendered from accounts-store.js; the store says where
// focus goes, this view finds the element.
import { useEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { ProviderModels } from './provider-models.jsx';
import { Code } from '@astryxdesign/core/Code';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { shortcut } from '/js/platform.js';
import { KEY_MAX, LOGIN_INPUT_MAX, LABEL_MAX, URL_MAX, MODELS_MAX, parseModelIds } from '/js/accounts.js';
import { DrawerShell, focusField } from '../shared/drawer-shell.jsx';
import { FilterField } from '../shared/filter-field.jsx';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

const COPIED_MS = 2500;
const DOT = { on: 'success', loud: 'error' };
const invalid = (bad, message) => bad ? { type: 'error', message } : undefined;
const escapeTo = close => event => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  close();
};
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
  if (to === 'first-row') return [...(byId('accounts-list')?.querySelectorAll('summary, button') ?? [])]
    .find(el => usable(el) && (!el.closest('details:not([open])') || el.matches('summary'))) ?? closeButton();
  if (to === 'provider-models') return byId('provider-model-list')?.querySelector('input') ?? control('provider-manual');
  if (to === 'login-title-if-lost') return document.activeElement === document.body || !document.activeElement?.isConnected ? byId('login-title') : null;
  const ids = { 'code-input': 'login-code-input', dismiss: 'login-dismiss', 'provider-baseUrl': 'provider-url', 'provider-models-manual': 'provider-manual' };
  const el = control(ids[to] ?? to);
  return usable(el) || el?.id === 'login-title' || el?.id === 'accounts-status' ? el : (to === 'provider-add' || to === 'key-other' ? closeButton() : el);
}

function AccountRow({ r, store, children }) {
  const hasMore = Boolean(r.again || r.signOut || r.unkey || r.remove);
  const key = r.key && (
    <Button size="sm" variant={r.key.primary ? 'primary' : 'secondary'} data-action="key" label={r.key.label}
      aria-label={`${r.key.label} for ${r.label}`} aria-controls={r.key.open ? 'key-panel' : undefined}
      aria-expanded={r.key.open} isDisabled={r.key.disabled} onClick={() => store.toggleKey(r.id)} />
  );
  return (
    <VStack as="li" gap={2} className="sheet-row" data-row={r.id} data-status={r.status} data-active={r.key?.open || undefined}>
      <HStack className="sheet-row-head" gap={3} vAlign="start" hAlign="between" wrap="wrap">
        <VStack gap={1}>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <strong>{r.label}</strong>
            <HStack gap={1} vAlign="center">
              <StatusDot variant={DOT[r.state.tone] ?? 'neutral'} label={r.state.text} />
              <Text type="supporting" data-tone={r.state.tone || undefined}>{r.state.text}</Text>
            </HStack>
            {r.kind && <Token size="sm" label={r.kind} />}
            {r.custom && <Token size="sm" label="Custom" />}
          </HStack>
          {r.detail && <Text type="supporting" display="block" data-part="detail">{r.detail}</Text>}
        </VStack>
        <HStack gap={2} vAlign="center" wrap="wrap" className="sheet-row-actions">
          {r.signIn && <Button size="sm" variant="primary" data-action="signin" label={r.signIn.label} aria-label={`${r.signIn.label} to ${r.label}`}
            isDisabled={r.signIn.disabled} onClick={() => store.signIn(r.id)} />}
          {!hasMore && key}
        </HStack>
      </HStack>
      {hasMore && (
        <details className="account-actions">
          <summary aria-label={`Manage ${r.label}`}>Manage</summary>
          <HStack gap={2} wrap="wrap">
            {key}
            {r.again && <Button size="sm" variant="ghost" data-action="again" label="Sign in again" aria-label={`Sign in again to ${r.label}`} isDisabled={r.again.disabled} onClick={() => store.signIn(r.id)} />}
            {r.signOut && <Button size="sm" data-action="signout" label="Sign out" aria-label={`Sign out of ${r.label}`} isDisabled={r.signOut.disabled} onClick={() => store.signOut(r.id)} />}
            {r.unkey && <Button size="sm" data-action="unkey" label="Remove key" aria-label={`Remove the ${r.label} API key`} isDisabled={r.unkey.disabled} onClick={() => store.removeKey(r.id)} />}
            {r.remove && <Button size="sm" data-action="remove" label="Remove provider" aria-label={`Remove provider ${r.label}`} isDisabled={r.remove.disabled} onClick={() => store.removeProvider(r.id)} />}
          </HStack>
        </details>
      )}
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
      if (!url.current?.isConnected) return;
      setCopied('Copied');
    } catch {
      if (!url.current?.isConnected) return;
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
    <VStack gap={3} as="section" className="sheet-section" id="login-panel" aria-labelledby="login-title" data-tone={l.tone || undefined}>
      <HStack gap={2} vAlign="center">
        <StatusDot variant={l.tone === 'error' ? 'error' : l.tone === 'done' ? 'success' : 'accent'} label={l.title} isPulsing={l.tone === 'busy'} />
        <h3 id="login-title" tabIndex={-1}>{l.title}</h3>
      </HStack>
      <StatusLine id="login-progress" text={l.text} tone={l.tone === 'error' ? 'error' : ''} />
      {l.url && (
        <VStack gap={1} id="login-url-row">
          <Text type="label" id="login-url-label">Sign-in address</Text>
          <Text type="supporting" display="block">The server opened it in your browser. If nothing opened, open it again or copy it into a browser on this computer.</Text>
          <Code id="login-url" ref={url} tabIndex={0} aria-labelledby="login-url-label" className="login-url">{l.url}</Code>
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
            <HStack gap={2} vAlign="end" wrap="wrap">
              <TextInput id="login-code-input" type="password" maxLength={LOGIN_INPUT_MAX} label={l.code.label} description={l.code.hint} value={l.code.value} onChange={store.setCode}
                isDisabled={l.code.disabled} autoComplete="off" autoCapitalize="off" spellCheck={false}
                status={invalid(l.code.invalid, l.code.note.text)} aria-describedby="login-code-error" />
              <Button id="login-code-submit" type="submit" variant="primary" label="Submit" isDisabled={l.code.disabled} />
            </HStack>
            {l.code.invalid ? <Text id="login-code-error" hidden>{l.code.note.text}</Text>
              : <StatusLine id="login-code-error" text={l.code.note.text} tone={l.code.note.tone} live={false} />}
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
    <form id="key-panel" noValidate onKeyDown={escapeTo(store.closeKey)} aria-labelledby="key-title" onSubmit={(ev) => { ev.preventDefault(); store.submitKey(); }}>
      <VStack gap={3}>
        <h4 id="key-title">{k.title}</h4>
        {k.options && (
          <VStack gap={1} id="key-provider-row">
            <Selector id="key-provider" label="Provider" options={k.options} value={k.provider || null} placeholder={k.options.length ? 'Pick a provider' : 'No other provider'}
              isDisabled={!k.options.length || k.disabled} onChange={(v) => store.setKeyProvider(v ?? '')}
              status={invalid(k.invalid === 'provider', k.note.text)} />
            {k.pickerStatus && <Text type="supporting" display="block" id="key-provider-status">{k.pickerStatus}</Text>}
          </VStack>
        )}
        {k.hint && <Text type="supporting" display="block" id="key-note">{k.hint}</Text>}
        <TextInput id="key-input" type="password" label="API key" description="never shown again once saved" value={k.value} onChange={store.setKey}
          isDisabled={k.disabled} maxLength={KEY_MAX} autoComplete="off" autoCapitalize="off" spellCheck={false}
          status={invalid(k.invalid === 'key', k.note.text)} aria-describedby="key-error" />
        {!k.invalid && <StatusLine id="key-error" text={k.note.text} tone={k.note.tone} />}
      </VStack>
    </form>
  );
}

function ProviderForm({ p, store }) {
  const f = p.fields;
  const field = (name, props) => ({
    value: f[name], onChange: (v) => store.setProviderField(name, v), isDisabled: p.disabled, autoComplete: 'off', spellCheck: false,
    status: invalid(p.invalid === name, p.error), ...props,
  });
  return (
    <form id="provider-panel" noValidate onKeyDown={escapeTo(store.closeProvider)} aria-labelledby="provider-title" onSubmit={(ev) => { ev.preventDefault(); store.submitProvider(); }}>
      <VStack gap={3}>
        <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
          <h4 id="provider-title">Add custom provider</h4>
          <Button id="provider-preset" size="sm" label="abliteration.ai preset" isDisabled={p.disabled} onClick={store.preset} />
        </HStack>
        <Text type="supporting" display="block">
          Choose an OpenAI or Anthropic compatible API. Fetching models sends your key to the address below.
          Saving adds the selected models to Scranton's provider configuration.
        </Text>
        <HStack gap={2} wrap="wrap" className="provider-fields">
          <TextInput id="provider-label" label="Name" {...field('label', { maxLength: LABEL_MAX })} />
          <TextInput id="provider-id" label="ID" description="Start with a letter. Use 2–32 lowercase letters, digits or dashes."
            {...field('id', { autoCapitalize: 'off', maxLength: 32 })} />
        </HStack>
        <TextInput id="provider-url" label="Base URL" description="Use HTTPS. Local servers can use HTTP on loopback."
          placeholder="https://api.example.com/v1" {...field('baseUrl', { inputMode: 'url', autoCapitalize: 'off', maxLength: URL_MAX })} />
        <Selector id="provider-api" label="API type" options={p.apiTypes.map((t) => ({ value: t.id, label: t.label }))} value={f.api}
          isDisabled={p.disabled} onChange={(v) => v && store.setProviderField('api', v)} />
        <TextInput id="provider-key" type="password" label="API key" description="never shown again once saved" {...field('key', { autoCapitalize: 'off', maxLength: KEY_MAX })} />
        <VStack gap={2}>
          <HStack gap={2} hAlign="between" vAlign="center">
            <Text type="label">Models</Text>
            <Button id="provider-fetch" size="sm" label="Fetch models" aria-describedby="provider-fetch-status" isDisabled={p.disabled} onClick={store.fetchModels} />
          </HStack>
          <StatusLine id="provider-fetch-status" text={p.fetchNote.text} tone={p.fetchNote.tone} />
          {p.found && <ProviderModels p={p} store={store} />}
          <TextInput id="provider-manual" label={p.found ? 'More model ids' : 'Model ids'} description="Separate model IDs with commas" placeholder="model-a, model-b"
            {...field('manual', { autoCapitalize: 'off' })} />
        </VStack>
        {p.error && !p.invalid && <Text as="p" display="block" id="provider-error" role="alert">{p.error}</Text>}
        <StatusLine id="provider-status" text={p.saveNote.text} tone={p.saveNote.tone} />
      </VStack>
    </form>
  );
}

function AccountsFooter({ s, store }) {
  const close = s.key ? store.closeKey : s.provider ? store.closeProvider : store.close;
  const form = s.key ? 'key' : s.provider ? 'provider' : null;
  const count = s.provider ? new Set([...s.provider.checked, ...parseModelIds(s.provider.fields.manual)]).size : null;
  const signedIn = s.rows?.filter(r => r.status === 'signed_in').length ?? 0;
  const hint = count != null ? `${count} / ${MODELS_MAX} models selected` : s.foot || (s.rows ? `${signedIn} of ${s.rows.length} signed in` : '');
  return (
    <VStack gap={2} className="sheet-status" onKeyDown={form ? escapeTo(close) : undefined}>
      {s.error && <Text id="accounts-error" role="alert" display="block">{s.error}</Text>}
      <HStack gap={2} vAlign="center" hAlign="between" wrap="wrap">
        <VStack gap={0} className="sheet-status-copy">
          <Text type="supporting" id="accounts-foot">{!s.status && hint}</Text>
          <Text type="supporting" id="accounts-status" role="status" tabIndex={-1}>{s.status}</Text>
        </VStack>
        <HStack gap={2} vAlign="center" hAlign="end" wrap="wrap">
          {form ? (
            <>
              <Button id={form + '-cancel'} size="sm" label="Cancel" isDisabled={s.busy} onClick={close} />
              <Button id={form + '-submit'} size="sm" type="submit" form={form + '-panel'} variant="primary"
                label={s.key ? 'Save key' : 'Save provider'} isDisabled={s.busy} />
            </>
          ) : <Button label="Close" size="sm" data-close onClick={store.close} />}
        </HStack>
      </HStack>
    </VStack>
  );
}

export function AccountsDrawer({ store }) {
  const s = useStore(store);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!s.open) setQuery('');
    if (!s.open || !s.focus.to) return;
    const frame = requestAnimationFrame(() => {
      const field = focusTarget(s.focus.to);
      if (field) focusField(field, byId('accounts-status'));
    });
    return () => cancelAnimationFrame(frame);
  }, [s.open, s.focus.seq]);

  // A new code field may take focus from the login panel, never from a
  // separate provider or key form the operator is working in.
  const session = s.login?.code ? s.login.id : null;
  useEffect(() => {
    if (!s.open || !session) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === document.body || byId('login-panel')?.contains(active)) focusField(control('login-code-input'), byId('login-title'));
    });
    return () => cancelAnimationFrame(frame);
  }, [session, s.open]);

  const filter = query.trim().toLowerCase();
  const rows = s.rows?.filter(r => r.key?.open || !filter || [r.label, r.id, r.state.text, r.kind, r.detail, r.custom ? 'custom' : '']
    .some(field => field?.toLowerCase().includes(filter)));
  return (
    <DrawerShell id="accounts-dialog" label="Accounts" open={s.open} onClose={store.close}
      icon="M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 1 1 0-13ZM8 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm-4 9a4 4 0 0 1 8 0"
      footer={<AccountsFooter s={s} store={store} />}>
      {s.login && <Login key={s.login.id} l={s.login} store={store} />}
      <HStack gap={2} wrap="wrap" vAlign="center" className="sheet-list-bar" id="accounts-add">
        <FilterField id="account-filter" placeholder="Find an account" label="Filter accounts" value={query} onChange={setQuery} />
        {s.add && (
          <>
            <Button id="key-other" size="sm" label="Add API key" aria-label="Add API key for another provider"
              aria-expanded={s.add.keyOther} isDisabled={s.add.disabled} onClick={() => store.toggleKey(null)} />
            <Button id="provider-add" size="sm" label="Add provider" aria-label="Add custom provider"
              aria-expanded={s.add.provider} isDisabled={s.add.disabled} onClick={() => store.toggleProvider()} />
          </>
        )}
      </HStack>
      {s.providerError && (
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Text type="supporting" role="alert">{s.providerError}</Text>
          <Button size="sm" label="Retry providers" isDisabled={s.providersLoading} onClick={store.reloadProviders} />
        </HStack>
      )}
      {s.key?.for === null && <KeyForm k={s.key} store={store} />}
      {s.provider && <ProviderForm p={s.provider} store={store} />}
      {rows ? (
        <VStack gap={0} as="ul" id="accounts-list" className="sheet-list" aria-label="Model provider accounts">
          {rows.map(r => (
            <AccountRow r={r} store={store} key={r.id}>
              {s.key?.for === r.id && <KeyForm k={s.key} store={store} />}
            </AccountRow>
          ))}
        </VStack>
      ) : <Text type="supporting" display="block" id="accounts-empty">{s.empty}</Text>}
      {filter && rows?.length === 0 && <Text role="status" type="supporting">No matching accounts.</Text>}
      <Text type="supporting" display="block">Sign-ins and API keys are stored with Scranton's credentials on this computer. Saved secrets stay hidden.</Text>
      <Collapsible trigger={<Text type="supporting">Supported accounts and providers</Text>} defaultIsOpen={false}>
        <Text type="supporting" display="block">
          Use a Claude Pro or Max subscription, ChatGPT, Google Antigravity, Gemini with an API key, or a compatible custom provider.
        </Text>
      </Collapsible>
    </DrawerShell>
  );
}
