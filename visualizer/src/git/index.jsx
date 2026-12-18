import { Dictation } from '../shared/dictation.jsx';
import { submitKey } from '../shared/focus.js';
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { stripBidi } from '/js/format.js';
import { gitPath, gitText } from '/js/git-files.js';
import { DrawerShell, SheetSection, focusField } from '../shared/drawer-shell.jsx';
import { FilterField } from '../shared/filter-field.jsx';
import { Glyph } from '../shared/module-layout.jsx';
import { CopyButton } from '../shared/text.jsx';
import { useStore } from '../use-store.js';
import { mountIsland } from '../islands.jsx';

const branch = 'M4 5.5V10M4 11c0-5 8-1 8-5.5M6 3.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 12.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM14 3.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z';
const titles = { staged: 'Staged', unstaged: 'Unstaged', conflicts: 'Conflicts' };
const names = { A: 'Added', M: 'Modified', D: 'Deleted', T: 'Type changed', '?': 'Untracked' };
const sections = [['git-files', 'Changes'], ['git-review', 'Review'], ['git-history', 'History']];
const byId = id => document.getElementById(id);
const pathButtons = () => [...document.querySelectorAll('#git-files .git-path:not(:disabled)')];

function navigateFiles(e) {
  if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
  const buttons = pathButtons(), pos = buttons.indexOf(e.currentTarget);
  const target = buttons[pos + (e.key === 'ArrowDown' ? 1 : -1)];
  if (target) { e.preventDefault(); focusField(target); }
}

function FileGroup({ s, store, group, view, change }) {
  const { count, rows, matched } = s.groups[group];
  if (!count) return null;
  const staged = group === 'staged', conflict = group === 'conflicts';
  const action = staged ? 'unstage' : 'stage', label = conflict ? 'Mark resolved' : staged ? 'Unstage' : 'Stage';
  const disabled = s.stale || Boolean(s.busy);
  return (
    <VStack as="section" gap={1} className="git-group" aria-labelledby={'git-' + group}>
      <h4 id={'git-' + group}>{titles[group]} <small>{matched === count ? count : matched + ' / ' + count}</small></h4>
      <VStack as="ul" gap={0} className="git-rows">
        {rows.map(f => {
          const side = staged ? 'staged' : f.index === '?' ? 'untracked' : 'unstaged';
          const path = gitPath(f.path);
          const partial = !conflict && !['?', ' '].includes(f.index) && f.worktree !== ' ';
          const status = f.directory ? 'Nested repository' : conflict ? 'Unmerged' : names[staged ? f.index : f.worktree] ?? 'Changed';
          const selected = s.detail?.side === side && s.detail.file === f.path;
          return (
            <HStack key={f.path} as="li" gap={2} vAlign="center" data-current={selected || undefined}>
              <button type="button" className="git-path" aria-pressed={selected} aria-controls="git-review"
                aria-label={'Review ' + (conflict ? 'conflict' : side) + ' · ' + path}
                disabled={f.directory || s.stale || Boolean(s.busy && !s.inspecting)} onKeyDown={navigateFiles}
                onClick={e => view(e, () => store.diff(side, f.path))}>
                <bdi>{path}</bdi>
                <small>{status}{partial && ' · Partially staged'}</small>
              </button>
              {!f.directory && <Button size="sm" label={label} aria-label={label + ' ' + path} variant="ghost"
                isDisabled={disabled} onClick={e => change(e, action, f.path)} />}
            </HStack>
          );
        })}
      </VStack>
      {matched > rows.length && <Button label={'Show more ' + titles[group].toLowerCase() + ' files'} size="sm"
        onClick={() => store.moreFiles(group)} />}
    </VStack>
  );
}

const Changes = memo(function Changes({ store, view, change, ...s }) {
  const busy = s.stale || Boolean(s.busy);
  const tracked = useMemo(() => s.status.files.some(f => f.worktree !== ' ' && f.index !== '?'), [s.status]);
  const matched = Object.values(s.groups).some(group => group.matched > 0);
  return (
    <SheetSection id="git-files" title="Changes">
      {s.status.files.length ? <>
        <FilterField id="git-filter" value={s.filter} onChange={store.filter} label="Filter filenames" />
        <HStack gap={1} wrap="wrap" vAlign="center">
          <Button size="sm" label="Review staged diff" isDisabled={busy || !s.groups.staged.count} onClick={e => view(e, () => store.inspect())} />
          <Button size="sm" label="Unstaged diff" isDisabled={busy || !tracked} onClick={e => view(e, () => store.diff('unstaged'))} />
        </HStack>
        <VStack gap={3} className="git-file-scroll" role="region" aria-label="Changed files" tabIndex={0}>
          {['conflicts', 'staged', 'unstaged'].map(key => (
            <FileGroup key={key} group={key} s={s} store={store} view={view} change={change} />
          ))}
          {!matched && <Text type="supporting">No matching paths.</Text>}
        </VStack>
      </> : <Text type="supporting">{s.status.mergeParents?.length ? 'No file differences.' : 'Working tree clean.'}</Text>}
    </SheetSection>
  );
});

function Question({ s, store }) {
  const ask = () => store.ask();
  return (
    <VStack gap={2} className="git-question">
      <TextArea label="Question about this commit" description="Sends your question and a commit excerpt to the Planner’s model." value={s.question}
        onChange={store.setQuestion} isDisabled={Boolean(s.busy)} rows={2} htmlMaxLength={4096} />
      <Button size="sm" label="Ask about commit" isDisabled={Boolean(s.busy) || !s.question.trim()} onClick={ask} />
      {s.answer && <Text role="status" className="git-note">{gitText(s.answer)}</Text>}
    </VStack>
  );
}

const Patch = memo(function Patch({ detail }) {
  const text = gitText(detail.text);
  const lines = text.split('\n', 1501);
  // Keep the DOM bounded for generated patches with thousands of short lines.
  if (detail.side === 'untracked' || lines.length > 1500) return text;
  return lines.map((line, i) => {
    const kind = /^(?:diff --git |@@|--- |\+\+\+ )/.test(line) ? 'hunk' : line[0] === '+' ? 'add' : line[0] === '-' ? 'remove' : '';
    return <code data-line={kind || undefined} key={i}>{i > 0 && '\n'}{line}</code>;
  });
});

function Review({ s, store, back }) {
  const { detail: d } = s;
  const title = d?.id ? 'Commit ' + d.id.slice(0, 10)
    : d?.side === 'staged' ? 'Staged diff' : d?.side === 'unstaged' ? 'Unstaged diff' : d ? 'Untracked file' : 'Review';
  return (
    <SheetSection id="git-review" title={title}>
      {d ? <>
        <HStack gap={2} vAlign="center" wrap="wrap" className="git-review-bar">
          <Button size="sm" label="Back" onClick={back} isDisabled={Boolean(s.busy && !s.inspecting)} />
          {d.file && <Text type="code">{gitPath(d.file)}</Text>}
          {d.text && <CopyButton text={d.text} what="excerpt" label="Copy" />}
        </HStack>
        {d.truncated && <Text type="supporting" data-tone="warn">Showing the first 64 KiB. Review the rest in Git.</Text>}
        {d.text ? <pre className="git-patch" tabIndex={0} aria-label={title}><Patch detail={d} /></pre>
          : <Text type="supporting">{d.side === 'untracked' ? 'Empty file.' : 'No differences in this view.'}</Text>}
        {d.id && <Question s={s} store={store} />}
      </> : (
        <VStack className="git-prompt" gap={2} hAlign="center">
          <Glyph path="M2.5 2h11v12h-11ZM2.5 6h11M7.5 6v8M4 9h2M4 11h2M9 10h3M10.5 8.5v3" />
          <Text type="supporting">{s.inspecting ? s.busy : 'Select a file or commit to review its changes.'}</Text>
        </VStack>
      )}
    </SheetSection>
  );
}

const History = memo(function History({ store, view, ...s }) {
  const busy = s.stale || Boolean(s.busy && !s.inspecting);
  return (
    <SheetSection id="git-history" title="Commit history">
      {!s.commits.length && !s.busy && <Text type="supporting">{s.error ? 'History unavailable.' : 'No commits yet.'}</Text>}
      <VStack gap={0} as="ol" className="git-rows git-commits">
        {s.commits.map(c => (
          <HStack key={c.id} as="li" gap={2} vAlign="center" data-current={s.detail?.id === c.id || undefined}>
            <Button size="sm" label={c.id.slice(0, 10)} aria-label={'Inspect commit ' + c.id.slice(0, 10)}
              isDisabled={busy} onClick={e => view(e, () => store.inspect(c.id))} />
            <VStack gap={0}>
              <Text>{stripBidi(c.subject)}</Text>
              <Text type="supporting">{stripBidi(c.author)} · {c.date.slice(0, 10)}</Text>
            </VStack>
          </HStack>
        ))}
      </VStack>
      {s.next !== null && <Button label="Older commits" isDisabled={busy} onClick={store.moreCommits} />}
    </SheetSection>
  );
});

function Refresh({ s, store }) {
  return (
    <IconButton label="Refresh" icon={<Glyph path="M13.5 6A5.75 5.75 0 1 0 13 11 M13.5 2v4h-4" />}
      variant="ghost" size="sm" isDisabled={Boolean(s.busy && !s.inspecting)} onClick={store.refresh} />
  );
}

function Footer({ s, store, view }) {
  const count = s.groups.staged.count, hidden = count - s.groups.staged.matched;
  const conflicts = s.groups.conflicts.count;
  const merge = s.status?.mergeParents?.length;
  const commit = () => { if (s.canCommit) store.change('commit', s.message); };
  return (
    <VStack gap={2} className="sheet-status git-footer">
      <HStack gap={2} vAlign="center" className="git-feedback" data-empty={s.status?.repository && !s.busy && !s.error && !s.notice || undefined}>
        <VStack gap={0} className="sheet-status-copy" id="git-status" tabIndex={-1}>
          <Text role="status" className="git-note">{gitText(s.busy || s.notice)}</Text>
          <Text role="alert" className="git-note">{gitText(s.error)}</Text>
        </VStack>
        {!s.status?.repository && <Refresh s={s} store={store} />}
      </HStack>
      {s.status?.repository && <>
        <TextArea id="git-message" label="Commit message" isLabelHidden placeholder="Commit message" value={s.message}
          onChange={store.setMessage} isDisabled={s.writing} htmlMaxLength={4096} rows={2} onKeyDown={e => {
            if (submitKey(e)) { e.preventDefault(); commit(); }
          }} />
        <HStack gap={2} wrap="wrap" vAlign="center" className="git-commit-bar">
          <Dictation target="git-message" owner={s.project} />
          <Text type="supporting">{count} staged{hidden > 0 && ' · ' + hidden + ' outside filter'}</Text>
          {conflicts > 0 && <Text data-tone="warn">Resolve {conflicts} conflict{conflicts !== 1 && 's'} first.</Text>}
          {s.stale && <Text type="supporting">Waiting for current status</Text>}
          {s.reviewNeeded
            ? <Button label="Review changes" variant="primary" isDisabled={s.stale || Boolean(s.busy) || conflicts > 0}
                onClick={e => view(e, () => store.inspect())} />
            : <Button id="git-commit" label={merge ? 'Commit merge' : 'Commit staged changes'} variant="primary"
                isDisabled={!s.canCommit} onClick={commit} />}
        </HStack>
      </>}
    </VStack>
  );
}

function GitDrawer({ store }) {
  const s = useStore(store), previous = useRef(), target = useRef();
  const open = Boolean(s.project);
  const view = useCallback((e, load) => {
    previous.current = e?.currentTarget ?? document.activeElement;
    target.current = 'review';
    load();
  }, []);
  const change = useCallback((e, action, path) => {
    const pathButton = e?.currentTarget?.closest('li')?.querySelector('.git-path');
    target.current = { index: pathButtons().indexOf(pathButton) };
    store.change(action, path);
  }, [store]);
  const back = () => {
    target.current = 'back';
    store.back();
  };
  useEffect(() => {
    if (!open) { target.current = previous.current = null; return; }
    if (s.busy || target.current == null) return;
    const frame = requestAnimationFrame(() => {
      const t = target.current;
      target.current = null;
      const buttons = pathButtons();
      const el = t === 'back' ? previous.current : t === 'review' && s.detail ? byId('git-review')
        : buttons[Math.min(t?.index, buttons.length - 1)];
      focusField(el, byId(s.error ? 'git-status' : 'git-filter') ?? byId('git-files'));
    });
    return () => cancelAnimationFrame(frame);
  }, [open, s.busy, s.detail, s.error]);
  return (
    <DrawerShell id="git-dialog" label="Project Git" title={'Git · ' + stripBidi(s.name)} icon={branch} width={920} purpose="form"
      open={open} onClose={store.close} onEscape={s.detail || s.inspecting ? back : store.close}
      sections={s.status?.repository ? sections : []} footer={<Footer s={s} store={store} view={view} />}>
      {s.status?.repository === false && (
        <SheetSection id="git-start" title="Set up Git">
          <Text type="supporting">Open a repository root or initialize this folder to track its changes.</Text>
          <Button label="Initialize repository" isDisabled={Boolean(s.busy) || s.stale} onClick={() => store.change('init')} />
        </SheetSection>
      )}
      {s.status?.repository && <>
        <HStack gap={2} wrap="wrap" vAlign="center" className="git-branch">
          <Glyph path={branch} />
          <Text weight="medium">{stripBidi(s.status.branch)}</Text>
          {s.status.head && <Text type="supporting">{s.status.head.slice(0, 10)}</Text>}
          {s.status.mergeParents?.length > 0 && <Text data-tone="warn">Merging {s.status.mergeParents.map(id => id.slice(0, 10)).join(', ')}</Text>}
          <Refresh s={s} store={store} />
        </HStack>
        <section className="git-split" aria-label="Working tree" data-selected={Boolean(s.detail) || undefined}>
          <Changes store={store} view={view} change={change} busy={s.busy} stale={s.stale} inspecting={s.inspecting}
            status={s.status} filter={s.filter} groups={s.groups} detail={s.detail} />
          <Review s={s} store={store} back={back} />
        </section>
        <History store={store} view={view} busy={s.busy} stale={s.stale} inspecting={s.inspecting}
          commits={s.commits} next={s.next} detail={s.detail} error={s.error} />
      </>}
    </DrawerShell>
  );
}

export function mountGit(host, { store }) {
  return mountIsland(host, <GitDrawer store={store} />);
}
