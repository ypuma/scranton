import { mountIsland } from '../islands.jsx';
import { SteerComposer } from './steer-composer.jsx';
import { Followup } from '../thread/followup.jsx';

// The composers under the transcript: hosts { followup, steer } and their stores (thread.js's composer with
// context-store.js for the context line, and chat-steer.js). The Messages tab draws its own (src/activity-panel/).
export function mountComposers(hosts, { followup, context, steer }) {
  const roots = [];
  if (hosts.followup) roots.push(mountIsland(hosts.followup, <Followup composer={followup} context={context} />));
  // under the transcript, in the older column (as wide as the conversation reads)
  if (hosts.steer) {
    roots.push(mountIsland(hosts.steer, <SteerComposer store={steer} label="Message a running agent" placeholder="Message a running agent..."
      style={{ margin: 'var(--s3) var(--gutter) 0', maxWidth: 'min(56rem, var(--read, 56rem))' }} />));
  }
  return roots;
}
