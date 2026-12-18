import fs from 'node:fs';
import path from 'node:path';
import { spawn as directSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { childEnv } from './environment.js';
import { killTree } from '../process-tree.js';
import { resolveToolPath } from './path.js';
import { windowsBashPath } from './windows-bash.js';
import { shellTimeout } from './schema.js';
import { limitsFor, truncate } from './truncate.js';

export { childEnv };

function onPath(name, env) {
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  return pathValue.split(path.delimiter).map((dir) => path.join(dir.replace(/^"|"$/g, ''), name)).find((file) => fs.existsSync(file));
}

export function resolveShell(name, env = process.env) {
  if (name === 'bash') {
    if (process.platform !== 'win32') return { file: fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh', args: ['-c'] };
    const file = windowsBashPath(env);
    if (!file) throw new Error('bash is not available, use powershell');
    return { file, args: ['-c'] };
  }
  const file = onPath(process.platform === 'win32' ? 'pwsh.exe' : 'pwsh', env) ?? onPath('powershell.exe', env) ?? (process.platform === 'win32' ? path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null);
  if (!file || !fs.existsSync(file)) throw new Error('powershell is not available');
  return { file, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] };
}

// spawn has Node's (file, argv, options) -> ChildProcess interface.
export async function launch(file, args, ctx, { cwd, timeout = 120, onStdout, onStderr, exitDrainMs, trackCommand = false, projectGit = false } = {}) {
  if (ctx.signal?.aborted) throw new Error('Command aborted');
  return new Promise((resolve, reject) => {
    const env = childEnv(ctx.env, { projectGit });
    // Avoid reusing bytecode produced by a previous check in the same second.
    if (!projectGit) env.PYTHONDONTWRITEBYTECODE = '1';
    const child = (ctx.spawn ?? directSpawn)(file, args, { cwd, env, ...(trackCommand && ctx.spawn && { trackCommand: true }), detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let reason, killing, fallback, draining, settled = false, terminationUnknown = false, leaderExited = false;
    const cleanup = () => { clearTimeout(timer); clearTimeout(fallback); clearTimeout(draining); ctx.signal?.removeEventListener('abort', abort); };
    const finish = (code, error) => {
      if (settled) return;
      settled = true; cleanup();
      if (child.terminationUnknown) {
        terminationUnknown = true;
        reason ??= 'Command cleanup was not confirmed';
      }
      if (error && !reason) reject(error);
      else resolve({ code, reason, ...(terminationUnknown && { terminationUnknown }), ...(leaderExited && { leaderExited }) });
    };
    const stop = (message) => {
      if (reason || settled) return;
      reason = message;
      leaderExited = Number.isInteger(child.exitCode);
      // An exited shell can leave inherited pipes open in descendants we can no longer address.
      fallback = setTimeout(() => {
        child.terminationUnknown = terminationUnknown = true;
        child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
        child.unref?.();
        finish(child.exitCode ?? null);
      }, 2000);
      killing = killTree(child);
    };
    const abort = () => stop('Command aborted');
    const timer = setTimeout(() => stop(`Command timed out after ${timeout} seconds`), timeout * 1000);
    child.stdout?.on('data', onStdout ?? (() => {}));
    child.stderr?.on('data', onStderr ?? (() => {}));
    if (exitDrainMs != null) {
      // Git hooks can leave inherited pipes open after a successful commit.
      // Only use this for commands whose exit code is authoritative.
      child.once('exit', code => {
        if (settled || reason) return;
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', abort);
        draining = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, exitDrainMs);
      });
    }
    child.once('error', (error) => finish(null, error));
    child.once('close', (code) => { Promise.resolve(killing).then(() => finish(code)); });
    ctx.signal?.addEventListener('abort', abort, { once: true });
    if (ctx.signal?.aborted) abort();
  });
}

export async function shell(name, args, ctx) {
  const cwd = resolveToolPath(ctx, args.cwd || '.');
  const config = ctx.spawn && ctx.shells !== undefined ? ctx.shells[name] : resolveShell(name, ctx.env ?? process.env);
  if (!config) throw new Error(`${name} is not available in this sandbox`);
  const limits = limitsFor(ctx);
  let output = '', dropped = false;
  const stdout = new StringDecoder('utf8'), stderr = new StringDecoder('utf8');
  // A suffix of N UTF-16 units covers at least N UTF-8 bytes. Leave room
  // for both split code points and a final LF. Trim infrequently and apply
  // the exact byte and line limits once, after both decoders are flushed.
  const keep = limits.maxBytes + 16;
  const append = (decoder, chunk) => {
    if (chunk.length > keep && Buffer.isBuffer(chunk)) {
      // Even if this starts inside a code point, the extra prefix is outside
      // the returned tail. The other stream can still have a pending scalar.
      decoder.end();
      chunk = chunk.subarray(-keep);
      output = '';
      dropped = true;
    }
    output += decoder.write(chunk);
    if (output.length > keep * 2) {
      output = output.slice(-keep);
      dropped = true;
    }
  };
  const command = name === 'powershell' ? `try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n${args.command}` : args.command;
  const timeout = shellTimeout(args.timeout);
  const timeoutNote = args.timeout > 1800 ? `\n\n[timeout ${args.timeout} read as milliseconds: ${timeout} seconds]` : '';
  const result = await launch(config.file, [...config.args, command], ctx, { cwd, timeout, trackCommand: true, onStdout: chunk => append(stdout, chunk), onStderr: chunk => append(stderr, chunk) });
  output += stdout.end() + stderr.end();
  const cut = truncate(output, limits, true);
  dropped ||= cut.truncated; output = cut.content;
  if (dropped) output += `\n\n[Showing last ${limits.maxLines} lines / ${limits.maxBytes} bytes. Refine command output or raise ctx.limits; full output is not saved.]`;
  if (result.reason) {
    output += `\n\n${result.reason}.`;
    if (result.leaderExited) output += ` The shell exited with code ${result.code}, but a background process kept output open.`;
    output += ' Partial effects are possible. Inspect the current state before continuing.';
    if (result.terminationUnknown) output += ' Process termination was not confirmed. Do not repeat this command automatically.';
  }
  else if (result.code !== 0) output += `\n\n${result.code === null ? 'Command terminated without an exit code' : `Command exited with code ${result.code}`}`;
  output += timeoutNote;
  return { content: output || '(no output)', isError: Boolean(result.reason) || result.code !== 0, details: {
    exitCode: result.code, truncated: dropped, ...(result.reason?.startsWith('Command timed out') && { timedOut: true }),
    ...(result.terminationUnknown && { terminationUnknown: true }),
  } };
}
