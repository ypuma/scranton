import { useMemo, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { reviewPage } from '../../public/js/approval-review.js';
import { Disclosure } from '../shared/drawer-shell.jsx';

function Pages({ label, index, pages, move }) {
  if (pages <= 1) return null;
  return (
    <HStack className="review-pages" role="group" aria-label={label} gap={1} vAlign="center">
      <Button size="sm" label="Previous" isDisabled={!index} onClick={() => move(index - 1)} />
      <small aria-live="polite">{index + 1} / {pages}</small>
      <Button size="sm" label="Next" isDisabled={index >= pages - 1} onClick={() => move(index + 1)} />
    </HStack>
  );
}

export function ReviewText({ label, value }) {
  const [page, setPage] = useState(0);
  const { text, index, pages, escaped } = useMemo(() => reviewPage(value, page), [value, page]);
  return (
    <VStack gap={1} className="review-field">
      <HStack gap={2} vAlign="center" wrap="wrap">
        <small>{label}</small>
        <Pages label={label + ' pages'} index={index} pages={pages} move={setPage} />
      </HStack>
      {escaped && <small className="review-note">Hidden characters and backslashes are escaped.</small>}
      <pre key={index} tabIndex={0} aria-label={label} dir="ltr">{text || <em>Empty</em>}</pre>
    </VStack>
  );
}

function sizeOf(text) {
  const bytes = new TextEncoder().encode(text).length;
  let lines = text.length && !text.endsWith('\n') ? 1 : 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  return lines + (lines === 1 ? ' line · ' : ' lines · ') + bytes.toLocaleString('en-US') + ' B';
}

export function ProposedChange({ review }) {
  const [selected, select] = useState(0);
  const [expanded, expand] = useState(false);
  const edits = review?.edits;
  const content = review?.content;
  const size = useMemo(() => content == null ? null : sizeOf(content), [content]);
  if (!edits?.length && content == null) return null;
  const index = Math.min(selected, (edits?.length || 1) - 1);
  const title = edits ? 'Proposed edits' : review.replaceUnread ? 'Entire replacement' : 'Create or overwrite';
  const summary = edits ? edits.length + (edits.length === 1 ? ' replacement' : ' replacements') : size;
  return (
    <Disclosure title={title} summary={summary} onToggle={event => expand(event.currentTarget.open)}>
      {expanded && (edits ? (
        <>
          <Pages label="Replacements" index={index} pages={edits.length} move={select} />
          <VStack key={index} className="review-pair" gap={3}>
            <ReviewText label="Find" value={edits[index].oldText} />
            <ReviewText label="Replace with" value={edits[index].newText} />
          </VStack>
        </>
      ) : <ReviewText label="Entire file" value={content} />)}
    </Disclosure>
  );
}
