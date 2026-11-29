// The board in the islands (.enma/live-activity-contract.md section 5): five columns, one card per milestone or
// pipeline step, drawn from the board model activity-model.js derives. A card's opened criteria stay open while the board is drawn again; another kind of board starts closed.
import { useEffect, useState } from 'react';
import { BOARD_COLUMNS } from '/js/activity-model.js';
import { STATUS_GLYPH } from '/js/pipeline.js';
import { GATE_MARK, GATE_WORD, attemptText, cardTone } from '/js/board.js';

function Card({ c, kind, open, onToggle }) {
  const attempt = attemptText(c, kind);
  const n = c.criteria.length;
  return (
    <li className="card" data-card={c.id} data-loud={String(c.loud)}>
      <div className="card-head">
        <span className="card-id mono" title={c.id}>{c.id}</span>
        <span className="badge card-state" data-tone={cardTone(c)}>{c.state}</span>
      </div>
      <p className="card-title">{c.title}</p>
      {c.note && <p className="card-note">{c.note}</p>}
      {c.reason && <p className="card-reason"><b>last failure </b>{c.reason}</p>}
      {c.check && <p className="card-reason card-check"><b>{`${c.check.word.toLowerCase()}${c.check.how ? `, ${c.check.how}` : ''} `}</b>{c.check.reason}</p>}
      {c.agents.length > 0 && (
        <ul className="card-agents" aria-label="Working on it">
          {c.agents.map((a) => (
            <li key={a.id}>
              <span className="card-glyph" aria-hidden="true">{STATUS_GLYPH[a.status] ?? '○'}</span>
              <span className="card-agent mono" title={a.about ?? a.id}>{a.name ?? a.id}</span>
              <span className="card-line" title={a.line}>{a.line}</span>
            </li>
          ))}
        </ul>
      )}
      {(attempt || c.gates.length > 0) && (
        <div className="card-foot">
          {attempt && <span className="card-attempt mono">{attempt}</span>}
          {c.gates.length > 0 && (
            <span className="card-gates">
              {c.gates.map((g) => (
                <span key={g.name} className="card-gate" data-result={g.result} title={`${g.full ?? g.name}: ${GATE_WORD[g.result] ?? g.result}`}>
                  <span aria-hidden="true">{GATE_MARK[g.result] ?? '○'}</span>{` ${g.name}`}<span className="sr-only">{` ${GATE_WORD[g.result] ?? g.result}`}</span>
                </span>
              ))}
            </span>
          )}
        </div>
      )}
      {(n > 0 || c.description) && (
        <details className="card-more" open={open} onToggle={(ev) => onToggle(ev.currentTarget.open)}>
          <summary>{n ? `${n} ${kind === 'step' ? 'criteri' : 'acceptance criteri'}${n === 1 ? 'on' : 'a'}` : 'Description'}</summary>
          {c.description && <p className="card-desc">{c.description}</p>}
          {n > 0 && <ul className="card-criteria">{c.criteria.map((x) => <li key={x}>{x}</li>)}</ul>}
        </details>
      )}
    </li>
  );
}

// b: the board model; name: what its columns are labelled against (several boards may be on a page)
export function Board({ b, name = 'board' }) {
  const [open, setOpen] = useState(() => new Set());
  // another kind of board (milestones, steps): nothing of the other stays open
  useEffect(() => setOpen(new Set()), [b.kind]);
  const toggle = (id, on) => setOpen((prev) => {
    if (prev.has(id) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  return (
    <>
      {b.notice?.text && <p className="board-notice" role="status" aria-live="polite" data-loud={String(Boolean(b.notice.loud))}>{b.notice.text}</p>}
      {!b.empty && (
        <div className="board-cols">
          {BOARD_COLUMNS.map((col) => {
            const list = b.columns.find((c) => c.id === col.id)?.cards ?? [];
            return (
              <section key={col.id} className="board-col" data-column={col.id} data-empty={String(!list.length)} aria-labelledby={`${name}-col-${col.id}`}>
                <header className="board-col-head"><h3 id={`${name}-col-${col.id}`}>{col.label}</h3><span className="board-count mono">{String(list.length)}</span></header>
                <ol className="board-cards">{list.map((c) => <Card key={c.id} c={c} kind={b.kind} open={open.has(c.id)} onToggle={(on) => toggle(c.id, on)} />)}</ol>
              </section>
            );
          })}
        </div>
      )}
      {b.note && <p className="board-note">{b.note}</p>}
      {b.empty && <p className="placeholder board-empty">{b.empty}</p>}
    </>
  );
}
