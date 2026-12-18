import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { artifactPlan, readDesktopVersion } from './desktop-artifact-receipt.mjs';
import { validateId } from '../src/core/registry-paths.js';
import { nodeTestResults } from '../src/core/agent/suite-results.js';

export function readyUrl(line, pid) {
  const value = JSON.parse(line);
  if (value?.ready !== true || value.pid !== pid || typeof value.url !== 'string' ||
      !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/?$/.test(value.url)) throw Error('Invalid app-server ready line');
  const url = new URL(value.url);
  if (!url.port || Number(url.port) === 0) throw Error('Ready line must specify a loopback port');
  return url.href;
}

export function validateAppArchiveListing(list) {
  const entries = list.trimEnd().split('\n');
  assert.ok(entries.includes('Scranton.app/') && entries.includes('Scranton.app/Contents/MacOS/scranton-desktop'), 'Missing app archive root or GUI');
  for (const entry of entries) {
    assert.ok(entry.startsWith('Scranton.app/') && !entry.split('/').some(part => part === '..' || part.startsWith('._')), `Unexpected app archive entry: ${entry}`);
  }
}

// Inspect magic bytes, not extensions or chmod bits: this also covers bundled .so/.dylib files.
export function nativeHeader(bytes) {
  if (bytes.length < 4) return null;
  const magic = bytes.readUInt32BE();
  const elfArch = cpu => ({ 62: 'x64', 183: 'arm64' })[cpu] ?? `cpu-${cpu}`;
  const macArch = cpu => ({ 0x01000007: 'x64', 0x0100000c: 'arm64' })[cpu] ?? `cpu-${cpu}`;
  if (magic === 0x7f454c46) {
    if (bytes.length < 64 || bytes[4] !== 2 || bytes[5] !== 1 || bytes[6] !== 1) return { format: 'elf', arches: [] };
    return { format: 'elf', arches: [elfArch(bytes.readUInt16LE(18))] };
  }
  if ([0xcffaedfe, 0xcefaedfe, 0xfeedface, 0xfeedfacf].includes(magic)) {
    return { format: 'mach-o', arches: magic === 0xcffaedfe && bytes.length >= 32 ? [macArch(bytes.readUInt32LE(4))] : [] };
  }
  if ([0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca].includes(magic)) {
    const u32 = magic === 0xbebafeca || magic === 0xbfbafeca ? pos => bytes.readUInt32LE(pos) : pos => bytes.readUInt32BE(pos);
    const stride = magic === 0xcafebabf || magic === 0xbfbafeca ? 32 : 20;
    const count = bytes.length >= 8 ? u32(4) : 0;
    // Java class files share CAFEBABE; their version fields aren't plausible slice counts.
    if (!count || count > 32 || bytes.length < 8 + stride * count) return null;
    return { format: 'mach-o', arches: Array.from({ length: count }, (_, i) => macArch(u32(8 + stride * i))) };
  }
  if (bytes[0] === 0x4d && bytes[1] === 0x5a && bytes.length >= 64) {
    const pe = bytes.readUInt32LE(60);
    if (pe + 6 <= bytes.length && bytes.readUInt32LE(pe) === 0x4550) return { format: 'pe', arches: [] };
  }
  return null;
}

function requireArchitecture(header, { format, arch }, file) {
  assert.ok(header?.format === format && header.arches.includes(arch),
    `${file}: expected ${format}/${arch}; found ${header ? `${header.format}/${header.arches.join(',') || 'unsupported'}` : 'no native binary'}`);
}

function inspect(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(4096);
    return nativeHeader(header.subarray(0, fs.readSync(fd, header)));
  } finally { fs.closeSync(fd); }
}

function scanNative(root, host) {
  let count = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    // Walk regular files once and do not follow symlinks out of the package.
    if (entry.isDirectory()) count += scanNative(file, host);
    else if (entry.isFile()) {
      const header = inspect(file);
      if (header) { requireArchitecture(header, host, file); count++; }
    }
  }
  return count;
}

function confinedFile(root, file, mode = fs.constants.R_OK) {
  const real = fs.realpathSync(file);
  const relative = path.relative(fs.realpathSync(root), real);
  assert.ok(relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && fs.statSync(real).isFile(), `File missing or outside package: ${file}`);
  fs.accessSync(real, mode);
  return file;
}

function run(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, ...options });
}

export function verifyDmg(artifact, mount, execute = run) {
  execute('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, artifact]);
  try {
    const app = path.join(mount, 'Scranton.app');
    assert.ok(fs.lstatSync(app).isDirectory(), 'DMG must contain Scranton.app');
    execute('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
  } finally {
    execute('hdiutil', ['detach', mount]);
  }
}

function unpack(bundle, artifact, work, host) {
  if (bundle === 'app') {
    validateAppArchiveListing(run('tar', ['-tzf', artifact]));
    run('tar', ['-xzpf', artifact], { cwd: work });
    const root = path.join(work, 'Scranton.app');
    run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', root]);
    return { root, bin: path.join(root, 'Contents/MacOS'), app: path.join(root, 'Contents/Resources/app') };
  }
  let root = work;
  if (bundle === 'deb') {
    assert.equal(run('dpkg-deb', ['-f', artifact, 'Architecture']).trim(), host.arch === 'arm64' ? 'arm64' : 'amd64');
    run('dpkg-deb', ['-x', artifact, root]);
  } else if (bundle === 'appimage') {
    requireArchitecture(inspect(artifact), host, artifact);
    const runnable = path.join(work, path.basename(artifact));
    fs.copyFileSync(artifact, runnable);
    fs.chmodSync(runnable, 0o700);
    run(runnable, ['--appimage-extract'], { cwd: work });
    root = path.join(work, 'squashfs-root');
  } else throw Error(`Unsupported smoke bundle: ${bundle}`);
  return { root, bin: path.join(root, 'usr/bin'), app: path.join(root, 'usr/lib/Scranton/app') };
}

function isolatedEnv(work, gui) {
  const dirs = Object.fromEntries(['home', 'data', 'config', 'cache', 'runtime', 'tmp', 'credentials', 'pi'].map(name => [name, path.join(work, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { mode: 0o700 });
  const desktop = {};
  if (gui) for (const key of ['DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) desktop[key] = process.env[key];
  }
  return { dirs, env: {
    ...desktop, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dirs.home,
    XDG_DATA_HOME: dirs.data, XDG_CONFIG_HOME: dirs.config, XDG_CACHE_HOME: dirs.cache, XDG_RUNTIME_DIR: dirs.runtime,
    TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp, SCRANTON_CREDENTIALS_DIR: dirs.credentials, PI_CODING_AGENT_DIR: dirs.pi,
    SCRANTON_FAKE_MODE: '1', SCRANTON_FAKE_SCENARIO: 'happy',
  } };
}

function launch(exe, args, options) {
  const child = spawn(exe, args, { detached: true, ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let ended = false;
  child.stdin.on('error', () => {});
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
  const done = new Promise(resolve => {
    child.on('error', error => { stderr += error.message; });
    child.on('close', (code, signal) => { ended = true; resolve({ code, signal }); });
  });
  return { child, done, stderr: () => stderr, ended: () => ended };
}

async function stop(proc, message) {
  proc.child.stdin.end(message);
  const graceful = await Promise.race([proc.done, delay(2000, null, { ref: false })]);
  if (graceful) return graceful;
  try { process.kill(-proc.child.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  const stopped = await Promise.race([proc.done, delay(5000, null, { ref: false })]);
  if (!stopped) throw Error('Packaged process failed to stop');
  return stopped;
}

async function probeDashboard(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200, 'Dashboard must return HTTP 200');
  assert.match(await response.text(), /<title>Scranton\b/i, 'Expected the packaged Scranton dashboard');
}

export async function probeProject(url, node, env, previous, { legacyProjectDemo = false } = {}) {
  const workspace = path.join(env.HOME, 'desktop-project');
  const api = async (endpoint, body) => {
    const response = await fetch(new URL(endpoint, url), {
      method: body ? 'POST' : 'GET', headers: { 'X-Scranton-Client': '1', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    assert.ok(response.ok, `${endpoint} returned HTTP ${response.status}`);
    return response.json();
  };
  const registry = await api('/api/projects');
  assert.equal(registry.mode, 'registry');
  assert.equal(registry.projectsRoot, path.join(env.HOME, 'Documents', 'Scranton', 'projects'), 'Expected an isolated home');
  let project, chat;
  if (previous) {
    project = registry.projects.find(p => p.id === previous.project);
    assert.equal(project?.workspace, workspace, 'Project registration lost on restart');
    chat = project.chats.find(c => c.id === previous.chat);
    assert.ok(chat, 'Chat lost on restart');
  } else {
    assert.equal(registry.projects.length, 0, 'Expected a fresh profile');
    fs.mkdirSync(workspace);
    ({ project } = await api('/api/projects', { name: 'Desktop check', workspace }));
    ({ chat } = await api(`/api/projects/${project.id}/chats`, { title: 'Verify package' }));
  }
  const scope = `/api/projects/${project.id}/chats/${chat.id}`;
  if (!previous) {
    await api(scope + '/runs', { demo: { scenario: 'happy', delayMs: 0 } });
    const deadline = Date.now() + 90_000;
    while ((await api(scope + '/control')).run) {
      assert.ok(Date.now() < deadline, 'Scripted project timed out');
      await delay(250);
    }
  }
  const { runs } = await api(scope + '/runs');
  const state = await api(scope + '/state');
  assert.equal(runs.length, 1);
  assert.ok(state.runId && state.runId === runs[0].runId);
  assert.equal(runs[0].status, 'success', runs[0].summary);
  assert.deepEqual(state.milestones.map(m => m.status), ['passed', 'passed', 'passed']);
  // Only the old side of an upgrade may establish a project-root receipt.
  const sample = path.join(env.XDG_DATA_HOME, 'projects', validateId(project.id), 'chats', validateId(chat.id), 'demo-' + validateId(state.runId));
  const delivery = previous?.delivery ?? (legacyProjectDemo ? 'project' : 'sample');
  assert.ok(delivery === 'sample' || delivery === 'project');
  const cwd = delivery === 'sample' ? sample : workspace;
  if (delivery === 'sample') {
    assert.equal(runs[0].simulated, true);
    assert.deepEqual(fs.readdirSync(workspace), [], 'A demo changed the registered project');
    assert.equal(fs.realpathSync(sample), path.resolve(fs.realpathSync(env.XDG_DATA_HOME), path.relative(env.XDG_DATA_HOME, sample)));
  } else assert.equal(fs.existsSync(sample), false, 'Unexpected sample in a project-root demo');
  const files = ['README.md', 'cli.js', 'todo.js', 'test/todo.test.js'];
  const hashes = files.map(file => createHash('sha256').update(fs.readFileSync(confinedFile(cwd, path.join(cwd, file)))).digest('hex'));
  const receipt = { project: project.id, chat: chat.id, run: state.runId, delivery, hashes };
  if (previous) assert.deepEqual(receipt, previous, 'Run history or project files changed on restart');
  // The demo simulates shell results. Execute its delivered tests with the package's own Node.
  const output = run(node, ['--test', 'test/todo.test.js'], { cwd, env, timeout: 30000 });
  assert.deepEqual(nodeTestResults(output)?.tests, { total: 2, passed: 2, failed: 0, cancelled: 0, skipped: 0, todo: 0 }, output);
  return receipt;
}

async function runSidecar({ app, node, helper }, { env, dirs }, previous, options) {
  const envFile = path.join(dirs.data, '.env');
  const proc = launch(node, [`--env-file-if-exists=${envFile}`, path.join(app, 'bin/scranton.js'),
    'app-server', '--data', dirs.data, '--legacy-workspace', path.join(dirs.home, 'legacy-workspace')], {
    cwd: app, env: { ...env, SCRANTON_SANDBOX_HELPER: helper, SCRANTON_ENV_FILE: envFile },
  });
  let line = '', timer, ready = false;
  try {
    const url = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('App server did not report ready within 20 seconds')), 20_000);
      void proc.done.then(({ code, signal }) => reject(Error(`App server exited before ready (${code ?? signal})`)));
      proc.child.stdout.on('data', chunk => {
        if (line === null) return;
        line += chunk;
        const newline = line.indexOf('\n');
        if (newline < 0 && line.length <= 65536) return;
        try {
          assert.ok(newline >= 0 && newline <= 65536, 'Oversized ready line');
          resolve(readyUrl(line.slice(0, newline), proc.child.pid));
        } catch (error) { reject(error); }
        line = null;
      });
    });
    await probeDashboard(url);
    const receipt = await probeProject(url, node, env, previous, options);
    ready = true;
    return receipt;
  } catch (error) {
    throw Error(`${error.message}\n${proc.stderr()}`, { cause: error });
  } finally {
    clearTimeout(timer);
    const result = await stop(proc, 'quit\n');
    if (ready) assert.equal(result.code, 0, `Packaged server did not exit cleanly: ${proc.stderr()}`);
  }
}

function smokePipeline({ app, root }, host, work, env) {
  const runtime = path.join(app, 'engine-runtime');
  const manifest = JSON.parse(fs.readFileSync(confinedFile(root, path.join(runtime, 'launch.json')), 'utf8'));
  assert.deepEqual(manifest, { schema: 1, platform: process.platform, arch: host.arch, executable: 'python/bin/python3', args: ['-I', '-B', 'bootstrap.py'] });
  const python = confinedFile(root, path.join(runtime, manifest.executable), fs.constants.X_OK);
  requireArchitecture(inspect(python), host, python);
  const args = ['-I', '-B', confinedFile(root, path.join(runtime, 'bootstrap.py'))];
  const opts = { cwd: work, env: { ...env, PATH: '' }, timeout: 30_000 };
  assert.match(JSON.parse(run(python, [...args, 'version'], opts)).version, /^\d+\.\d+\.\d+/);
  assert.match(run(python, [...args, 'graph', '--format', 'mermaid'], opts), /^(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)\b/m);
  run(python, ['-I', '-B', '-c', [
    'import sys, _ssl, _sqlite3',
    'sys.path.insert(0, sys.argv[1])',
    'import pydantic_core._pydantic_core',
  ].join('; '), path.join(runtime, 'site-packages')], opts);
}

function linuxExecutable(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/exe`); }
  catch { return ''; } // A WebKit child may already have exited.
}

export function sidecarPid(guiPid, listing = run('ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 3000 }),
  executable = process.platform === 'linux' ? linuxExecutable : null) {
  // Node can set its Linux comm to MainThread. Match the actual bundled executable.
  const gui = executable?.(guiPid);
  if (executable && !gui) return;
  for (const line of listing.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match || Number(match[2]) !== guiPid) continue;
    const pid = Number(match[1]);
    if (executable ? executable(pid) === path.join(path.dirname(gui), 'scranton-node') : path.basename(match[3]) === 'scranton-node') return pid;
  }
}

export function sidecarUrl(pid) {
  let sockets = '';
  try { sockets = run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP@127.0.0.1', '-sTCP:LISTEN', '-Fn'], { timeout: 2000 }); }
  catch (error) { if (error.status !== 1) throw error; }
  const listener = sockets.match(/^n(127\.0\.0\.1:\d+)$/m);
  if (listener) return `http://${listener[1]}/`;
}

async function smokeGui(exe, work, env) {
  const proc = launch(exe, [], { cwd: work, env });
  proc.child.stdout.resume();
  let pid;
  try {
    const deadline = Date.now() + 20_000;
    while (!proc.ended() && Date.now() < deadline) {
      pid = sidecarPid(proc.child.pid) ?? pid;
      if (pid) {
        // Tauri consumes the ready line itself. Observe the child it launched, not an arbitrary listener.
        const url = sidecarUrl(pid);
        if (url) { await probeDashboard(url); return; }
      }
      await delay(250);
    }
    throw Error(`GUI did not start a reachable packaged app server: ${proc.stderr()}`);
  } finally {
    try { pid = sidecarPid(proc.child.pid) ?? pid; } catch { /* Still stop the GUI. */ }
    try { await stop(proc); }
    finally {
      if (pid) {
        // The Rust launcher creates a separate sidecar process group; EOF normally stops it.
        try { process.kill(-pid, 'SIGTERM'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        await delay(500);
        try { process.kill(-pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
  }
}

function packagedRuntime({ root, bin, app }, host) {
  const executable = file => {
    const exe = confinedFile(root, path.join(bin, file), fs.constants.X_OK);
    requireArchitecture(inspect(exe), host, exe);
    return exe;
  };
  confinedFile(root, path.join(app, 'bin/scranton.js'));
  const pkg = JSON.parse(fs.readFileSync(confinedFile(root, path.join(app, 'package.json')), 'utf8'));
  assert.equal(pkg.name, 'project-scranton');
  return { app, version: pkg.version, exe: executable('scranton-desktop'),
    node: executable('scranton-node'), helper: executable('scranton-sandbox-helper') };
}

export function checkUpgrade(from, to) {
  const parts = [from, to].map(version => {
    assert.match(version, /^\d+\.\d+\.\d+$/);
    return version.split('.').map(Number);
  });
  const changed = parts[0].findIndex((n, i) => parts[1][i] !== n);
  assert.ok(changed >= 0 && parts[1][changed] > parts[0][changed], 'Expected a newer second package');
}

async function checkPackages(before, after, options) {
  const mac = process.platform === 'darwin';
  assert.ok(mac || process.platform === 'linux', 'Only macOS and Linux packages are supported');
  const [first, second] = [before, after].map(dir => {
    const root = fs.realpathSync(dir);
    if (mac) run('codesign', ['--verify', '--deep', '--strict', root]);
    return packagedRuntime({ root, bin: path.join(root, mac ? 'Contents/MacOS' : 'usr/bin'),
      app: path.join(root, mac ? 'Contents/Resources/app' : 'usr/lib/Scranton/app') },
    { format: mac ? 'mach-o' : 'elf', arch: process.arch });
  });
  checkUpgrade(first.version, second.version);
  const base = path.resolve(import.meta.dirname, '../.scratch/desktop-upgrade');
  fs.mkdirSync(base, { recursive: true });
  const work = fs.mkdtempSync(path.join(base, 'check-'));
  try {
    const profile = isolatedEnv(work, false);
    const receipt = await runSidecar(first, profile, undefined, options);
    await runSidecar(second, profile, receipt);
    console.log(`Packaged server ${first.version} to ${second.version} preserved the project registration, chat, run and four ${receipt.delivery} files. Both test runs passed.`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

async function main([target, dir, mode, ...extra]) {
  if (target === '--upgrade') {
    const legacyProjectDemo = extra[0] === '--legacy-project-demo';
    if (!dir || !mode || extra.length !== Number(legacyProjectDemo)) {
      throw Error('Usage: node scripts/desktop-package-smoke.mjs --upgrade <old-package-root> <new-package-root> [--legacy-project-demo]');
    }
    return checkPackages(dir, mode, { legacyProjectDemo });
  }
  if (!target || !dir || (mode !== undefined && mode !== '--gui') || extra.length) throw Error('Usage: node scripts/desktop-package-smoke.mjs <target> <artifact-directory> [--gui]');
  const version = await readDesktopVersion();
  const { platform, files } = artifactPlan(target, version);
  const mac = platform === 'darwin-aarch64', arch = platform.endsWith('aarch64') ? 'arm64' : 'x64';
  assert.equal(process.platform, mac ? 'darwin' : 'linux');
  assert.equal(process.arch, arch);
  assert.ok(platform.startsWith('linux-') || mac, 'Package smoke is POSIX only');
  const host = { format: mac ? 'mach-o' : 'elf', arch };
  assert.ok(process.env.RUNNER_TEMP && path.isAbsolute(process.env.RUNNER_TEMP), 'An absolute RUNNER_TEMP is required');
  const gui = mode === '--gui';
  for (const { bundle, name } of files.filter(file => ['app', 'deb', ...(gui ? [] : ['appimage', 'dmg'])].includes(file.bundle))) {
    const work = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, `scranton-${bundle}-`));
    try {
      const extracted = path.join(work, 'package');
      fs.mkdirSync(extracted);
      const artifact = confinedFile(dir, path.resolve(dir, name));
      if (bundle === 'dmg') {
        verifyDmg(artifact, extracted);
        console.log(`${name}: read-only DMG mount, app signature, and detach passed`);
        continue;
      }
      const layout = unpack(bundle, artifact, extracted, host);
      const runtime = packagedRuntime(layout, host);
      assert.equal(runtime.version, version);
      const profile = isolatedEnv(work, gui);
      if (gui) await smokeGui(runtime.exe, work, profile.env);
      else {
        const count = scanNative(layout.root, host);
        console.log(`${name}: checked ${count} native files for ${host.format}/${host.arch}`);
        smokePipeline(layout, host, work, profile.env);
        const receipt = await runSidecar(runtime, profile);
        await runSidecar(runtime, profile, receipt);
      }
      console.log(`${name}: ${gui ? 'GUI-launched server HTTP 200' : 'Pipeline, dashboard HTTP 200, project run, restart and delivered tests passed'}`);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
