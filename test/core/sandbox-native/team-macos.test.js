import '../isolation-test-root.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { developerDirectory, macCommandDefaults } from '../../../src/core/sandbox-native/seatbelt.js';
import { commandGroups } from '../../../src/core/sandbox-native/command-groups.js';
import { createOwnedDirectory, createSandbox } from '../../../src/core/sandbox-native/index.js';
import { runTool } from '../../../src/core/tools/index.js';

const mac = { skip: process.platform !== 'darwin' && 'requires macOS Seatbelt' };
const finder = '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin';
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const available = name => finder.split(':').some(dir => fs.existsSync(path.join(dir, name)));
const marker = '.scranton-sandbox-owned';
const node = available('node') ? 'node' : quote(process.execPath);

function fixture(t, { network = false, overlapping = false, expectIncomplete = false } = {}) {
  const parent = path.resolve('.scratch/sandbox-native-tests');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'team-'));
  const state = path.join(dir, 'state'), home = path.join(dir, 'home');
  const credentials = path.join(dir, 'credentials');
  for (const root of [state, home, credentials]) fs.mkdirSync(root);
  const worktree = createOwnedDirectory(path.join(state, 'private work'));
  const tempDir = createOwnedDirectory(path.join(state, 'private temp'));
  fs.writeFileSync(path.join(state, 'package.json'), 'PARENT_MANIFEST_MUST_NOT_BE_READ');
  fs.writeFileSync(path.join(state, 'sibling'), 'OTHER_AGENT');
  fs.writeFileSync(path.join(credentials, 'redacted'), 'FAKE_CREDENTIAL');
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\nname = fixture\nemail = fixture@example.invalid\n');
  const env = { HOME: home, PATH: finder, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8',
    SCRANTON_CREDENTIALS_DIR: credentials, PI_CODING_AGENT_DIR: path.join(home, 'pi') };
  let grants = overlapping ? [{ path: dir, mode: 'read' }] : [];
  const sandbox = createSandbox({ worktree, tempDir, env, network, credentialsDir: credentials,
    protectedRoots: [{ category: 'scranton-state', path: state }], extraRoots: () => grants });
  t.after(async () => { try {
    if (expectIncomplete) await assert.rejects(sandbox.dispose(), /not confirmed/i);
    else await sandbox.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
  sandbox.prepare();
  const ctx = { root: worktree, allow: ['bash', 'write', 'edit', 'read', 'ls', 'grep', 'find'], env, spawn: sandbox.spawn };
  const tool = (name, args, signal) => runTool(name, args, { ...ctx, signal });
  const shell = command => tool('bash', { command, timeout: 12 });
  const put = (file, value) => fs.writeFileSync(path.join(worktree, file), value);
  return { dir, state, home, worktree, tempDir, credentials, sandbox, env, tool, shell, put, grant: roots => { grants = roots; } };
}

async function ok(pending) {
  const result = await pending;
  assert.equal(result.isError, false, result.content);
  return result.content;
}

for (const overlapping of [false, true]) test('Team runs a standalone Node test with hidden parent scope and protected siblings, overlapping grant ' + overlapping, mac, async t => {
  const { put, shell, state, credentials } = fixture(t, { overlapping });
  put('hello.js', "console.log('hello from node');");
  put('test.js', "require('node:test')('passed',()=>{});");
  assert.match(await ok(shell(node + ' hello.js')), /hello from node/);
  assert.match(await ok(shell(node + ' --test test.js')), /pass 1/);
  put('package.json', '{"name":"example","version":"1.0.0","type":"module"}');
  put('module.js', "import {join} from 'node:path'; console.log(join('a','b'));");
  assert.equal((await ok(shell(node + ' module.js'))).trim(), 'a/b');
  for (const command of ['ls ' + quote(state), 'cat ../sibling', 'cat ../package.json',
    'cat ' + quote(path.join(credentials, 'redacted')), 'echo no > ../new-file']) {
    const result = await shell(command);
    assert.equal(result.isError, true, 'unexpected access via ' + command);
    assert.doesNotMatch(result.content, /OTHER_AGENT|PARENT_MANIFEST_MUST_NOT_BE_READ|FAKE_CREDENTIAL/);
  }
  assert.equal(fs.existsSync(path.join(state, 'new-file')), false);
});

test('Apple developer shims can run Git, Python and a small C build without access to user configuration', mac, async t => {
  if (!fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/git')) return t.skip('requires Apple command line tools');
  const { put, shell, env } = fixture(t);
  put('main.c', '#include <stdio.h>\nint main(void){ puts("fixture built"); return 0; }\n');
  assert.match(await ok(shell('git --version')), /^git version/);
  assert.doesNotMatch(await ok(shell('git init -q sample && git -C sample status --short')), /warning|unable to access/i);
  assert.equal((await ok(shell('python3 -c "print(42)"'))).trim(), '42');
  assert.equal((await ok(shell('cc main.c -o main && ./main'))).trim(), 'fixture built');
  env.DEVELOPER_DIR = '/explicit/developer';
  assert.equal((await ok(shell('printf %s "$DEVELOPER_DIR"'))), env.DEVELOPER_DIR);
});

test('offline npm test and local npm ci use private caches while HOME is preserved', mac, async t => {
  if (!available('npm') || !available('node')) return t.skip('requires local npm and Node');
  const { put, shell, worktree, tempDir, home } = fixture(t);
  put('package.json', JSON.stringify({ name: 'local', version: '1.0.0', scripts: { test: 'node --test test.js' }, dependencies: { demo: 'file:./demo.tgz' } }));
  fs.mkdirSync(path.join(worktree, 'package'));
  put('package/package.json', '{"name":"demo","version":"1.0.0","main":"index.js"}');
  put('package/index.js', "module.exports = 'local package'");
  put('test.js', "require('node:test')('offline',()=>require('node:assert/strict').equal(require('demo'),'local package'))");
  const flags = '--offline --ignore-scripts --no-fund --no-audit';
  const installed = await ok(shell('tar -czf demo.tgz package && npm install --package-lock-only ' + flags + ' && npm ci ' + flags));
  assert.doesNotMatch(installed, /operation not permitted|Error opening|npm error/i);
  const output = await ok(shell('npm test --offline'));
  assert.doesNotMatch(output, /operation not permitted|Error opening/i);
  assert.match(output, /pass 1/);
  assert.equal(await ok(shell('printf %s "$HOME"')), home);
  assert.equal(fs.existsSync(path.join(home, '.npm')), false);
  assert.ok((await ok(shell('npm config get cache --offline'))).trim().startsWith(tempDir + '/'));
});

test('only the online policy can use a temporary loopback listener', mac, async t => {
  const server = createServer(socket => socket.end('local-only'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const script = "const c=require('node:net').connect(" + server.address().port + ",'127.0.0.1');c.on('error',e=>{console.log(e.code);process.exitCode=1});c.pipe(process.stdout)";
  const command = node + ' -e ' + quote(script);
  const online = fixture(t, { network: true }), offline = fixture(t);
  assert.equal(await ok(online.shell(command)), 'local-only');
  const denied = await offline.shell(command);
  assert.equal(denied.isError, true);
  assert.match(denied.content, /EPERM|EACCES/);
  assert.equal(await ok(online.shell(command)), 'local-only');
});

test('a later shell cannot change either owned-directory marker', mac, async t => {
  const { shell, worktree, tempDir } = fixture(t);
  for (const base of [worktree, tempDir]) {
    const name = path.join(base, marker);
    assert.equal((await shell('echo wrong > ' + quote(name))).isError, true);
    assert.equal((await shell('rm ' + quote(name))).isError, true);
    assert.equal(fs.readFileSync(name, 'utf8'), 'scranton-sandbox-v1\n');
  }
});

test('Team file tools protect the ownership marker too', mac, async t => {
  const { tool, worktree } = fixture(t);
  const original = 'scranton-sandbox-v1\n';
  for (const [name, args] of [
    ['edit', { path: marker, oldText: original, newText: 'wrong' }],
    ['write', { path: marker, content: 'wrong' }],
  ]) {
    const result = await tool(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content, /ownership|reserved/i);
    assert.equal(fs.readFileSync(path.join(worktree, marker), 'utf8'), original);
  }
  assert.equal(await ok(tool('grep', { pattern: 'scranton-sandbox-v1' })), 'No matches found');
});

test('native read grants are checked for each child and keep designated credentials private', mac, async t => {
  const { grant, shell, credentials, dir, state, home } = fixture(t);
  const allowed = path.join(home, 'notes'), protectedFile = path.join(credentials, 'redacted');
  fs.writeFileSync(allowed, 'public example');
  const read = () => shell('cat ' + quote(allowed));
  assert.equal((await read()).isError, true);
  grant([{ path: dir, mode: 'read' }]);
  assert.equal(await ok(read()), 'public example');
  for (const command of ['echo changed > ' + quote(allowed), 'cat ' + quote(protectedFile), 'cat ' + quote(path.join(state, 'sibling'))]) {
    const result = await shell(command);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content, /OTHER_AGENT|FAKE_CREDENTIAL/);
  }
  grant([{ path: allowed, mode: 'write' }]);
  await ok(shell('printf changed > ' + quote(allowed)));
  assert.equal(await ok(read()), 'changed');
  assert.equal((await shell('cat ' + quote(path.join(home, '.gitconfig')))).isError, true);
  grant([]);
  assert.equal((await read()).isError, true);
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, timeout = 2000) {
  const end = performance.now() + timeout;
  while (!check() && performance.now() < end) await delay(15);
  return check();
}

test('redirected shell jobs live across calls, then stop with just their own sandbox', mac, async t => {
  const start = async () => {
    const { sandbox, shell, worktree } = fixture(t);
    const pid = Number(await ok(shell('sleep 9 </dev/null >/dev/null 2>&1 & echo "$!"')));
    assert.ok(pid > 1 && alive(pid));
    t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
    assert.equal((await ok(shell('printf ready'))), 'ready');
    assert.equal(alive(pid), true);
    return { sandbox, pid, worktree };
  };
  const a = await start(), b = await start();
  await a.sandbox.dispose();
  assert.ok(await until(() => !alive(a.pid), 700), 'redirected background job survived dispose');
  assert.ok(alive(b.pid), 'another sandbox was interrupted');
  await b.sandbox.dispose();
  assert.ok(await until(() => !alive(b.pid), 700));
});

test('shell results preserve delayed output, argument boundaries, exit status and closed private descriptors', mac, async t => {
  const { shell } = fixture(t);
  const started = performance.now();
  const result = await shell('if ( : <&3 ) 2>/dev/null; then exit 90; fi; printf "%s" "a b"; (sleep .16; echo " + late") & exit 17');
  assert.equal(result.isError, true);
  assert.match(result.content, /^a b \+ late/);
  assert.equal(result.details.exitCode, 17);
  assert.ok(performance.now() - started < 2500);
});

test('a command timeout stops the rest of the group after its shell leader exits', mac, async t => {
  const { tool, worktree } = fixture(t);
  const pidfile = path.join(worktree, 'background');
  let pid;
  t.after(() => { if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL'); });
  const result = await tool('bash', { command: 'sleep 9 & echo "$!" > background; echo done', timeout: .4 });
  pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(pid > 1);
  assert.equal(result.isError, true);
  assert.match(result.content, /done/);
  assert.match(result.content, /timed out/);
  assert.equal(result.details.timedOut, true);
  assert.notEqual(result.details.terminationUnknown, true);
  assert.ok(await until(() => !alive(pid), 700), 'the timed out process group remained alive');
});

test('a detached descendant cannot keep native disposal pending through an inherited pipe', { ...mac, timeout: 9000 }, async t => {
  const { sandbox, tool, worktree } = fixture(t, { expectIncomplete: true });
  const script = "const c=require('node:child_process').spawn('/bin/sleep',['7'],{stdio:['ignore','inherit','inherit'],detached:true}); c.unref();require('node:fs').writeFileSync('escaped',String(c.pid))";
  const pidfile = path.join(worktree, 'escaped');
  const pending = tool('bash', { command: node + ' -e ' + quote(script), timeout: 6 });
  assert.ok(await until(() => fs.existsSync(pidfile)));
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(pid > 1);
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  const started = performance.now();
  await assert.rejects(sandbox.dispose(), /not confirmed|incomplete|still open/i);
  assert.ok(performance.now() - started < 3600);
  assert.ok(alive(pid), 'should not signal an unowned session');
  process.kill(pid, 'SIGKILL');
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(result.details.terminationUnknown, true);
});

for (const redirected of [false, true]) test('owner death stops the Team shell group, redirected ' + redirected, { ...mac, timeout: 9000 }, async t => {
  const { worktree, tempDir, env } = fixture(t);
  const pidfile = path.join(worktree, 'job');
  const ready = path.join(worktree, 'ready');
  let pid;
  const command = 'sleep 10 </dev/null >/dev/null 2>&1 & echo "$!" > job; ' + (redirected ? 'echo done' : 'wait');
  const script = [
    'import fs from "node:fs";',
    'import {createSandbox} from "./src/core/sandbox-native/index.js";',
    'import {runTool} from "./src/core/tools/index.js";',
    'const config=JSON.parse(process.argv[1]);',
    'const s=createSandbox({...config,env:process.env,network:false}); s.prepare();',
    'const result=await runTool("bash",{command:process.argv[2]},{root:config.worktree,allow:["bash"],spawn:s.spawn,env:process.env});',
    'fs.writeFileSync(process.argv[3],result.content); setInterval(()=>{},1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ worktree, tempDir }), command, ready],
    { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const done = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  });
  assert.ok(await until(() => fs.existsSync(pidfile) && (!redirected || fs.existsSync(ready)), 3000), stderr);
  pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(pid > 1 && alive(pid));
  if (redirected) {
    assert.match(fs.readFileSync(ready, 'utf8'), /done/);
    await delay(240); // let the idle watcher cleanup pass first
    assert.ok(alive(pid));
  }
  child.kill('SIGKILL');
  assert.equal((await done)[1], 'SIGKILL');
  assert.ok(await until(() => !alive(pid)), 'command outlived its owner');
});

test('Apple tool discovery preserves explicit configuration and only selects an already readable tree', mac, () => {
  const tools = '/Library/Developer/CommandLineTools', custom = '/opt/tools/Developer';
  const select = (name, installed) => developerDirectory({
    realpathSync: { native() { if (!name) throw Error('unset'); return name; } },
    existsSync: file => installed.includes(file.slice(0, -'/usr/bin/git'.length)),
  });
  assert.equal(select(custom, [tools, custom]), custom);
  assert.equal(select('/Applications/Xcode.app/Contents/Developer', [tools]), tools);
  assert.equal(select('/Users/example/sdk', ['/Users/example/sdk']), undefined);
  assert.equal(select(null, [tools]), tools);
  assert.equal(select(null, []), undefined);
  const env = { DEVELOPER_DIR: '/explicit', NPM_CONFIG_CACHE: '/mine', GIT_CONFIG_GLOBAL: '/repo/test.conf', HOME: '/home' };
  macCommandDefaults(env, '/temp', tools, []);
  assert.equal(env.DEVELOPER_DIR, '/explicit');
  assert.equal(env.npm_config_cache, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, '/repo/test.conf');
});

test('timed-out foreground commands release all watcher descriptors without waiting for disposal', mac, async t => {
  const { tool } = fixture(t);
  const count = () => fs.readdirSync('/dev/fd').length;
  const before = count();
  for (let n = 0; n < 20; n++) {
    const result = await tool('bash', { command: 'sleep 2', timeout: .055 });
    assert.equal(result.details.timedOut, true);
  }
  assert.ok(await until(() => count() <= before + 1, 600), 'watchers accumulated on timeout, before ' + before + ', after ' + count());
});

test('user cancellation after leader exit stops only that group and reports no timeout', mac, async t => {
  const { tool, worktree } = fixture(t);
  const pidfile = path.join(worktree, 'job');
  const controller = new AbortController();
  const pending = tool('bash', { command: 'sleep 8 & echo "$!" > job; echo started', timeout: 5 }, controller.signal);
  assert.ok(await until(() => fs.existsSync(pidfile)));
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(pid > 1);
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  await delay(200);
  assert.ok(alive(pid));
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content, /Command aborted/);
  assert.equal(result.details.timedOut, undefined);
  assert.equal(result.details.terminationUnknown, undefined);
  assert.ok(await until(() => !alive(pid), 700));
});

test('a shell timeout with separate-session output stays unconfirmed at disposal', { ...mac, timeout: 8000 }, async t => {
  const { sandbox, tool, worktree } = fixture(t, { expectIncomplete: true });
  const script = "const c=require('node:child_process').spawn('/bin/sleep',['7'],{stdio:['ignore','inherit','inherit'],detached:true}); c.unref();require('node:fs').writeFileSync('escaped',String(c.pid))";
  const result = await tool('bash', { command: node + ' -e ' + quote(script), timeout: .45 });
  const pid = Number(fs.readFileSync(path.join(worktree, 'escaped'), 'utf8'));
  assert.ok(pid > 1 && alive(pid));
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  assert.equal(result.details.terminationUnknown, true);
  assert.equal(result.details.timedOut, true);
  await delay(80);
  await assert.rejects(sandbox.dispose(), /not confirmed/i);
});

test('the watcher survives group signals while the real command receives TERM normally', mac, async t => {
  const { shell, sandbox } = fixture(t);
  const foreground = await shell('kill -TERM "$$"; echo survived');
  assert.equal(foreground.isError, true);
  assert.doesNotMatch(foreground.content, /survived/);
  const command = 'trap "" TERM USR1 USR2; sleep 6 </dev/null >/dev/null 2>&1 & echo "$!"; sleep .1; kill -USR1 0; kill -TERM 0; exit 0';
  const pid = +await ok(shell(command));
  assert.ok(pid > 1);
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  await delay(240);
  assert.ok(alive(pid));
  await sandbox.dispose();
  assert.ok(await until(() => !alive(pid), 600));
});

test('replacing a prepared root with another marked directory prevents a subsequent command', mac, async t => {
  for (const root of ['tempDir', 'worktree']) {
    const setup = fixture(t), original = setup[root];
    fs.renameSync(original, original + '-moved');
    createOwnedDirectory(original);
    const result = await setup.shell('echo new > "$TMPDIR/side-effect"');
    assert.equal(result.isError, true);
    assert.match(result.content, /changed/i);
    assert.equal(fs.existsSync(path.join(setup.tempDir, 'side-effect')), false);
  }
});

test('a failed or stalled sampler cannot block cleanup or discard a lease', mac, async t => {
  const { tempDir } = fixture(t);
  for (const stall of [false, true]) {
    let calls = 0, gone = false;
    const groups = commandGroups(tempDir, {
      gone: () => gone,
      sample: () => {
        calls++;
        if (stall) return new Promise(() => {});
        throw Error('ps is unavailable');
      },
    });
    const child = groups.start(() => Object.assign(new EventEmitter(), { pid: 99999 }));
    child.emit('exit');
    await delay(160);
    assert.equal(calls, 1);
    gone = true;
    const done = groups.dispose();
    assert.equal(await Promise.race([done.then(() => 'closed'), delay(400).then(() => 'pending')]), 'closed');
  }
});

test('a lone survivor cannot cause an endless process survey', mac, async t => {
  const { tempDir } = fixture(t);
  let calls = 0, gone = false;
  const groups = commandGroups(tempDir, {
    gone: () => gone,
    sample: async ([pid]) => { calls++; return new Map([[pid, 1]]); },
  });
  const child = groups.start(() => Object.assign(new EventEmitter(), { pid: 99999 }));
  child.emit('exit');
  await delay(500);
  gone = true;
  await groups.dispose();
  assert.ok(calls >= 2 && calls <= 4, 'expected a bounded number of samples, received ' + calls);
});
