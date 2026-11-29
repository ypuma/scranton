import { mountIsland } from '../islands.jsx';
import { ThinkingView } from './thinking.jsx';

// host: where the Thinking view stands in the main column; think: thinking-view.js
export function mountThinking(host, { think }) {
  return mountIsland(host, <ThinkingView think={think} />);
}
