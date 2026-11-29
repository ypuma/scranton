// The board sheet the run rail opens, drawn from activity-store.js (the Dashboard's and a pipeline chat's boards
// are drawn in their own views).
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { VStack } from '@astryxdesign/core/VStack';
import { useStore } from '../use-store.js';
import { Board } from '../shared/board.jsx';

// the whole board, from the run rail: a wide sheet over the page
export function BoardSheet({ store }) {
  const s = useStore(store);
  return (
    <Dialog isOpen={s.sheet} onOpenChange={(open) => { if (!open) store.closeSheet(); }} width="min(84rem, calc(100vw - 2rem))" id="board-dialog" aria-labelledby="board-dialog-title">
      <VStack gap={3} padding={4}>
        <DialogHeader title={<span id="board-dialog-title">Board</span>} subtitle={<span id="board-dialog-aside" title={s.summary}>{s.summary}</span>}
          onOpenChange={(open) => { if (!open) store.closeSheet(); }} />
        <div className="board" id="board-dialog-body">{s.sheet && s.rv && <Board b={s.rv.board} name="board-dialog" />}</div>
      </VStack>
    </Dialog>
  );
}
