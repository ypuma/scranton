import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HStack } from '@astryxdesign/core/HStack';
import { quickEntries, quickMatches, quickShortcut, quickStep } from '/js/quick-open.js';
import { useStore } from '../use-store.js';
import { dialogTrigger } from '../shared/focus.js';
import { Button } from '@astryxdesign/core/Button';
import { Dialog } from '@astryxdesign/core/Dialog';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { hashFor } from '/js/scope.js';
import { isMac } from '/js/platform.js';

const Search = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" aria-hidden="true">
    <circle cx="7" cy="7" r="4.75" /><path d="m10.5 10.5 3.5 3.5"/>
  </svg>
);

export function SearchButton({ onClick }) {
  return (
    <Button id="quick-open" aria-haspopup="dialog" icon={<Search />} label="Search" variant="ghost" onClick={dialogTrigger(onClick)}
      endContent={<kbd>{isMac() ? '⌘ K' : 'Ctrl K'}</kbd>} />
  );
}

const PAGE = 60;
const resultId = index => 'quick-result-' + index;

export function QuickOpen({ s, act, viewbar, open, setOpen }) {
  const [query, setQuery] = useState('');
  const [selection, select] = useState(null);
  const input = useRef(null);
  const views = useStore(viewbar, open);
  const entries = useMemo(() => open ? quickEntries(s, views, Boolean(act.goal)) : [], [open, s, views, act]);
  const matches = useMemo(() => quickMatches(entries, query), [entries, query]);
  const active = matches.findIndex(e => e.key === selection);
  const first = Math.floor(Math.max(0, active) / PAGE) * PAGE;
  const shown = matches.slice(first, first + PAGE);
  const missing = selection !== null && active < 0;
  useEffect(() => {
    if (!s.shown) return;
    function openFromKeyboard(e) {
      if (!quickShortcut(e) || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      setOpen(true);
    }
    document.addEventListener('keydown', openFromKeyboard);
    return () => document.removeEventListener('keydown', openFromKeyboard);
  }, [s.shown, setOpen]);
  useEffect(() => {
    if (!open) { select(null); setQuery(''); return; }
    const id = requestAnimationFrame(() => input.current?.querySelector('input')?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);
  useLayoutEffect(() => {
    if (selection === null && matches.length) select(matches[0].key);
    else if (active >= 0) document.getElementById(resultId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [active, matches, selection]);
  function choose(entry) {
    if (!entry) return;
    setOpen(false);
    // Let the modal return focus to its launcher before opening another layer.
    requestAnimationFrame(() => {
      const { project, chat, part, kind } = entry;
      if (kind === 'chat') {
        location.hash = hashFor({ project, chat });
        act.chosen();
      } else if (kind === 'view') {
        const partState = viewbar.snapshot()[part];
        if (!partState?.shown || partState.disabled) return;
        act.chosen();
        // The narrow sidebar may now be hidden, including the Search
        // launcher. Capture a visible return point before a new dialog opens.
        const from = document.activeElement;
        if (!from || from === document.body || !from.getClientRects().length || from.closest('[inert]')) {
          document.getElementById('nav-toggle')?.focus({ preventScroll: true });
        }
        viewbar.press(part);
      } else if (kind === 'goal') act.goal(s.projects.find(p => p.id === project));
      else if (kind === 'project') act.row(part, 'project', { project, chat: null });
      else if (kind === 'newChat') act.newChat(project);
      else if (kind === 'newProject') act.newProject();
      else if (kind === 'newTask') act.newTask();
    });
  }
  function page(next) {
    const target = Math.min(matches.length - 1, Math.max(0, first + next * PAGE));
    if (matches[target]) select(matches[target].key);
    input.current?.querySelector('input')?.focus();
  }
  function keys(e) {
    if (e.nativeEvent?.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); choose(matches[active]); }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      select(matches[quickStep(matches.length, active, e.key)]?.key ?? null);
    }
    if ((e.key === 'PageDown' || e.key === 'PageUp') && matches.length > PAGE) {
      e.preventDefault();
      page(e.key === 'PageUp' ? -1 : 1);
    }
  }
  const count = matches.length === 1 ? '1 result' : matches.length + ' results';
  return (
    <Dialog isOpen={open} onOpenChange={setOpen} width={564} aria-label="Quick open" padding={0} id="quick-dialog" className="workspace-prompt">
      <VStack gap={0} ref={input}>
        <VStack padding={3}>
          <TextInput id="quick-input" label="Search chats and actions" isLabelHidden placeholder="Find a chat or action…"
            value={query} onChange={(v) => { setQuery(v); select(null); }} onKeyDown={keys} autoComplete="off"
            role="combobox" aria-expanded="true" aria-controls="quick-list" aria-activedescendant={active >= 0 ? resultId(active) : undefined} />
        </VStack>
        <VStack id="quick-list" role="listbox" aria-label="Results" gap={0}>
          {shown.map((e, offset) => {
            const i = first + offset;
            return (
              <Fragment key={e.key}>
                {(!query && shown[offset - 1]?.group !== e.group) && <h3 aria-hidden="true">{e.group}</h3>}
                <Button id={resultId(i)} role="option" aria-selected={active === i} aria-setsize={matches.length} aria-posinset={i + 1}
                  tabIndex={-1} label={e.title} variant="ghost" title={e.title + ' · ' + e.detail} onClick={() => choose(e)}
                  endContent={<Text type="supporting">{e.detail}</Text>} />
              </Fragment>
            );
          })}
        </VStack>
        <HStack className="quick-foot" gap={2} hAlign="between" vAlign="center" wrap="wrap">
          <Text type="supporting" role="status">{!matches.length ? 'No matches' : missing ? 'Selection unavailable. Choose a result.' : count}</Text>
          {matches.length > PAGE ? (
            <HStack gap={1} vAlign="center">
              <Button variant="ghost" label="Previous" size="sm" isDisabled={first === 0} onClick={() => page(-1)} />
              <Text type="supporting">{first + 1}–{first + shown.length}</Text>
              <Button variant="ghost" label="Next" size="sm" isDisabled={first + shown.length >= matches.length} onClick={() => page(1)} />
            </HStack>
          ) : matches.length > 0 && <Text type="supporting" className="quick-keys">↑↓ Select · ↵ Open · esc Close</Text>}
        </HStack>
      </VStack>
    </Dialog>
  );
}
