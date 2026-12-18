import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { killTree } from '../process-tree.js';
import { readLines } from '../mcp/wire.js';
import { cleanJson } from '../mcp/catalog.js';
import { catalogApi } from './api.js';
import { scriptRuntime, childMain } from './runtime.js';

export function isolateCommand(platform = process.platform) {
  const node = fs.realpathSync(process.execPath);
  if (platform === 'darwin') {
    const binary = '(literal ' + JSON.stringify(node) + ')';
    const policy = [
      '(version 1)', '(deny default)', '(allow process-exec ' + binary + ')',
      '(allow file-read* ' + binary + ' (literal "/") (subpath "/usr/lib") (subpath "/System/Library") (literal "/dev/urandom") (literal "/dev/null"))',
      '(allow sysctl-read)',
    ].join('\n');
    return { command: '/usr/bin/sandbox-exec', args: ['-p', policy, node] };
  }
  if (platform === 'linux') {
    const libs = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'].filter(d => fs.existsSync(d));
    return { command: '/usr/bin/bwrap', args: ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
      ...libs.flatMap(d => ['--ro-bind', d, d]), '--ro-bind', node, '/node', '--dev', '/dev', '--proc', '/proc', '--chdir', '/', '--', '/node'] };
  }
  throw new Error('Code Mode isolation unavailable on this platform');
}

export function codeModeAvailable() {
  try { return fs.existsSync(isolateCommand().command); } catch { return false; }
}

const bootstrap = '(' + childMain + ')(' + JSON.stringify(String(scriptRuntime)) + ',' + JSON.stringify(String(catalogApi)) + ')';

function parseFrame(line) {
  const frame = cleanJson(JSON.parse(line), []);
  if (Array.isArray(frame?.calls)) {
    if (!frame.calls.length || frame.calls.length > 4 || frame.calls.some(call =>
      typeof call?.name !== 'string' || !call.name.startsWith('mcp__') || call.name.length > 210 || call.args === undefined)) throw new Error();
    return { calls: frame.calls.map(({ name, args }) => ({ name, args })) };
  }
  if (typeof frame?.output !== 'string' || frame.output.length > 262144) throw new Error();
  if (typeof frame.error === 'string' && frame.error) return { error: frame.error.slice(0, 2048), output: frame.output };
  if (!Array.isArray(frame.values) || frame.values.length > 256 || JSON.stringify(frame.values).length > 262144 ||
      frame.values.some(pair => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || pair[0].length > 200 ||
        JSON.stringify(pair[1]).length > 65536)) throw new Error();
  return { values: frame.values, output: frame.output };
}

export function createScript(input) {
  const { command, args } = isolateCommand();
  const child = spawn(command, [...args, '--permission', '--no-addons', '--disable-proto=throw', '--max-old-space-size=96',
    '--jitless', '--input-type=commonjs', '-e', bootstrap], {
    cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'], detached: true,
  });
  let first = true, waiter, stopped;
  function fail(message = 'Code Mode isolation failed or script exceeded its memory limit') {
    stopped ??= new Error(message);
    waiter?.reject(stopped);
  }
  const lines = readLines(2162688, line => {
    if (!waiter) return fail();
    waiter.resolve(parseFrame(line));
    waiter = null;
  });
  child.on('error', () => fail('Code Mode isolation unavailable'));
  child.once('close', () => fail());
  child.stdin.on('error', () => fail());
  child.stdout.on('error', () => fail());
  child.stdout.on('data', chunk => {
    try { lines(chunk); } catch { fail('Invalid or oversized Code Mode response'); }
  });
  async function advance(replies, signal) {
    if (stopped) throw stopped;
    if (signal.aborted) throw new Error('Code Mode cancelled or timed out');
    const abort = () => fail('Code Mode cancelled or timed out');
    signal.addEventListener('abort', abort, { once: true });
    try {
      waiter = Promise.withResolvers();
      child.stdin.write(JSON.stringify(first ? input : replies) + '\n');
      first = false;
      return await waiter.promise;
    } finally { signal.removeEventListener('abort', abort); }
  }
  async function close() {
    fail('Code Mode ended');
    child.stdin.destroy();
    child.stdout.destroy();
    await killTree(child);
  }
  return { advance, close };
}

let availability;
export async function verifyIsolation() {
  if (!codeModeAvailable()) return false;
  availability ??= (async () => {
    const script = createScript({ code: 'return "ok"', values: [], catalog: { tools: [], namespaces: [], errors: [] } });
    try {
      const probe = await script.advance([], AbortSignal.timeout(3000));
      return probe.output === 'ok' && !probe.error;
    } finally { await script.close(); }
  })().catch(() => false);
  return availability;
}
