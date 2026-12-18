import { diagnosticOutput } from './diagnostic-output.js';
import { killTree } from './process-tree.js';

const RESPONSE_CHARS = 1024 * 1024;

// Keep the *whole* protocol document or reject it. A moving tail can turn a
// truncated response into a different, apparently successful JSON object.
function responseReader() {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks = [];
  let chars = 0, problem;
  function read(chunk) {
    if (problem) return;
    let text;
    try { text = decoder.decode(chunk, { stream: chunk !== undefined }); }
    catch { problem = 'returned invalid UTF-8'; return; }
    if (!text) return;
    if ((chars += text.length) > RESPONSE_CHARS) {
      chunks.length = 0;
      problem = 'exceeded the response limit';
    } else chunks.push(text);
  }
  return {
    read,
    finish(label, error) {
      read();
      if (error || problem) return { value: null, error: error ?? label + ' ' + problem };
      try {
        const value = JSON.parse(chunks.join(''));
        if (value) return { value, error: null };
      } catch {}
      return { value: null, error: label + ' returned invalid JSON' };
    },
  };
}

// A guarded Python worker uses stdin as a liveness lease. Close it before
// escalating. Never signal a numeric process group once its leader has exited.
export function monitorPipelineChild(child, {
  label = 'Pipeline command', timeoutMs, timeoutMessage, signal, guarded = false,
  graceMs = 1000, drainMs = 250, diagnosticValues = [], onStderr,
} = {}) {
  return new Promise(resolve => {
    const response = responseReader();
    const diagnostics = diagnosticOutput(diagnosticValues, { onLines: onStderr });
    let error, deadline, grace, drain, exited = false, settled = false;
    function stop(reason) {
      if (settled || error) return;
      error = reason;
      if (exited) return;
      if (guarded) child.stdin.end();
      const terminate = () => { if (!exited && !settled) void killTree(child); };
      if (guarded && graceMs > 0) grace = setTimeout(terminate, graceMs);
      else terminate();
    }
    const abort = () => stop(label + ' cancelled');
    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      clearTimeout(drain);
      signal?.removeEventListener('abort', abort);
      resolve({ code, stderr: diagnostics.finish(), ...response.finish(label, error) });
    }
    child.stdin.on('error', () => {});
    child.stdout.on('data', response.read);
    child.stderr.on('data', diagnostics.write);
    child.stdout.on('error', () => stop(label + ' output interrupted'));
    child.stderr.on('error', () => {});
    child.on('error', () => { error ??= label + ' could not start'; });
    child.once('close', finish);
    child.once('exit', code => {
      exited = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      // close waits for inherited file descriptors. Give Node time to consume
      // buffered output, then release our end even if another child kept a pipe.
      drain = setTimeout(() => {
        for (const stream of child.stdio) stream?.destroy();
        finish(code);
      }, drainMs);
    });
    if (timeoutMs != null) deadline = setTimeout(() => stop(timeoutMessage ?? label + ' timed out'), timeoutMs);
    if (!guarded) child.stdin.end();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}
