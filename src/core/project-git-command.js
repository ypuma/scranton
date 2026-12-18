import { isUtf8 } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { STATUS_LIMIT } from './git-status.js';
import { safeTerminal } from './cli-live.js';
import { childEnv, launch } from './tools/process.js';

export const gitError = (status, message) => Object.assign(new Error(message), { status });
const writes = new Set(['add', 'reset', 'init', 'commit']);

// With --raw --patch -z, two NULs separate the identity records from
// the displayed patch. Only the latter may be clipped. The separator may
// straddle stdout chunks.
export function captureGitOutput(cap, indexed = false) {
  const chunks = [];
  let bytes = 0, patchAt = indexed ? null : 0, truncated = false;
  return {
    add(chunk) {
      if (truncated || !chunk.length) return false;
      if (patchAt === null) {
        const split = chunks.at(-1)?.at(-1) === 0 && chunk[0] === 0;
        const pos = split ? -1 : chunk.indexOf('\0\0');
        if (split || pos >= 0) patchAt = bytes + pos + 2;
      }
      const limit = patchAt === null || patchAt > STATUS_LIMIT + 1 ? STATUS_LIMIT + 1 : patchAt + cap;
      const keep = Math.min(chunk.length, limit - bytes);
      if (keep) chunks.push(chunk.subarray(0, keep));
      bytes += keep;
      truncated = keep < chunk.length;
      return truncated;
    },
    finish(exact) {
      if (indexed && bytes && (patchAt === null || patchAt > STATUS_LIMIT + 1)) {
        if (truncated) throw gitError(413, 'Staged changes exceed the review limit.');
        throw gitError(409, 'Incomplete staged changes. Refresh the repository.');
      }
      const raw = Buffer.concat(chunks, bytes);
      const header = raw.subarray(0, Math.max(0, patchAt - 1));
      if ((exact && !isUtf8(raw)) || (indexed && !isUtf8(header))) {
        throw gitError(409, 'Git reported a path that is not valid UTF-8. Review it in a terminal.');
      }
      const body = raw.subarray(patchAt ?? 0);
      const text = truncated ? new StringDecoder('utf8').write(body) : body.toString('utf8');
      return { text, truncated, ...(indexed ? { records: header.toString('utf8') } : {}) };
    },
  };
}

export function gitCommand(root, { env: source = process.env, signal }) {
  const env = childEnv(source, { projectGit: true });
  // A caller inside a hook or worktree must never redirect another project's index.
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k) && !/^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$/i.test(k)) delete env[k];
  Object.assign(env, { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_NO_LAZY_FETCH: '1' });
  const prefix = ['--no-pager', '--literal-pathspecs', '--no-optional-locks', '-C', root,
    '-c', 'core.fsmonitor=false', '-c', 'color.ui=false'];

  return async function git(argv, { cap = 2 ** 20, patch = false, indexed = false, missing = false, exact = false } = {}) {
    const mutating = writes.has(argv[0]);
    const overflow = new AbortController();
    const context = { env, signal: signal ? AbortSignal.any([signal, overflow.signal]) : overflow.signal };
    const output = captureGitOutput(cap, indexed);
    let diagnostic = Buffer.alloc(0);
    const onStdout = chunk => {
      // Never interrupt a commit or hook just because it is verbose.
      if (output.add(chunk) && !mutating) overflow.abort();
    };
    const onStderr = chunk => { diagnostic = Buffer.concat([diagnostic, chunk]).subarray(-12288); };
    let result;
    try {
      result = await launch('git', [...prefix, ...argv], context, {
        cwd: root, projectGit: true, timeout: argv[0] === 'commit' ? 180 : 60, onStdout, onStderr,
        exitDrainMs: mutating ? 250 : undefined,
      });
    } catch (error) {
      if (signal?.aborted) throw gitError(409, 'Command aborted.');
      if (error.code === 'ENOENT') throw gitError(503, 'Git was not found on PATH.');
      throw gitError(409, 'Git could not start.');
    }
    const clipped = overflow.signal.aborted && !signal?.aborted && (!result.reason || result.reason === 'Command aborted');
    if (result.reason && !clipped) {
      const advice = mutating ? ' Check the current files and history before retrying.' : '';
      throw gitError(409, result.reason + '.' + advice);
    }
    if (clipped && !patch) throw gitError(413, 'Git output exceeds the display limit.');
    if (result.code !== 0 && !clipped) {
      if (missing && result.code === 1) return null;
      const message = diagnostic.toString('utf8') || (indexed ? '' : output.finish(false).text);
      throw gitError(409, safeTerminal(message.trim().slice(-3000)) || 'Git did not finish.');
    }
    const captured = output.finish(exact);
    const { text, truncated } = captured;
    if (patch && truncated) return { ...captured, text: text + '\n[Diff truncated]\n' };
    if (patch) return captured;
    return text + (truncated ? '\n[Git output truncated]\n' : '');
  };
}
