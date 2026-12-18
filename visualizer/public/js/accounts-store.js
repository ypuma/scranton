// Sign-in, API keys and custom providers (.enma/auth-contract.md) without the DOM: what the Accounts drawer and the
// top-bar button show, polled from /api/auth while it matters. The server opens the sign-in page itself; the drawer
// shows its address and can only ask the server to open it again. A typed key lives in its field until it is sent,
// never anywhere else. The island in visualizer/src/accounts/ renders it and carries out focus requests.
import {
  AUTH_POLL_MS, REOPEN_MS, LOGIN_INPUT_MAX, KEY_MAX, LABEL_MAX, URL_MAX, API_TYPES, ABLITERATION_PRESET, ANTIGRAVITY, ANTIGRAVITY_NOTE, ANTIGRAVITY_SCOPE,
  parseAuth, loginActive, shouldPoll, nextLogin, loginView, accountView, accountsSummary, signOutConfirm, buildLoginInput, buildReopen,
  removeKeyConfirm, removeProviderConfirm, buildKey, keyNote, scrubSecret, parseProviders, otherKeyProviders, slugify,
  buildDiscover, parseDiscovered, buildProvider, providerErrorField,
} from './accounts.js';
import { latestRead } from './latest-read.js';
import { getJson } from './request.js';
export { getJson };
import { postJson } from './control-panel.js';
import { plural } from './format.js';

const sentence = (t) => (/[.!?]$/.test(t) ? t : `${t}.`);
const QUIET = Object.freeze({ text: '', tone: '' });
const EMPTY_PROVIDER = Object.freeze({ label: '', id: '', baseUrl: '', api: API_TYPES[0].id, key: '', manual: '' });
// the longest text each field takes, as maxlength cut it
const LIMITS = Object.freeze({ key: KEY_MAX, label: LABEL_MAX, id: 32, baseUrl: URL_MAX, manual: 8000 });
const cut = (name, value) => (typeof value === 'string' && LIMITS[name] ? value.slice(0, LIMITS[name]) : value);

// getControl: the control snapshot (its gates say whether this page controls runs); confirm: the shared question;
// onChange(accounts): the accounts changed (the run form's model picker follows); announce: the page's announcer
export function createAccountsStore({ getControl, confirm, onChange = () => {}, announce = () => {}, timers = globalThis, now = () => Date.now() }) {
  const listeners = new Set();
  // 'unknown' until the first answer, 'no' when the server has no /api/auth
  let support = 'unknown';
  let auth = null;
  let shown = null;
  let busy = false;
  let isOpen = false;
  let cancelledId = null;
  let dismissedId = null;
  let timer = 0;
  let visit = 0;
  let loadError = '';
  let probeAttempt = 0;
  let providerErrorText = '';
  let beforeLogin = null;
  let wasOn = false;
  let changeKey = '';
  let error = '';
  let status = '';
  let reopenUntil = 0;
  let reopenTimer = 0;
  let reopenFor = null;
  let reopenStatus = QUIET;
  let code = { value: '', note: QUIET, invalid: false };
  // the key form: null (closed), { provider } for a row, { provider: null } for the "another provider" picker
  let keyFor = null;
  let key = { value: '', provider: '', note: QUIET, invalid: null };
  // GET /api/auth/providers: undefined = not asked yet or no answer, null = the server has no such route
  let providers;
  let providersLoading = false;
  let provider = null;
  let focus = { to: null, seq: 0 };
  let snap = null;

  const on = () => Boolean(getControl()?.gates.on);
  const accounts = () => auth?.accounts ?? [];
  const runActive = () => Boolean(getControl()?.gates.alive);
  const want = (to) => { focus = { to, seq: focus.seq + 1 }; };
  // a focus target for the shared confirm dialog, which focuses what an action hands back
  const target = (to) => ({ hidden: false, focus: () => { want(to); changed(); } });

  // ------------------------------------------------------------ what the views show
  function rowView(a, active) {
    const v = accountView(a, { busy: active || busy });
    // a key for the provider that is signing in right now would race the sign-in for the same store entry
    const locked = busy || (active && shown.provider === a.id);
    // Only static guidance folds. Credential errors and renewal status always stay beside the controls.
    const guided = a.id === ANTIGRAVITY && !a.detail && ['signed_out', 'signed_in'].includes(a.status);
    let detail = v.detail;
    let guidance = '';
    if (guided) {
      const [usage, ...security] = ANTIGRAVITY_SCOPE.split('. ');
      const [intro, availability] = ANTIGRAVITY_NOTE.split(ANTIGRAVITY_SCOPE);
      detail = a.status === 'signed_out' ? `${intro}${security.join('. ')}` : v.detail.replace(ANTIGRAVITY_SCOPE, security.join('. '));
      guidance = `${usage}.${availability}`;
    }
    return {
      id: a.id, label: a.label, status: a.status, state: { text: v.status, tone: v.tone }, kind: v.kind ?? '', custom: Boolean(v.custom),
      detail, guidance,
      signIn: v.signIn ? { label: v.signInLabel, disabled: v.signInDisabled } : null,
      again: v.signInAgain ? { disabled: v.signInDisabled } : null,
      signOut: v.signOut ? { disabled: busy } : null,
      // a subscription row keeps its sign-in as the main action
      key: v.addKey ? { label: v.keyLabel, disabled: locked, open: keyFor?.provider === a.id, primary: !v.signIn && !v.signOut && !v.removeKey && !v.removeProvider } : null,
      unkey: v.removeKey ? { disabled: locked } : null,
      remove: v.removeProvider ? { disabled: busy } : null,
    };
  }

  function loginSnap() {
    if (!shown) return null;
    const v = loginView(shown, accounts());
    return {
      id: shown.id, tone: v.tone, title: v.title, text: v.text, url: v.url ?? '',
      // aria-disabled, not disabled: the button keeps keyboard focus through the cooldown
      reopen: v.reopen ? { cooling: now() < reopenUntil, note: reopenFor === shown.id ? reopenStatus : QUIET } : null,
      device: shown.userCode && !v.finished ? `Code ${shown.userCode}${shown.verificationUri ? ` at ${shown.verificationUri}` : ''}` : '',
      code: v.code ? { label: v.codeLabel, hint: v.codeHint, ...code, disabled: busy } : null,
      cancel: v.canCancel ? { disabled: busy } : null,
      finished: Boolean(v.finished),
    };
  }

  function keySnap() {
    if (!keyFor) return null;
    const a = keyFor.provider ? accounts().find((x) => x.id === keyFor.provider) ?? null : null;
    const picker = keyFor.provider === null;
    let options = null;
    let pickerStatus = '';
    if (picker) {
      options = otherKeyProviders(providers ?? [], accounts()).map((p) => ({ value: p.id, label: p.label === p.id ? p.id : `${p.label} (${p.id})` }));
      pickerStatus = options.length ? '' : 'Every provider that takes an API key is already listed above.';
      if (providers === undefined) pickerStatus = providersLoading ? 'Loading providers...' : 'The provider list could not be loaded. Close and open Accounts to try again.';
    }
    return {
      for: keyFor.provider, title: picker ? 'API key for another provider' : `API key for ${a?.label ?? keyFor.provider}`,
      // hint: what this provider's key is; note: what came of the last save
      options, pickerStatus, hint: keyNote(a), ...key, disabled: busy,
    };
  }

  function providerSnap() {
    if (!provider) return null;
    const found = Boolean(provider.discovered?.length);
    return {
      ...provider, found, all: found && provider.checked.length === provider.discovered.length, disabled: busy, apiTypes: API_TYPES,
    };
  }

  function compute() {
    const enabled = on();
    const active = loginActive(shown);
    const extended = providers !== null && providers !== undefined;
    return {
      button: { shown: enabled && support === 'yes', login: active, title: auth ? accountsSummary(accounts()) || 'Accounts' : 'Accounts' },
      open: isOpen,
      error: [error, loadError].filter(Boolean).join(' '),
      status,
      empty: auth ? '' : support === 'no' ? 'This server does not offer account sign-in.' : 'Loading accounts...',
      rows: auth ? accounts().map((a) => rowView(a, active)) : null,
      login: loginSnap(),
      providerError: providerErrorText, providersLoading,
      // a server without /api/auth/providers predates API keys and custom providers
      add: auth && extended ? { disabled: busy, keyOther: Boolean(keyFor) && keyFor.provider === null, provider: Boolean(provider) } : null,
      key: keySnap(),
      provider: providerSnap(),
      foot: active ? 'One sign-in at a time' : '',
      busy,
      focus,
    };
  }

  function changed() {
    snap = compute();
    for (const fn of listeners) fn();
  }

  // ------------------------------------------------------------ polling
  function schedule() {
    timers.clearTimeout(timer);
    if (!on() || support === 'no') return;
    if (support === 'unknown') {
      timer = timers.setTimeout(refresh, Math.min(30000, 1000 * 2 ** Math.min(probeAttempt++, 5)));
    } else if (shouldPoll({ open: isOpen, login: shown })) timer = timers.setTimeout(refresh, AUTH_POLL_MS);
  }

  function clearCode() {
    code = { value: '', note: QUIET, invalid: false };
  }

  const accountRead = latestRead(signal => getJson('/api/auth', signal), (doc) => {
    const next = doc && parseAuth(doc);
    if (doc === null) {
      support = 'no';
      auth = shown = null;
      clearCode();
      if (isOpen) close();
    } else if (next) {
      const prev = shown;
      const initial = support !== 'yes';
      support = 'yes';
      probeAttempt = 0;
      if (next.login && next.login.id !== prev?.id) {
        beforeLogin = (auth ?? next).accounts.find(a => a.id === next.login.provider) ?? null;
      }
      auth = next;
      shown = nextLogin({ prev, server: auth.login, accounts: auth.accounts, cancelledId, dismissedId, initial, before: beforeLogin });
      if (prev?.id !== shown?.id || shown?.state !== 'waiting_code') clearCode();
      if (prev?.id !== shown?.id) {
        reopenFor = null;
        reopenUntil = 0;
        reopenStatus = QUIET;
        timers.clearTimeout(reopenTimer);
      }
      if (!isOpen && shown && !loginActive(shown) && prev?.id === shown.id && loginActive(prev)) announce(loginView(shown, accounts()).text);
      // A successful status read says nothing about a preceding failed action.
      loadError = '';
    } else if (isOpen) {
      loadError = 'Could not load account status. Retrying…';
    }
    render();
    schedule();
  });

  function refresh(fresh = false) {
    timers.clearTimeout(timer);
    if (!on()) return Promise.resolve(false);
    return accountRead.run(fresh);
  }

  const providerRead = latestRead(signal => getJson('/api/auth/providers', signal), (doc) => {
    providersLoading = false;
    const next = doc && parseProviders(doc);
    if (doc === null || next) {
      providers = next?.providers ?? null;
      providerErrorText = '';
    } else {
      providerErrorText = 'Could not refresh the provider list.';
    }
    changed();
  });

  function loadProviders() {
    if (!isOpen || !on()) return;
    providersLoading = true;
    changed();
    return providerRead.run(true);
  }

  // Local feedback belongs to one opening of the drawer. Accounts themselves
  // are global, so a successful write must also refresh after a close/reopen.
  async function mutate(send, receive, { sync = 'success', providersChanged = false, commit } = {}) {
    if (busy || !isOpen || !on()) return null;
    const at = visit;
    const current = () => isOpen && visit === at && on();
    busy = true;
    error = status = '';
    changed();
    try {
      const reply = await send();
      if (reply.ok && on()) commit?.(reply);
      const focusAfter = current() ? receive(reply) : null;
      if (on() && (sync === 'always' || (reply.ok && sync === 'success'))) {
        if (providersChanged && reply.ok && isOpen) loadProviders();
        await refresh(true);
      }
      if (current() && focusAfter) {
        const to = typeof focusAfter === 'function' ? focusAfter() : focusAfter;
        if (to) want(to);
      }
      return current() ? reply : null;
    } finally {
      busy = false;
      changed();
    }
  }

  // the page's control changed: on or off, and what the run form follows
  function render() {
    if (!on()) {
      if (isOpen) close();
      timers.clearTimeout(timer);
      if (wasOn) support = 'unknown';
      accountRead.cancel();
      providerRead.cancel();
      auth = shown = null;
      providers = undefined;
      providerErrorText = '';
      beforeLogin = null;
      probeAttempt = 0;
      changeKey = '';
      clearCode();
      dismissedId = cancelledId = null;
      wasOn = false;
      return changed();
    }
    if (!wasOn) {
      wasOn = true;
      refresh();
    }
    const k = JSON.stringify(accounts().map((a) => [a.id, a.status, a.kind]));
    if (auth && k !== changeKey) {
      changeKey = k;
      onChange(accounts());
    }
    changed();
  }

  // ------------------------------------------------------------ drawer
  function open() {
    if (support !== 'yes' || !on()) return false;
    if (isOpen) return true;
    isOpen = true;
    error = loadError = '';
    want(shown ? 'login-title' : 'first-row');
    changed();
    refresh();
    loadProviders();
    return true;
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    visit++;
    providerRead.cancel();
    providersLoading = false;
    error = loadError = '';
    clearCode();
    // nothing typed into a key field outlives the drawer
    keyFor = null;
    key = { value: '', provider: '', note: QUIET, invalid: null };
    provider = null;
    status = '';
    changed();
    // a login keeps polling with the drawer closed; the top-bar mark shows it
    schedule();
  }

  // ------------------------------------------------------------ sign in / out
  function signIn(id) {
    if (busy || loginActive(shown)) return;
    const account = accounts().find(a => a.id === id);
    return mutate(() => postJson('/api/auth/login', { provider: id }), (r) => {
      if (!r.ok) {
        error = r.status === 409 ? `${r.error} Wait for it to finish or cancel it.` : r.error;
        return () => loginActive(shown) ? 'login-title' : `row:${id}:signin`;
      }
      changed();
      return 'login-title';
    }, { sync: 'always', commit(r) {
      if (typeof r.data?.id !== 'string' || !r.data.id) return;
      dismissedId = null;
      clearCode();
      beforeLogin = account;
      if (shown?.id !== r.data.id) shown = { id: r.data.id, provider: id, state: 'starting' };
    } });
  }

  function confirmRemoval(id, kind) {
    const a = accounts().find((x) => x.id === id);
    if (!isOpen || !a || busy) return;
    const provider = kind === 'provider';
    const ask = provider ? removeProviderConfirm : kind === 'key' ? removeKeyConfirm : signOutConfirm;
    const at = visit;
    confirm({
      ...ask(a, { runActive: runActive() }),
      action: async () => {
        if (at !== visit || !isOpen) return {};
        const result = await mutate(
          () => provider ? postJson('/api/providers/remove', { id }) : postJson('/api/auth/logout', { provider: id }),
          (r) => {
            if (!r.ok) return;
            if (kind === 'account') announce(`Signed out of ${a.label}`);
            else status = provider ? `Removed provider ${a.label}.` : `Removed the ${a.label} API key.`;
          }, { providersChanged: provider },
        );
        if (!result) return {};
        if (!result.ok) return { error: result.error };
        return { focus: target(provider ? 'provider-add' : `row:${id}:${kind === 'key' ? 'key' : 'signin'}`) };
      },
    });
  }

  // ------------------------------------------------------------ API key form
  // id = an account id, or null for the picker
  function openKey(id) {
    if (busy || !isOpen) return;
    provider = null;
    status = '';
    key = { value: '', provider: '', note: QUIET, invalid: null };
    keyFor = { provider: id };
    const empty = id === null && !otherKeyProviders(providers ?? [], accounts()).length;
    want(id || empty ? 'key-input' : 'key-provider');
    changed();
  }

  function closeKey(focusTo = null) {
    if (busy) return;
    const was = keyFor;
    keyFor = null;
    key = { value: '', provider: '', note: QUIET, invalid: null };
    if (focusTo) want(focusTo);
    else if (was) want(was.provider ? `row:${was.provider}:key` : 'key-other');
    changed();
  }

  async function submitKey() {
    if (busy || !keyFor) return;
    const id = keyFor.provider ?? key.provider;
    const built = buildKey(id, key.value);
    if (built.error) {
      const field = built.field === 'provider' ? 'provider' : 'key';
      key = { ...key, note: { text: built.error, tone: 'error' }, invalid: field };
      want(field === 'provider' ? 'key-provider' : 'key-input');
      return changed();
    }
    // the key leaves the field the moment it is sent; a failed save asks for it again
    const label = accounts().find((a) => a.id === id)?.label ?? providers?.find((p) => p.id === id)?.label ?? id;
    key = { ...key, value: '', note: { text: 'Saving...', tone: 'busy' }, invalid: null };
    await mutate(() => postJson('/api/auth/key', built.body), (r) => {
      if (!r.ok) {
        key = { ...key, note: { text: `${sentence(scrubSecret(r.error, built.body.key))} Enter the key again.`, tone: 'error' } };
        return 'key-input';
      }
      keyFor = null;
      key = { value: '', provider: '', note: QUIET, invalid: null };
      status = `Key saved for ${label}.`;
      return `row:${id}:key-or-status`;
    });
  }

  // ------------------------------------------------------------ custom provider form
  function openProvider() {
    if (busy || !isOpen) return;
    keyFor = null;
    key = { value: '', provider: '', note: QUIET, invalid: null };
    status = '';
    provider = { fields: { ...EMPTY_PROVIDER }, idEdited: false, discovered: null, checked: [], fetchNote: QUIET, saveNote: QUIET, error: '', invalid: null };
    want('provider-label');
    changed();
  }

  function closeProvider(focusTo = 'provider-add') {
    if (busy) return;
    provider = null;
    if (focusTo) want(focusTo);
    changed();
  }

  function providerError(text, field) {
    provider = { ...provider, error: text, invalid: field && field !== 'models' ? field : null };
    if (field) want(field === 'models' ? (provider.discovered?.length ? 'provider-models' : 'provider-manual') : `provider-${field}`);
  }

  // a new address or API type makes the fetched list stale
  function forgetDiscovered() {
    if (!provider.discovered) return;
    provider = { ...provider, discovered: null, checked: [], fetchNote: { text: 'The address or API type changed. Fetch the models again.', tone: '' } };
  }

  function setProviderField(name, raw) {
    if (busy || !provider) return;
    const value = cut(name, raw);
    const fields = { ...provider.fields, [name]: value };
    const resetKey = name === 'baseUrl' && value !== provider.fields.baseUrl && Boolean(fields.key);
    if (resetKey) fields.key = '';
    let { idEdited } = provider;
    if (name === 'label' && !idEdited) fields.id = slugify(value);
    // an emptied id follows the name again
    if (name === 'id') idEdited = value !== '';
    provider = { ...provider, fields, idEdited, invalid: null, error: '' };
    if (name === 'baseUrl' || name === 'api') forgetDiscovered();
    if (resetKey) provider = { ...provider, fetchNote: { text: 'Destination changed. Enter a key for the new address.', tone: '' } };
    changed();
  }

  async function fetchModels() {
    if (busy || !provider) return;
    const f = provider.fields;
    const built = buildDiscover({ baseUrl: f.baseUrl, api: f.api, key: f.key });
    if (built.error) {
      providerError(built.error, built.field);
      return changed();
    }
    provider = { ...provider, error: '', invalid: null, fetchNote: { text: 'Fetching models...', tone: 'busy' } };
    await mutate(() => postJson('/api/providers/discover', built.body), (r) => {
      const list = r.ok ? parseDiscovered(r.data) : null;
      const discovered = list?.models.length ? list.models : null;
      if (!discovered) {
        const why = !r.ok ? sentence(scrubSecret(r.error, built.body.key)) : list ? 'The provider listed no models.' : 'The answer had no model list.';
        provider = { ...provider, discovered: null, checked: [], fetchNote: { text: `${why} Enter the model ids by hand below.`, tone: 'error' } };
        return 'provider-manual';
      }
      provider = { ...provider, discovered, checked: [], fetchNote: { text: `${plural(discovered.length, 'model')} found. Check the ones the agents may use.`, tone: '' } };
      return 'provider-models';
    }, { sync: 'never' });
  }

  async function submitProvider() {
    if (busy || !provider) return;
    const f = provider.fields;
    const taken = [...(providers ?? []).map((p) => p.id), ...accounts().map((a) => a.id)];
    const built = buildProvider({ ...f, discovered: provider.discovered, checked: provider.checked }, { taken });
    if (built.error) {
      providerError(built.error, built.field);
      return changed();
    }
    provider = { ...provider, fields: { ...f, key: '' }, error: '', invalid: null, saveNote: { text: 'Saving...', tone: 'busy' } };
    await mutate(() => postJson('/api/providers', built.body), (r) => {
      if (!r.ok) {
        provider = { ...provider, saveNote: QUIET };
        const field = providerErrorField(r.error);
        providerError(`${sentence(scrubSecret(r.error, built.body.key))} Enter the API key again.`, field && field !== 'key' ? field : 'key');
        return;
      }
      provider = null;
      status = `Added ${built.body.label} with ${plural(built.body.models.length, 'model')}. New runs can pick them.`;
      return `row:${built.body.id}:remove-or-status`;
    }, { providersChanged: true });
  }

  // ------------------------------------------------------------ login session
  async function submitCode() {
    if (busy || !shown) return;
    const built = buildLoginInput(code.value, shown);
    if (built.error) {
      code = { ...code, note: { text: built.error, tone: 'error' }, invalid: true };
      want('code-input');
      return changed();
    }
    code = { value: '', invalid: false, note: { text: 'Sending...', tone: 'busy' } };
    await mutate(() => postJson('/api/auth/login/input', built.body), (r) => {
      if (shown?.id !== built.body.id || shown.state !== 'waiting_code') return;
      clearCode();
      if (!r.ok) {
        const text = r.status === 409 ? 'The sign-in is not waiting for a code any more.' : 'The code was not accepted. Check the address and try again.';
        code = { value: '', note: { text, tone: 'error' }, invalid: true };
        return () => shown?.state === 'waiting_code' ? 'code-input' : 'login-title';
      }
      return 'login-title-if-lost';
    }, { sync: 'always' });
  }

  function setCode(value) {
    if (busy || !isOpen || shown?.state !== 'waiting_code') return;
    const v = value.slice(0, LOGIN_INPUT_MAX);
    let note = code.note.tone === 'error' ? QUIET : code.note;
    if (v.length >= LOGIN_INPUT_MAX) note = { text: `Limit of ${LOGIN_INPUT_MAX} characters reached.`, tone: '' };
    code = { value: v, note, invalid: false };
    changed();
  }

  async function cancelLogin() {
    if (!shown || busy) return;
    const id = shown.id;
    clearCode();
    await mutate(() => postJson('/api/auth/login/cancel', { id }), (r) => {
      if (!r.ok) error = r.error;
      return () => loginActive(shown) ? 'login-title' : 'dismiss';
    }, { sync: 'always', commit() { cancelledId = id; } });
  }

  function dismiss() {
    error = '';
    dismissedId = shown?.id ?? null;
    shown = null;
    code = { value: '', note: QUIET, invalid: false };
    want('first-row');
    changed();
    schedule();
  }

  async function reopen() {
    if (!isOpen || now() < reopenUntil) return;
    const at = visit;
    const built = buildReopen(shown);
    reopenFor = shown?.id ?? null;
    if (built.error) {
      reopenStatus = { text: built.error, tone: 'error' };
      return changed();
    }
    reopenUntil = now() + REOPEN_MS;
    timers.clearTimeout(reopenTimer);
    reopenTimer = timers.setTimeout(() => {
      reopenUntil = 0;
      if (reopenStatus.tone !== 'error') reopenStatus = QUIET;
      render();
    }, REOPEN_MS);
    reopenStatus = { text: 'Opening...', tone: '' };
    changed();
    const r = await postJson('/api/auth/login/open', built.body);
    if (at !== visit || shown?.id !== built.body.id) return;
    if (r.ok) reopenStatus = { text: now() < reopenUntil ? 'The server opened it in your browser again.' : '', tone: '' };
    else {
      reopenStatus = { text: r.status === 409 ? 'This sign-in has no page to open any more.' : r.error, tone: 'error' };
      refresh();
    }
    changed();
  }

  snap = compute();
  return {
    snapshot: () => snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    render, refresh, open, close, reloadProviders: loadProviders,
    available: () => support === 'yes' && on(),
    accounts: () => (auth ? accounts() : null),
    signIn,
    signOut: id => confirmRemoval(id, 'account'),
    removeKey: id => confirmRemoval(id, 'key'),
    removeProvider: id => confirmRemoval(id, 'provider'),
    toggleKey: (id) => (keyFor?.provider === id ? closeKey(id ? `row:${id}:key` : 'key-other') : openKey(id)),
    closeKey: () => closeKey(),
    setKey: (raw) => { if (!keyFor || busy) return; const value = cut('key', raw); key = { ...key, value, invalid: key.invalid === 'key' ? null : key.invalid, note: key.note.tone === 'error' ? QUIET : key.note }; changed(); },
    setKeyProvider: (value) => { if (!keyFor || busy) return; key = { ...key, value: '', provider: value, invalid: key.invalid === 'provider' ? null : key.invalid, note: key.note.tone === 'error' ? QUIET : key.note }; changed(); },
    submitKey,
    toggleProvider: () => (provider ? closeProvider() : openProvider()),
    closeProvider: () => closeProvider(),
    setProviderField,
    setChecked: (ids) => { if (provider && !busy) { provider = { ...provider, checked: ids, error: '' }; changed(); } },
    toggleAll: () => {
      if (busy || !provider?.discovered) return;
      const all = provider.checked.length === provider.discovered.length;
      provider = { ...provider, checked: all ? [] : provider.discovered.map((m) => m.id) };
      changed();
    },
    preset: () => {
      if (busy || !provider) return;
      const p = ABLITERATION_PRESET;
      provider = { ...provider, fields: { ...provider.fields, key: '', manual: '', label: p.label, id: p.id, baseUrl: p.baseUrl, api: p.api }, idEdited: true, error: '', invalid: null };
      forgetDiscovered();
      provider = { ...provider, fetchNote: { text: 'abliteration.ai filled in. Enter your API key, then fetch the models.', tone: '' } };
      want('provider-key');
      changed();
    },
    fetchModels, submitProvider,
    setCode, submitCode, cancelLogin, dismiss, reopen,
  };
}
