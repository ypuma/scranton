// Bind the evidence to a signed directory tree, independent of its install path.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export function identifyBundle(app) {
  const sign = (...options) => {
    const r = spawnSync('/usr/bin/codesign', [...options, app], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr;
  };
  sign('--verify', '--deep', '--strict');
  const signature = sign('--display', '--verbose=4');
  assert.match(signature, /^Identifier=dev\.scranton\.desktop$/m);
  const cdHash = signature.match(/^CDHash=([a-f0-9]+)$/m)?.[1];
  assert.ok(cdHash);
  const sum = createHash('sha256');
  let files = 0;
  function walk(dir) {
    for (const name of readdirSync(join(app, dir)).sort()) {
      const file = join(dir, name);
      const full = join(app, file);
      const stat = lstatSync(full);
      let value;
      if (stat.isDirectory()) value = null;
      else if (stat.isSymbolicLink()) value = readlinkSync(full);
      else {
        assert.ok(stat.isFile(), file);
        value = createHash('sha256').update(readFileSync(full)).digest('hex');
        files++;
      }
      sum.update(JSON.stringify([file, stat.mode, value]) + '\n');
      if (value === null) walk(file);
    }
  }
  walk('Contents');
  return { cdHash, files, sha256: sum.digest('hex') };
}

// Mirror Finder plus src-tauri/src/platform.rs. Project commands use the
// user's toolchain. The private scranton-node executable runs the harness.
export function desktopEnv(app, home) {
  return {
    PATH: ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin',
      '/Applications/Docker.app/Contents/Resources/bin', join(home, '.docker/bin')].join(':'),
    SCRANTON_SANDBOX_HELPER: join(app, 'Contents/MacOS/scranton-sandbox-helper'),
  };
}
