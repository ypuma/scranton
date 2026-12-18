import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack } from '@astryxdesign/core/HStack';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { Disclosure, SheetSection } from '../shared/drawer-shell.jsx';
import { Fragment } from 'react';

export const Lines = ({ id, label, items }) => (items.length ? (
  <VStack gap={1} as="ul" className="dream-list" id={id} aria-label={label}>
    {items.map((t, i) => <Text key={i} as="li" type="supporting" display="block">{t}</Text>)}
  </VStack>
) : null);

export function Source({ label, text, title }) {
  return (
    <details className="dream-source">
      <summary>{label}</summary>
      <Text type="code" display="block" title={title}>{text}</Text>
      {title?.includes('\nsha256 ') && <Text type="supporting" display="block">{title.split('\n').at(-1)}</Text>}
    </details>
  );
}

export function Sources({ sources }) {
  return (
    <VStack gap={0.5} as="ul" className="dream-list" aria-label="Sources">
      {sources.length ? sources.map((s) => <li key={s.text}><Source {...s} /></li>)
        : <Text as="li" type="supporting">No source reported</Text>}
    </VStack>
  );
}


const EVAL_COLUMNS = [
  { key: 'engine', header: 'Engine' },
  { key: 'cohort', header: 'Cohort', renderCell: (v) => <Text type="code" title={v.cohortTitle}>{v.cohort}</Text> },
  {
    key: 'cap', header: 'Limit', renderCell: (v) => (
      <HStack gap={1} vAlign="center">
        <Text type="code">{v.cap}</Text>
        {v.incumbent && <Token size="sm" label="configured" />}
        {v.recommended && <Token size="sm" label="recommended" />}
      </HStack>
    ),
  },
  { key: 'score', header: 'Score' },
  { key: 'quality', header: 'Quality' },
  { key: 'attempts', header: 'Attempts' },
  { key: 'rounds', header: 'Rounds' },
  { key: 'result', header: 'Result' },
];

export function Evidence({ c, notes }) {
  return (
    <>
      <SheetSection id="dreams-memory-section" title="Project memory" titleId="dreams-memory-title">
        {c.memoryEmpty && <Text type="supporting" display="block" id="dreams-memory-empty">{c.memoryEmpty}</Text>}
        <VStack gap={0} as="ul" className="learning-rows" id="dreams-memory" aria-labelledby="dreams-memory-title">
          {c.memory.map((m, i) => (
            <VStack gap={1} as="li" key={i}>
              <HStack gap={2} vAlign="center" wrap="wrap"><Text display="block">{m.text}</Text><Token size="sm" label={m.score} /></HStack>
              <Text type="supporting" display="block">{m.meta}</Text>
              <Sources sources={m.sources} />
            </VStack>
          ))}
        </VStack>
        {notes}
      </SheetSection>

      <Disclosure id="dreams-phases-section" title="Sweep phases" summary="Light · REM · Deep">
        <VStack className="learning-rows" gap={0} as="ol" id="dreams-phases" aria-label="Light, REM and Deep phases">
          {c.phases.map((p) => (
            <VStack gap={0.5} as="li" key={p.phase} data-phase={p.phase}>
              <HStack gap={2}><Text weight="semibold">{p.name}</Text><Text type="code">{p.count}</Text></HStack>
              <Text display="block">{p.status}</Text>
              <Text type="supporting" display="block">{p.note}</Text>
            </VStack>
          ))}
        </VStack>
      </Disclosure>
      <Disclosure id="dreams-candidates-section" title="Candidates" summary={c.candidates.length + " scored"}>
        {c.candidatesEmpty && <Text type="supporting" display="block" id="dreams-candidates-empty">{c.candidatesEmpty}</Text>}
        <VStack className="learning-rows" gap={0} as="ul" id="dreams-candidates" aria-label="Candidates">
          {c.candidates.map((x, i) => (
            <VStack gap={1} as="li" key={i} data-eligible={String(x.eligible)}>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Text display="block">{x.text}</Text>
                <Token size="sm" label={x.gate} />
                <Token size="sm" label={x.score} />
              </HStack>
              <dl className="dream-score" aria-label="Score breakdown">
                {x.signals.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
              </dl>
              {x.reasons.length > 0 && <Lines label="Why it is held back" items={x.reasons} />}
              <Collapsible trigger={<Text type="supporting">{x.sourcesLabel}</Text>} defaultIsOpen={false}><Sources sources={x.sources} /></Collapsible>
            </VStack>
          ))}
        </VStack>
      </Disclosure>
      <Disclosure id="dreams-replay" title="Retry replay" summary={c.replay.evals.length + " comparisons"}>
        <Text type="supporting" display="block" id="dreams-replay-summary">{c.replay.summary}</Text>
        {c.replay.objective && <Text type="code" display="block" id="dreams-objective">{c.replay.objective}</Text>}
        {c.replay.evals.length > 0 && (
          <VStack id="dreams-evals-wrap" tabIndex={0} role="region" aria-label="Replay comparisons, scrolls sideways">
            <Table data={c.replay.evals} columns={EVAL_COLUMNS} idKey={(v) => `${v.engine}-${v.cohortId}-${v.cap}`} density="compact" />
          </VStack>
        )}
        {(c.replay.recs.length > 0 || c.replay.noRecs) && (
          <VStack className="learning-rows" gap={0} as="ul" id="dreams-recs" aria-label="Recommendations">
            {c.replay.recs.map((r, i) => (
              <VStack gap={0.5} as="li" key={i} title={r.title || undefined}>
                <Text display="block">{r.text}</Text>
                {r.rationale && <Text type="supporting" display="block">{r.rationale}</Text>}
              </VStack>
            ))}
            {c.replay.noRecs && <Text as="li" type="supporting" display="block">{c.replay.noRecs}</Text>}
          </VStack>
        )}
        <Lines id="dreams-replay-limits" label="Replay coverage" items={c.replay.limits} />
      </Disclosure>
      <Disclosure id="dreams-diary-section" title="Diary" summary={c.diary.length + " entries"}>
        {c.diaryEmpty && <Text type="supporting" display="block" id="dreams-diary-empty">{c.diaryEmpty}</Text>}
        <VStack className="learning-rows" gap={0} as="ol" id="dreams-diary" aria-label="Diary">
          {c.diary.map((x, i) => (
            <HStack gap={2} as="li" key={i} wrap="wrap">
              <Text type="supporting">{x.at}</Text><Text>{x.text}</Text><Text type="supporting">{x.promoted}</Text>
            </HStack>
          ))}
        </VStack>
      </Disclosure>
      <SheetSection id="dreams-limits-section" title="Coverage" titleId="dreams-limits-title">
        <Lines id="dreams-limits" label="Limitations" items={c.limits} />
      </SheetSection>
    </>
  );
}
