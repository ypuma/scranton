import { mountIsland } from '../islands.jsx';
import { PipelineView } from './pipeline-view.jsx';

// host: where the pipeline chat's main area stands; view: pipeline-view.js; boards: activity-store.js;
// onStart(): the empty state's Start a run
export function mountPipeline(host, { view, boards, onStart, openChanges }) {
  return mountIsland(host, <PipelineView view={view} boards={boards} onStart={onStart} openChanges={openChanges} />);
}
