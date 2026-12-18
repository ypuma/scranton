import { diagnosticOutput } from '../core/diagnostic-output.js';
import { knownSecrets, maskDiagnostic } from '../core/diagnostic-secrets.js';
import { killTree } from '../core/process-tree.js';
import { clearStopForLease, ownerRevision, releaseRunLease, stopForLease, unresolvedCleanup } from '../core/run-lease.js';

const mismatch = () => Object.assign(Error('Run ownership changed. Check again.'), { status: 409 });

function output(child, secrets) {
  const notes = new Set();
  const note = text => { if (notes.size < 8) notes.add(text); };
  function watch(stream) {
    const pipe = diagnosticOutput(secrets, { limit: 4096 });
    stream?.on('data', pipe.write);
    stream?.on('error', () => note('Output interrupted.'));
    return pipe;
  }
  const out = watch(child.stdout), err = watch(child.stderr);
  function tail() {
    // Preserve the cause even when the last thing printed is a long progress log.
    const a = out.finish(), b = err.finish();
    const c = maskDiagnostic([...notes].join('\n'), secrets).slice(-1024);
    const space = 4096 - c.length - Number(!!c) - Number(!!a && !!b);
    const keep = Math.min(b.length, space - Math.min(a.length, 1024));
    return [a ? a.slice(keep - space) : '', keep ? b.slice(-keep) : '', c]
      .map(s => s.replace(/^[\uDC00-\uDFFF]/, '')).filter(Boolean).join('\n');
  }
  return { note, tail };
}

// One owner per child. Exit ends control immediately. Completion follows
// drainage of both pipes, or a bounded wait if descendants inherited them.
export function superviseTeam({ hive, lease, child, info, env, removeRequest, onExit }) {
  const { note, tail } = output(child, [...knownSecrets(env), lease.token]);
  const { promise: done, resolve } = Promise.withResolvers();
  let exited = false, finished = false, refused = false, began = false, stopRequested = false;
  let poll, kill, deadline, drain;
  function verify(current) {
    if (exited || !current?.token || current.token !== lease.token || current.runId !== info.runId) throw mismatch();
  }

  function send(initial = false) {
    if (exited) return;
    try {
      stopForLease(hive, current => {
        if (!current) return false; // released, but the child can still hang on exit
        verify(current);
      });
    } catch (error) {
      if (error.status === 409) {
        clearInterval(poll);
        if (initial) throw error;
      } else note('Could not write the stop request. Retrying.');
    }
  }

  function stop(delay, closing = false) {
    if (exited) return done;
    send(!closing);
    stopRequested = true;
    poll ??= setInterval(send, 250);
    const until = performance.now() + delay;
    if (!deadline || until < deadline) {
      clearTimeout(kill);
      deadline = until;
      kill = setTimeout(() => {
        deadline = null;
        if (!exited) void killTree(child).catch(() => note('Could not stop the child process.'));
      }, delay);
    }
    return done;
  }

  child.on('message', message => {
    if (message?.token !== lease.token) return;
    if (message.type === 'scranton-startup-refused') refused = true;
    if (['scranton-startup-begun', 'scranton-guard-registered'].includes(message.type)) began = true;
  });
  const beat = () => { if (child.stdin?.writable && !child.stdin.destroyed) child.stdin.write('heartbeat\n'); };
  child.stdin?.on('error', () => { /* The child watches for EOF. */ });
  const timer = setInterval(beat, 1000);
  beat();

  function stopSending() {
    if (exited) return;
    exited = true;
    clearTimeout(kill);
    clearInterval(poll);
    clearInterval(timer);
    try { removeRequest(); } catch { note('Could not remove the launch request.'); }
    try { clearStopForLease(hive, lease.token); } catch { note('Could not remove the stop request.'); }
  }

  function settle(code, signal, noWork, attempt = 0) {
    let warning;
    if (noWork && !began) {
      try { releaseRunLease(hive, lease.token); }
      catch {
        if (attempt < 2) {
          setTimeout(() => settle(code, signal, true, attempt + 1), 100 * (attempt + 1));
          return;
        }
        warning = 'Could not release the chat after startup failed. Check the storage and retry release.';
        note(warning);
      }
    }
    const { runId, startedAt, mode, request } = info;
    try {
      onExit({ runId, startedAt, mode, request, exitCode: code ?? 1, finishedAt: new Date().toISOString(),
        ...(signal && { signal }), ...(stopRequested && { stopRequested }), outputTail: tail() }, warning);
    } finally { resolve(); }
  }

  function finish(code, signal, closed = false) {
    if (finished) return;
    finished = true;
    clearTimeout(drain);
    stopSending();
    settle(code, signal, !child.pid || (closed && refused));
  }

  child.on('error', error => {
    note(error.message);
    if (!child.pid) finish(null);
  });
  child.once('exit', (code, signal) => {
    if (finished) return;
    stopSending();
    drain = setTimeout(() => {
      const cause = 'Run process exited with open output pipes and descendant cleanup is unverified.';
      note(cause);
      try { unresolvedCleanup(hive, lease.token, cause); }
      catch { note('Could not record the cleanup warning. Check the chat before restarting.'); }
      finish(code, signal);
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      if (child.connected) child.disconnect();
      child.unref?.();
    }, 1000);
  });
  child.once('close', (code, signal) => finish(code, signal, true));

  return { info: { ...info, pid: child.pid, revision: ownerRevision(lease, 'active') }, get exited() { return exited; }, verify, stop };
}
