import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { killTree } from '../process-tree.js';
import { messageLimit, parsePacket, readLines, rpc, aborted, answerRequest, notSent } from './wire.js';

function privateFolder(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))
    throw new Error('Unsafe MCP working directory');
}

// Only trusted, per-user definitions reach this boundary. No shell, project cwd or inherited environment.
export function stdioTransport(server, changed) {
  let child;
  try {
    if (server.managed) {
      privateFolder(path.dirname(server.cwd));
      privateFolder(server.cwd);
    }
    child = spawn(server.command, server.args, {
      env: server.env, cwd: server.cwd, stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true,
    });
  } catch { throw new Error('Could not launch MCP server'); }
  const pending = new Map(), closed = Promise.withResolvers();
  let stopped;
  function stop(reason) {
    stopped ??= reason;
    for (const waiter of pending.values()) waiter.reject(stopped);
    pending.clear();
  }
  function failed() {
    const status = child.signalCode ? 'signal ' + child.signalCode : child.exitCode !== null ? 'exit code ' + child.exitCode : '';
    stop(new Error(status ? 'MCP server stopped (' + status + '). Check the executable, cwd and required environment variables.' : 'MCP server disconnected'));
  }
  child.once('error', error => stop(new Error(error.code === 'ENOENT' ? 'MCP executable or working directory not found'
    : error.code === 'EACCES' ? 'MCP program is not executable' : 'Could not launch MCP server')));
  // Let stdout drain the final complete JSON-RPC response before rejecting waiters.
  child.once('close', () => { failed(); closed.resolve(); });
  child.once('exit', () => setTimeout(failed, 100).unref());
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);

  function send(packet) {
    if (stopped) throw notSent(stopped.message);
    if (child.exitCode !== null || child.signalCode !== null) throw notSent('MCP process unavailable before dispatch');
    child.stdin.write(JSON.stringify(packet) + '\n');
  }
  const lines = readLines(messageLimit, line => {
    if (!line.trim()) return;
    const packet = parsePacket(line);
    if (typeof packet.method === 'string') {
      if (packet.id !== undefined) {
        send(answerRequest(packet));
      } else if (packet.method === 'notifications/tools/list_changed') changed();
      return;
    }
    const waiter = pending.get(packet.id);
    if (!waiter) return;
    pending.delete(packet.id);
    waiter.resolve(packet);
  });
  child.stdout.on('data', chunk => {
    if (stopped) return;
    try { lines(chunk); }
    catch {
      stop(new Error('Invalid or oversized MCP stdio response'));
      child.stdin.end();
    }
  });

  async function exchange(packet, { signal }) {
    if (signal.aborted) throw aborted();
    const { id } = packet;
    if (id === undefined) return send(packet);
    const waiter = Promise.withResolvers();
    const abort = () => {
      if (!pending.delete(id)) return;
      try { send(rpc('notifications/cancelled', { requestId: id })); } catch {}
      waiter.reject(aborted());
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      pending.set(id, waiter);
      send(packet);
      return await waiter.promise;
    } finally {
      signal.removeEventListener('abort', abort);
      pending.delete(id);
    }
  }

  async function close() {
    stop(new Error('MCP client closed'));
    child.stdin.end();
    await Promise.race([closed.promise, sleep(200, undefined, { ref: false })]);
    if (child.exitCode == null && child.signalCode == null) await killTree(child);
    await Promise.race([closed.promise, sleep(250, undefined, { ref: false })]);
    child.stdout.destroy();
  }
  return { exchange, close, expired: () => Boolean(stopped || child.exitCode !== null || child.signalCode !== null) };
}
