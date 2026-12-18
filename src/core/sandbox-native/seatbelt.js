import fs from 'node:fs';
import path from 'node:path';
import { credentialLocations, marker, protection, within } from './roots.js';

const scheme = (value) => JSON.stringify(value);
const exact = p => '(literal ' + scheme(p) + ')';
const subpath = dir => `(subpath ${scheme(dir)})`;
function deniedSubpaths(roots, exceptions) {
  return roots.flatMap(dir => {
    if (exceptions.some(root => within(root, dir))) return [];
    const children = exceptions.filter(root => within(dir, root));
    return children.length ? [`(require-all ${subpath(dir)} ${children.map(root => `(require-not ${subpath(root)})`).join(' ')})`] : [subpath(dir)];
  });
}

function lookupRules(worktree, control, credentials, granted = []) {
  // Node resolves each path component before loading modules. Permit stat,
  // never directory enumeration or file contents, on those exact ancestors.
  const parents = new Set(), packages = [];
  for (const dir of [path.dirname(worktree), control]) {
    for (let p = dir; p !== path.dirname(p); p = path.dirname(p)) {
      if (!credentials.some(dir => within(dir, p))) parents.add(p);
    }
  }
  // A standalone Node file searches upward for a manifest. Mask inherited
  // package scopes as absent (ENOENT), including the parent project.
  for (let dir = path.dirname(worktree); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (!granted.some(g => g.path === file)) packages.push(exact(file));
    if (dir === path.dirname(dir)) break;
  }
  const rules = [];
  if (parents.size) rules.push('(allow file-read-metadata ' + [...parents].map(exact).join(' ') + ')');
  if (packages.length) rules.push('(deny file-read* (with errno 2) ' + packages.join(' ') + ')');
  return rules;
}

function seatbeltRules(network, writable) {
  return [
    '(version 1)', '(deny default)', '(allow process-exec)', '(allow process-fork)',
    '(allow signal (target same-sandbox))', '(allow process-info* (target same-sandbox))', '(allow sysctl-read)',
    `(allow file-read* ${['/System', '/usr', '/bin', '/sbin', '/Library', '/opt', '/private/etc', '/dev'].map((dir) => `(subpath ${scheme(dir)})`).join(' ')} (literal "/"))`,
    `(allow file-read* file-write* ${writable})`,
    '(allow file-write-data (literal "/dev/null"))',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.SystemConfiguration.configd") (global-name "com.apple.system.mDNSResponder"))',
    '(allow file-read* (literal "/private/var/select/sh"))',
    network ? '(allow network*)' : '(deny network*)',
    ...(!network ? ['(deny mach-lookup (global-name "com.apple.system.mDNSResponder"))'] : []),
    '(deny mach-lookup (global-name-prefix "com.apple.coreservices.") (global-name-prefix "com.apple.lsd.") (global-name-prefix "com.apple.ae") (global-name "com.apple.launchservicesd") (global-name "com.apple.launchd") (global-name "com.apple.xpc.launchd"))',
    '(deny appleevent-send)',
  ];
}

export function seatbeltProfile({ worktree, tempDir, network = true, credentials = credentialLocations({ platform: 'darwin' }), extraRoots = [], protectedRoots = [] }) {
  extraRoots = extraRoots.filter(g => g.shellMasks !== null);
  const protectedPaths = protection({ credentials, protectedRoots, extraRoots });
  const credentialReads = deniedSubpaths(protectedPaths.credentials, protectedPaths.approved.map(g => g.path));
  const credentialWrites = deniedSubpaths(protectedPaths.credentials, protectedPaths.approved.filter(g => g.mode === 'write').map(g => g.path));
  // The private worktree and temp may live below the Hive's isolation directory.
  const stateExceptions = grants => protectedPaths.state.flatMap(dir => deniedSubpaths([dir], [...[worktree, tempDir].filter(p => p !== dir), ...grants.filter(g => within(dir, g.path)).map(g => g.path)]));
  const deniedReads = [...credentialReads, ...stateExceptions(extraRoots.filter(g => g.protected))];
  const deniedWrites = [...credentialWrites, ...stateExceptions(protectedPaths.approved.filter(g => g.mode === 'write'))];
  return [
    ...seatbeltRules(network, subpath(worktree) + ' ' + subpath(tempDir)),
    ...extraRoots.map(root => `(allow file-read*${root.mode === 'write' ? ' file-write*' : ''} (subpath ${scheme(root.path)}))`),
    ...(deniedReads.length ? [`(deny file-read* ${deniedReads.join(' ')})`] : []),
    ...(deniedWrites.length ? [`(deny file-write* ${deniedWrites.join(' ')})`] : []),
    ...lookupRules(worktree, path.dirname(tempDir), protectedPaths.credentials, extraRoots),
    '(deny file-write* ' + [worktree, tempDir].map(dir => exact(path.join(dir, marker))).join(' ') + ')',
  ].join('\n');
}

// Pipeline shares the Team base policy. The Python owner supplies a different
// private temporary directory to sandbox-exec for each invocation.
export function pipelineSeatbeltProfile({ worktree, control, state, network, credentials, python, node }) {
  const temp = '(require-all ' + subpath(control) + ' (subpath (param "SCRANTON_TEMP")))';
  const work = subpath(worktree);
  const writable = work + ' ' + temp;
  const hidden = [...new Set([state, path.dirname(worktree), control])]
    .map(p => '(require-all ' + subpath(p) + ' (require-not ' + work + ') (require-not ' + temp + '))');
  return [
    ...seatbeltRules(network, writable),
    ...(python ? ['(allow file-read* ' + subpath(python) + ')'] : []),
    ...(node ? ['(allow file-read* ' + exact(node) + ')'] : []),
    '(deny file-read* file-write* ' + hidden.join(' ') + ')',
    ...lookupRules(worktree, control, credentials),
    '(deny file-write* ' + exact(path.join(worktree, marker)) + ')',
    '(deny file-read* file-write* ' + credentials.map(subpath).join(' ') + ')',
  ].join('\n');
}

// Apple command shims cannot resolve xcode-select through the sandbox.
// Prefer the selected system installation when already readable. Never
// grant an extra application or a user-selected SDK directory.
export function developerDirectory(host = fs) {
  const fallback = '/Library/Developer/CommandLineTools';
  let selected;
  try { selected = host.realpathSync.native('/private/var/select/developer_dir'); } catch { /* unset */ }
  if (selected && ['/Library/Developer', '/usr', '/opt'].some(root => within(root, selected))
      && host.existsSync(path.join(selected, 'usr/bin/git'))) return selected;
  if (host.existsSync(path.join(fallback, 'usr/bin/git'))) return fallback;
}

export function macCommandDefaults(env, tempDir, developer, grants) {
  if (developer) env.DEVELOPER_DIR ??= developer;
  env.GIT_TERMINAL_PROMPT ??= '0';
  env.GIT_CONFIG_NOSYSTEM ??= '1';
  env.GIT_ATTR_NOSYSTEM ??= '1';
  if (!env.HOME || !grants.some(g => within(g.path, path.join(env.HOME, '.gitconfig')))) env.GIT_CONFIG_GLOBAL ??= '/dev/null';
  if (env.NPM_CONFIG_CACHE === undefined) env.npm_config_cache ??= path.join(tempDir, 'npm');
}
