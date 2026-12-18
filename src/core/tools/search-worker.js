import { parentPort, workerData } from 'node:worker_threads';
import { findResults, grepResults } from './search-results.js';
import { walk, searchFiles } from './search-walk.js';

try {
  const { args, scope, ctx, tool } = workerData;
  const output = tool === 'find' ? findResults(args, ctx, scope.base) : grepResults(args, ctx);
  let incomplete;
  const warn = reason => { incomplete ??= reason; };
  const progress = () => parentPort.postMessage({ partial: output.result(null, 'worker') });
  if (tool === 'find') {
    let reportAt = 0;
    for (const { name, directory } of walk(scope, ctx, tool, warn)) {
      if (output.add(name, directory) && performance.now() >= reportAt) {
        progress();
        reportAt = performance.now() + 50;
      }
    }
  } else searchFiles(workerData, output, warn, progress);
  parentPort.postMessage({ result: output.result(incomplete, 'worker') });
} catch (error) {
  parentPort.postMessage({ error: error?.message ?? String(error) });
}
