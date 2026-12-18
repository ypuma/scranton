// All model and source content stays plain text, including quoted evidence.
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { SheetSection } from '../shared/drawer-shell.jsx';
import { dialogTrigger } from '../shared/focus.js';
import { Source, Sources } from './evidence.jsx';

function Quotes({ quotes }) {
  return (
    <VStack className="dream-list" gap={2} as="ul" aria-label="Quoted evidence">
      {quotes.map((q, i) => (
        <VStack gap={1} as="li" key={i} data-role={q.role}>
          <HStack><Token size="sm" label={q.label} /></HStack>
          <blockquote className="dream-quote">{q.quote}</blockquote>
          {q.meta && <Source label={q.source} title={q.title || undefined} text={q.meta} />}
        </VStack>
      ))}
    </VStack>
  );
}

function NoteSide({ side }) {
  return (
    <VStack gap={1} className="dream-side">
      <Text type="label">{side.label}</Text>
      {side.notes.length ? side.notes.map((n, i) => (
        <VStack gap={0.5} key={i}>
          {n.head && <Text weight="semibold">{n.head}</Text>}
          {n.text && <Text display="block" className="dream-literal">{n.text}</Text>}
        </VStack>
      )) : <Text type="supporting">{side.empty}</Text>}
    </VStack>
  );
}

export function Proposal({ p, store, primary }) {
  return (
    <SheetSection id="dreams-proposal" title="Pending proposal" titleId="dreams-proposal-title">
      <Text display="block" id="dreams-proposal-summary" className="dream-literal">{p.summary}</Text>
      <Text type="code" display="block" id="dreams-proposal-meta">{p.meta}</Text>
      <Text type="supporting" display="block" id="dreams-proposal-note">{p.note}</Text>
      <VStack gap={0} as="ol" className="learning-rows" id="dreams-ops" aria-label="Proposed changes">
        {p.ops.map((op, i) => (
          <VStack gap={2} as="li" key={i} data-action={op.action}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Token size="sm" label={op.head[0]} />
              {op.head.slice(1, -1).map((t) => <Token key={t} size="sm" label={t} />)}
              <Text weight="semibold">{op.head.at(-1)}</Text>
            </HStack>
            <HStack gap={2} wrap="wrap"><NoteSide side={op.before} /><NoteSide side={op.after} /></HStack>
            <Text type="supporting" display="block">{op.why}</Text>
            {op.quotes.length ? <Quotes quotes={op.quotes} /> : <Text type="supporting">{op.noQuote}</Text>}
          </VStack>
        ))}
      </VStack>
      <HStack gap={2} hAlign="end" wrap="wrap">
        <Button id="dreams-reject" size="sm" label="Reject" aria-haspopup="dialog" isDisabled={p.rejectDisabled} onClick={dialogTrigger(store.reject)} />
        <Button id="dreams-apply-proposal" size="sm" variant={primary ? 'primary' : undefined} label="Apply proposal" aria-haspopup="dialog" isDisabled={p.applyDisabled} onClick={dialogTrigger(store.apply)} />
      </HStack>
    </SheetSection>
  );
}

export function Notes({ r }) {
  return (
    <>
      <h4 id="dreams-notes-title">Accepted notes</h4>
      {r.notesEmpty && <Text type="supporting" display="block" id="dreams-notes-empty">{r.notesEmpty}</Text>}
      <VStack gap={0} as="ul" className="learning-rows" id="dreams-notes" aria-labelledby="dreams-notes-title">
        {r.notes.map((n, i) => (
          <VStack gap={1} as="li" key={i}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              {n.head.length > 1 && <Token size="sm" label={n.head[0]} />}
              <Text weight="semibold">{n.head.at(-1)}</Text>
            </HStack>
            {n.text && <Text display="block" className="dream-literal">{n.text}</Text>}
            {n.meta && <Text type="supporting" display="block">{n.meta}</Text>}
            {n.quotes.length > 0 && <Collapsible trigger={<Text type="supporting">Where it came from</Text>} defaultIsOpen={false}><Quotes quotes={n.quotes} /></Collapsible>}
            {n.sources.length > 0 && <Sources sources={n.sources} />}
          </VStack>
        ))}
      </VStack>
      <Text type="supporting" display="block">
        New runs may receive these notes when sources still match and space permits. The current task and project instructions take priority.
      </Text>
    </>
  );
}
