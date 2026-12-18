import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { DrawerShell, SheetSection, Disclosure, focusField } from '../shared/drawer-shell.jsx';
import { formatWhen, plural, stripBidi } from '/js/format.js';
import { goalChecks } from '/js/goal-store.js';
import { CodeBlock, CopyButton } from '../shared/text.jsx';
import { useStore } from '../use-store.js';
import { mountIsland } from '../islands.jsx';

const count = n => Number(n).toLocaleString('en-US');
const labels = { owned: 'Check ownership', revalidate: 'Needs recheck', none: 'No backup', missing: 'Missing backup' };
function Status({ value }) {
  return <Text type="label" weight="semibold" data-goal-status={value}>
    {labels[value] || value.charAt(0).toUpperCase() + value.slice(1)}
  </Text>;
}

function Summary({ goal, openChecks, stale }) {
  const { attempts, budget, lastProgress, pause, recoverCommand, continueCommand } = goal;
  const calls = goal.history.reduce((total, a) => total + (a.calls ?? 0), 0);
  return <>
    <SheetSection id="goal-overview" title="Objective">
      <Text type="large" weight="semibold" id="goal-objective">{stripBidi(goal.objective)}</Text>
      <HStack className="goal-facts" gap={3} vAlign="center" wrap="wrap">
        <Status value={goal.status} />
        <Text>{plural(attempts, 'attempt')}</Text>
        <Text>{plural(calls, 'recorded call')}</Text>
        {openChecks > 0 && <button type="button" onClick={() => focusField(document.getElementById('goal-checks'))}>
          {plural(openChecks, 'open check')}
        </button>}
      </HStack>
      <VStack gap={1} className="goal-budget">
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Text weight="medium">{count(budget.used)}{budget.limit != null && ' / ' + count(budget.limit)} tokens</Text>
          {budget.remaining != null && <Text type="supporting">{count(budget.remaining)} left</Text>}
        </HStack>
        {budget.limit > 0 && <ProgressBar variant="neutral" label="Goal token usage" isLabelHidden
          max={budget.limit} value={Math.min(budget.used, budget.limit)} />}
      </VStack>
      {budget.missing > 0 && <Text type="supporting">Usage is incomplete. Some calls lack a token count.</Text>}
      {goal.historyMissing > 0 && <Text type="supporting">Earlier attempts without a recorded run ID · {goal.historyMissing}</Text>}
      {lastProgress && <Text type="supporting">Last progress · {formatWhen(lastProgress.at)} · {stripBidi(lastProgress.reason)}</Text>}
    </SheetSection>
    {(pause || recoverCommand || continueCommand) && <SheetSection id="goal-next" title="Next steps">
      {pause?.reason && <Text>{stripBidi(pause.reason)}</Text>}
      {pause?.needed && <Text weight="medium">{stripBidi(pause.needed)}</Text>}
      {!stale && recoverCommand && <>
        <Text>Check whether the previous process has stopped before recovering this chat.</Text>
        <CodeBlock text={recoverCommand} copy="recovery command" />
      </>}
      {!stale && continueCommand && <>
        <Text type="supporting">{goal.status === 'ready' ? 'Start from the terminal' : 'Resume from the terminal after reviewing the workspace'}</Text>
        <CodeBlock text={continueCommand} copy="resume command" />
      </>}
    </SheetSection>}
  </>;
}

function Check({ check }) {
  const result = check.testResult, tests = result?.tests;
  const source = check.inspection ? 'Inspection only' : result ? 'Shell #' + check.testRun : check.status === 'pending' ? '' : 'Report only';
  const detail = { untyped: 'Ambiguous titles · Use --test-reporter=tap', multiple: 'Multiple reports · Run one test command',
    failed: 'Test failures observed', empty: 'No passing tests observed' }[result?.testReport];
  const reference = result?.runId && result.seq != null && [check.id, result.runId, 'event ' + result.seq, source,
    result.exitCode == null ? result.status : 'exit ' + result.exitCode].join(' · ');
  return <VStack gap={1} className="goal-check">
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Status value={check.status} />
      <Text type="code">{check.id}</Text>
      <Text type="supporting">{stripBidi(check.source)}</Text>
      {reference && <CopyButton text={reference} what={'reference for ' + check.id} />}
    </HStack>
    <Text>{stripBidi(check.evidence)}</Text>
    {check.testName && <Text type="supporting">
      {check.testMatched == null ? 'Required' : check.testMatched ? 'Matched' : 'No match'} · {stripBidi(check.testName)}
    </Text>}
    {source && <Text type="supporting">
      {[source, result?.seq != null && 'event ' + result.seq,
        result && (result.exitCode == null ? result.status : 'exit ' + result.exitCode),
        tests && tests.passed + '/' + plural(tests.total, 'test') + ' passed',
        detail || (!tests && result?.status === 'ok' && result.exitCode === 0 && 'Exit code only'),
        result?.truncated && 'output truncated', result?.runId].filter(Boolean).join(' · ')}
    </Text>}
  </VStack>;
}

function Checks({ goal, open, passed }) {
  const qa = goal.finalQA;
  return <SheetSection id="goal-checks" title="Verification">
    {open.length > 0 && <VStack gap={2}>
      <h4>Unresolved checks · {open.length}</h4>
      {open.map(c => <Check key={c.source + '/' + c.id} check={c} />)}
    </VStack>}
    {goal.milestones.length > 0 && <VStack gap={2}>
      <h4>Milestones</h4>
      {goal.milestones.map(m => <HStack key={m.id} gap={2} wrap="wrap" vAlign="center" className="goal-row">
        <Text type="code">{m.id}</Text><Text>{stripBidi(m.title)}</Text><Status value={m.status} />
      </HStack>)}
    </VStack>}
    {qa && <VStack gap={2}>
      <h4>Final QA</h4>
      <Text type="supporting">{qa.keyword ?? 'No verdict'}{qa.revalidate && ' · Needs recheck'}{qa.scripted && ' · Scripted run'} · {qa.runId}</Text>
      {qa.report && qa.report !== goal.pause?.reason && <Text id="goal-report">{stripBidi(qa.report)}</Text>}
      {passed.length > 0 && <Disclosure title="Passed checks" summary={count(passed.length)}>
        {passed.map(c => <Check key={c.id} check={c} />)}
      </Disclosure>}
    </VStack>}
    {!qa && !open.length && !goal.milestones.length && <Text type="supporting">No checks reported yet.</Text>}
  </SheetSection>;
}

function Preview({ preview, visibleFiles, moreFiles }) {
  const { attempts, totals } = preview;
  const limit = row => visibleFiles[row.runId] ?? 50;
  useEffect(() => {
    const target = document.getElementById('goal-preview');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'start' });
  }, [preview]);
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
      {row.files.slice(0, limit(row)).map(file => <HStack key={file.path} gap={2} wrap="wrap" vAlign="center">
        <Status value={file.action} /><Text type="code">{stripBidi(file.path)}</Text>
        {file.reason && <Text type="supporting">{stripBidi(file.reason)}</Text>}
      </HStack>)}
      {row.files.length > limit(row) && <Button size="sm" label={'Show more files for attempt ' + row.number} onClick={() => moreFiles(row.runId)} />}
    </VStack>)}
  </VStack>;
}

function History({ goal }) {
  return <SheetSection id="goal-history" title="Attempt history">
    {[...goal.history].reverse().map(a => (
      <Disclosure key={a.runId} title={'Attempt ' + a.number} summary={labels[a.status] ?? a.status}>
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Text>{count(a.tokens)} tokens{a.missing ? ' (incomplete)' : ''}</Text>
          {a.calls != null && <Text>{plural(a.calls, 'call')}</Text>}
          {a.outsideWrites > 0 && <Text data-tone="warn">{plural(a.outsideWrites, 'outside write')}</Text>}
        </HStack>
        <Text type="supporting">{a.startedAt && formatWhen(a.startedAt) + ' · '}{a.runId}</Text>
        {a.summary && <Text>{stripBidi(a.summary)}</Text>}
      </Disclosure>
    ))}
  </SheetSection>;
}

function GoalDrawer({ store, openChat }) {
  const s = useStore(store), g = s.goal;
  const chat = () => { store.close(); openChat({ project: g.projectId, chat: g.chatId }); };
  const history = Boolean(g?.history.length);
  const busy = s.projectBusy || ['running', 'owned'].includes(g?.status);
  const checks = g && goalChecks(g);
  const sections = g ? [
    ['goal-overview', 'Overview'],
    ...(g.pause || g.recoverCommand || g.continueCommand ? [['goal-next', 'Next steps']] : []),
    ['goal-checks', 'Checks'],
    ...(history ? [['goal-preview', 'Files'], ['goal-history', 'History']] : []),
  ] : [];
  const footer = (
    <VStack gap={2} className="sheet-status">
      <VStack gap={0} className="sheet-status-copy">
        <Text role="status">{s.busy}</Text>
        <Text role="alert">{s.stale ? 'Showing the last report. ' + s.stale : s.error}</Text>
      </VStack>
      <HStack gap={2} vAlign="center" wrap="wrap" className="goal-actions">
        <Button label="Refresh" size="sm" isDisabled={Boolean(s.busy)} onClick={store.refresh} />
        {history && <Button label={s.preview ? 'Check files again' : 'Preview undo'} size="sm"
          isDisabled={Boolean(s.busy || busy || s.stale)} aria-describedby="goal-preview" onClick={store.preview} />}
        {g && openChat && <Button label="Open goal chat" variant="primary" size="sm" onClick={chat} />}
      </HStack>
    </VStack>
  );
  return <DrawerShell id="goal-dialog" label="Project goal" title={'Goal · ' + stripBidi(s.name)}
    icon="M8 1.5a6.5 6.5 0 1 0 6.5 6.5M8 5a3 3 0 1 0 3 3M8 8l6.5-6.5M12 1.5v2.5h2.5"
    width={680} open={Boolean(s.project)} onClose={store.close} sections={sections} footer={footer}>
    {g && <VStack gap={3} id="goal-panel">
      <Summary goal={g} openChecks={checks.open.length} stale={s.stale} />
      <Checks goal={g} {...checks} />
      {history && <>
        <SheetSection id="goal-preview" title="Files and backups">
          {s.preview
            ? <Preview preview={s.preview} visibleFiles={s.visibleFiles} moreFiles={store.moreFiles} />
            : <Text type="supporting">{busy ? 'Undo preview is available once all project chats are idle.'
                : s.stale ? 'Refresh the goal before comparing files.'
                : 'Preview undo to compare recorded backups with the workspace. No files will change.'}</Text>}
        </SheetSection>
        <History goal={g} />
      </>}
    </VStack>}
  </DrawerShell>;
}

export function mountGoal(host, deps) {
  return mountIsland(host, <GoalDrawer {...deps} />);
}
