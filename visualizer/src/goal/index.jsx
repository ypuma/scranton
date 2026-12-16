import { Button } from '@astryxdesign/core/Button';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { formatWhen, plural, stripBidi } from '/js/format.js';
import { goalChecks } from '/js/goal-store.js';
import { CodeBlock } from '../shared/text.jsx';
import { useStore } from '../use-store.js';
import { mountIsland } from '../islands.jsx';

const count = n => Number(n).toLocaleString('en-US');
const labels = { owned: 'Check ownership', revalidate: 'Needs recheck', none: 'No backup', missing: 'Missing backup' };
function Status({ value }) {
  return <Text type="label" weight="semibold" data-goal-status={value}>
    {labels[value] || value.charAt(0).toUpperCase() + value.slice(1)}
  </Text>;
}

function Summary({ goal }) {
  const { attempts, budget, lastProgress, pause, recoverCommand, continueCommand } = goal;
  const calls = goal.history.reduce((total, a) => total + (a.calls ?? 0), 0);
  return <>
    <VStack gap={2}>
      <Text type="large" weight="semibold" id="goal-objective">{stripBidi(goal.objective)}</Text>
      <HStack gap={3} wrap="wrap" vAlign="center">
        <Status value={goal.status} />
        <Text>{plural(attempts, 'attempt')}</Text>
        <Text>{plural(calls, 'recorded call')}</Text>
        <Text>{count(budget.used)}{budget.limit != null && ' / ' + count(budget.limit)} tokens</Text>
        {budget.remaining != null && <Text>{count(budget.remaining)} left</Text>}
      </HStack>
      {budget.missing > 0 && <Text type="supporting">Usage is incomplete. Some calls lack a token count.</Text>}
      {goal.historyMissing > 0 && <Text type="supporting">Earlier attempts without a recorded run ID · {goal.historyMissing}</Text>}
      {lastProgress && <Text type="supporting">Last progress · {formatWhen(lastProgress.at)} · {stripBidi(lastProgress.reason)}</Text>}
    </VStack>
    {(pause || recoverCommand || continueCommand) && <VStack gap={2}>
      <Heading level={3}>Next steps</Heading>
      {pause?.reason && <Text>{stripBidi(pause.reason)}</Text>}
      {pause?.needed && <Text weight="medium">{stripBidi(pause.needed)}</Text>}
      {recoverCommand && <>
        <Text>Check whether the previous process has stopped before recovering this chat.</Text>
        <CodeBlock text={recoverCommand} copy="recovery command" />
      </>}
      {continueCommand && <>
        <Text type="supporting">{goal.status === 'ready' ? 'Start from the terminal' : 'Resume from the terminal after reviewing the workspace'}</Text>
        <CodeBlock text={continueCommand} copy="resume command" />
      </>}
    </VStack>}
  </>;
}

function Check({ check }) {
  const result = check.testResult, tests = result?.tests;
  const source = check.inspection ? 'Inspection only' : result ? 'Shell #' + check.testRun : check.status === 'pending' ? '' : 'Report only';
  return <VStack gap={1}>
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Status value={check.status} />
      <Text type="code">{check.id}</Text>
      <Text type="supporting">{stripBidi(check.source)}</Text>
    </HStack>
    <Text>{stripBidi(check.evidence)}</Text>
    {check.testName && <Text type="supporting">
      {check.testMatched == null ? 'Required' : check.testMatched ? 'Matched' : 'No match'} · {stripBidi(check.testName)}
    </Text>}
    {source && <Text type="supporting">
      {[source, result?.seq != null && 'event ' + result.seq,
        result && (result.exitCode == null ? result.status : 'exit ' + result.exitCode),
        tests && tests.passed + '/' + plural(tests.total, 'test') + ' passed',
        result?.truncated && 'output truncated', result?.runId].filter(Boolean).join(' · ')}
    </Text>}
  </VStack>;
}

function Checks({ goal }) {
  const { open, passed } = goalChecks(goal);
  const qa = goal.finalQA;
  return <>
    {open.length > 0 && <VStack gap={3}>
      <Heading level={3}>Unresolved checks · {open.length}</Heading>
      {open.map(c => <Check key={c.source + '/' + c.id} check={c} />)}
    </VStack>}
    {goal.milestones.length > 0 && <VStack gap={2}>
      <Heading level={3}>Milestones</Heading>
      {goal.milestones.map(m => <HStack key={m.id} gap={2} wrap="wrap" vAlign="center">
        <Text type="code">{m.id}</Text><Text>{stripBidi(m.title)}</Text><Status value={m.status} />
      </HStack>)}
    </VStack>}
    {qa && <VStack gap={2}>
      <Heading level={3}>Final QA</Heading>
      <Text type="supporting">{qa.keyword ?? 'No verdict'}{qa.revalidate && ' · Needs recheck'}{qa.scripted && ' · Scripted run'} · {qa.runId}</Text>
      {qa.report && qa.report !== goal.pause?.reason && <Text id="goal-report">{stripBidi(qa.report)}</Text>}
      {passed.map(c => <Check key={c.id} check={c} />)}
    </VStack>}
  </>;
}

function Preview({ preview, visibleFiles, moreFiles }) {
  const { attempts, totals } = preview;
  return <VStack gap={3}>
    <Text>Preview only. No files changed. Undo works one run at a time, newest first. Refresh after editing files.</Text>
    <Text weight="medium">File operations · {totals.restore} to restore · {totals.remove} to remove · {totals.changed} changed · {totals.blocked} blocked · {totals.unrestorable} unavailable</Text>
    {preview.historyMissing > 0 && <Text>Earlier attempts without a recorded run ID · {preview.historyMissing}</Text>}
    {attempts.map(row => <VStack gap={1} key={row.runId}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text weight="semibold">Attempt {row.number}</Text><Status value={row.status} />
        <Text type="supporting">{row.runId}</Text>
      </HStack>
      {row.blockedBy.length > 0 && <Text>Undo these newer runs first · {row.blockedBy.join(', ')}</Text>}
      {row.reason && <Text>{stripBidi(row.reason)}</Text>}
      {row.outsideWrites > 0 && <Text>Writes outside the workspace are excluded · {row.outsideWrites}</Text>}
      {row.files.slice(0, visibleFiles).map(file => <HStack key={file.path} gap={2} wrap="wrap" vAlign="center">
        <Status value={file.action} /><Text type="code">{stripBidi(file.path)}</Text>
        {file.reason && <Text type="supporting">{stripBidi(file.reason)}</Text>}
      </HStack>)}
      {row.files.length > visibleFiles && <Button size="sm" label={'Show more files for attempt ' + row.number} onClick={moreFiles} />}
    </VStack>)}
  </VStack>;
}

function GoalDrawer({ store, openChat }) {
  const s = useStore(store), g = s.goal;
  const close = open => { if (!open) store.close(); };
  const chat = () => { store.close(); openChat({ project: g.projectId, chat: g.chatId }); };
  const idle = g && !['running', 'owned'].includes(g.status);
  return <Drawer isOpen={Boolean(s.project)} onOpenChange={close} label="Project goal" width={680}>
    <Layout header={<DrawerHeader title={'Goal · ' + s.name} onOpenChange={close} hasDivider />}
      content={<LayoutContent padding={4}>
        <VStack gap={4} id="goal-panel">
          <HStack gap={2} vAlign="center" wrap="wrap">
            {g && openChat && <Button label="Open goal chat" size="sm" onClick={chat} />}
            <Button label="Refresh" size="sm" isDisabled={Boolean(s.busy)} onClick={store.refresh} />
            {g?.history.length > 0 && idle && !s.projectBusy && <Button label={s.preview ? 'Check files again' : 'Preview undo'} size="sm" isDisabled={Boolean(s.busy)} onClick={store.preview} />}
            {s.busy && <Text role="status">{s.busy}</Text>}
          </HStack>
          {idle && s.projectBusy && <Text type="supporting">Undo preview is available once the other project chats are idle.</Text>}
          {s.error && <Text role="alert">{s.error}</Text>}
          {s.preview && <><Preview preview={s.preview} visibleFiles={s.visibleFiles} moreFiles={store.moreFiles} /><Divider /></>}
          {g && <>
            <Summary goal={g} />
            <Checks goal={g} />
            {g.history.length > 0 && <VStack gap={3}>
              <Divider />
              <Heading level={3}>Attempt history</Heading>
              {[...g.history].reverse().map(a => <VStack key={a.runId} gap={1}>
                <HStack gap={2} wrap="wrap" vAlign="center">
                  <Text weight="semibold">Attempt {a.number}</Text><Status value={a.status} />
                  <Text>{count(a.tokens)} tokens{a.missing ? ' (incomplete)' : ''}</Text>
                  {a.calls != null && <Text>{plural(a.calls, 'call')}</Text>}
                </HStack>
                <Text type="supporting">{a.startedAt && formatWhen(a.startedAt) + ' · '}{a.runId}</Text>
                {a.summary && <Text>{stripBidi(a.summary)}</Text>}
              </VStack>)}
            </VStack>}
          </>}
        </VStack>
      </LayoutContent>} />
  </Drawer>;
}

export function mountGoal(host, deps) {
  return mountIsland(host, <GoalDrawer {...deps} />);
}
