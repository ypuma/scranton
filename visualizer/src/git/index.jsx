import { Button } from '@astryxdesign/core/Button';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { useStore } from '../use-store.js';
import { mountIsland } from '../islands.jsx';

const pre = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };
const changeNames = { A: 'Added', M: 'Modified', D: 'Deleted', T: 'Type changed', U: 'Unmerged', '?': 'Untracked' };
const staged = (f) => ![' ', '?'].includes(f.index);

function Changes({ s, store }) {
  const files = s.status.files, busy = Boolean(s.busy), hasStaged = files.some(staged);
  return (
    <VStack gap={2}>
      <Heading level={3}>Changes</Heading>
      <Text type="supporting">{s.status.branch}</Text>
      {!files.length && <Text>Working tree clean.</Text>}
      {[true, false].map((inIndex) => {
        const rows = files.slice(0, s.visibleFiles).filter((f) => inIndex ? staged(f) : f.worktree !== ' ');
        if (!rows.length) return null;
        const action = inIndex ? 'unstage' : 'stage', label = inIndex ? 'Unstage' : 'Stage';
        return <VStack key={action} gap={1}>
          <Heading level={4}>{inIndex ? 'Staged' : 'Unstaged'}</Heading>
          {rows.map((f) => <HStack key={f.path} gap={2} vAlign="center" wrap="wrap">
            <Text type="code" style={pre}>{f.path}</Text>
            <Text type="supporting">{changeNames[inIndex ? f.index : f.worktree]}</Text>
            <Button size="sm" label={label} aria-label={`${label} ${f.path}`} isDisabled={busy} onClick={() => store.change(action, f.path)} />
          </HStack>)}
        </VStack>;
      })}
      {files.length > s.visibleFiles && <Button label="Show more files" onClick={store.moreFiles} />}
      <TextArea label="Commit message" value={s.message} onChange={store.setMessage} isDisabled={busy} htmlMaxLength={4096} rows={2} />
      <HStack gap={2} wrap="wrap">
        <Button label="Review staged diff" isDisabled={busy || !hasStaged} onClick={() => store.inspect()} />
        <Button label="Commit staged changes" variant="primary" isDisabled={busy || !hasStaged || !s.message.trim()} onClick={() => store.change('commit', s.message)} />
      </HStack>
    </VStack>
  );
}

function CommitDetails({ s, store, busy }) {
  return (
    <VStack gap={2}>
      <Heading level={3}>Commit {s.detail.id.slice(0, 10)}</Heading>
      <TextArea label="Question about this commit" description="Sends your question and a commit excerpt to the Planner’s model." value={s.question}
        onChange={store.setQuestion} isDisabled={busy} rows={2} htmlMaxLength={4096} />
      <Button label="Ask about commit" isDisabled={busy || !s.question.trim()} onClick={store.ask} />
      {s.answer && <Text role="status" style={pre}>{s.answer}</Text>}
      <Text as="pre" type="code" style={pre}>{s.detail.text}</Text>
    </VStack>
  );
}

function GitDrawer({ store }) {
  const s = useStore(store), busy = Boolean(s.busy);
  const close = (open) => { if (!open) store.close(); };
  return (
    <Drawer isOpen={Boolean(s.project)} onOpenChange={close} label="Project Git" width={720} purpose="form">
      <Layout header={<DrawerHeader title={`Git · ${s.name}`} onOpenChange={close} hasDivider />}
        content={<LayoutContent padding={4}>
          <VStack gap={4}>
            <HStack gap={2} vAlign="center">
              <Button size="sm" label="Refresh" isDisabled={busy} onClick={store.refresh} />
              <Text role="status" style={pre}>{s.busy || s.notice}</Text>
            </HStack>
            {s.error && <Text role="alert" style={pre}>{s.error}</Text>}
            {s.status?.repository === false && <>
              <Text>Open the root of an existing repository, or initialize one in this folder.</Text>
              <Button label="Initialize repository" isDisabled={busy} onClick={() => store.change('init')} />
            </>}
            {s.status?.repository && <>
              <Changes s={s} store={store} />
              {s.detail && !s.detail.id && <VStack gap={2}><Heading level={3}>Staged diff</Heading><Text as="pre" type="code" style={pre}>{s.detail.text || 'No staged changes.'}</Text></VStack>}
              <VStack gap={2}>
                <Heading level={3}>Commit history</Heading>
                {!s.commits.length && !busy && <Text>No commits yet.</Text>}
                {s.commits.map((c) => <VStack key={c.id} gap={2}>
                  <HStack gap={2} wrap="wrap" vAlign="center">
                    <Button size="sm" label={c.id.slice(0, 10)} aria-label={`Inspect commit ${c.id.slice(0, 10)}`} isDisabled={busy} onClick={() => store.inspect(c.id)} />
                    <Text>{c.subject}</Text><Text type="supporting">{c.author} · {c.date.slice(0, 10)}</Text>
                  </HStack>
                  {s.detail?.id === c.id && <CommitDetails s={s} store={store} busy={busy} />}
                </VStack>)}
                {s.next !== null && <Button label="Older commits" isDisabled={busy} onClick={store.moreCommits} />}
              </VStack>
            </>}
          </VStack>
        </LayoutContent>} />
    </Drawer>
  );
}

export function mountGit(host, { store }) {
  return mountIsland(host, <GitDrawer store={store} />);
}
