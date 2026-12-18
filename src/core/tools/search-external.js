import { devNull } from 'node:os';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { marker } from '../sandbox-native/roots.js';
import { existingEntry, relativePath } from './path.js';
import { launch } from './process.js';
import { excluded, unsafeName } from './search-results.js';

async function run(binary, args, ctx, cwd, reader) {
  const stop = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
  let error = '', parseError, started = performance.now();
  // fd otherwise applies Git excludes from the current user's home.
  const env = { ...(ctx.env ?? process.env), HOME: devNull, XDG_CONFIG_HOME: devNull, GIT_CONFIG_GLOBAL: devNull };
  const result = await launch(binary, args, { ...ctx, env, signal }, {
    cwd,
    onStdout(buffer) {
      if (signal.aborted) return;
      try { if (!reader.push(buffer)) stop.abort(); }
      catch (error) { parseError = error; stop.abort(); }
      // A fast fd can fill a whole event loop turn with path checks. Apply
      // backpressure between chunks so other agents and aborts get a turn.
      if (!reader.grep && this.pause && performance.now() - started > 4) {
        this.pause();
        setImmediate(() => { started = performance.now(); this.resume(); });
      }
    },
    onStderr: buffer => { error = (error + buffer.toString()).slice(-8192); },
  });
  if (ctx.signal?.aborted) throw Error('Operation aborted');
  if (parseError) throw parseError;
  if (stop.signal.aborted) return;
  if (result.reason) throw Object.assign(Error(result.reason), { incomplete: true });
  if (result.code !== 0 && !(reader.grep && result.code === 1)) {
    throw Object.assign(Error(error.trim() || 'Search process exited with code ' + result.code), { exitCode: result.code });
  }
  const warning = reader.end();
  if (!reader.grep && error.trim()) return 'Some paths could not be searched. Check folder permissions.';
  return warning;
}

// Both protocols terminate names with NUL. A newline is legal in a filename,
// but cannot be sent back as a second, fabricated path.
function records({ cwd, base, file }, row) {
  let name = '', current, body = false, warning;
  // rg emits these diagnostics on stdout outside the NUL-framed records.
  function binaryNotice() {
    if (!row.part || !name.includes('\n')) return;
    const message = /^[^\r\n]+: (?:WARNING: stopped searching binary file after match|binary file matches) \(found "\\0" byte around offset \d+\)\r?\n/;
    while (message.test(name)) {
      warning = 'A binary file was only partially searched.';
      name = name.replace(message, '');
    }
  }
  function candidate(value) {
    if (!value || unsafeName(value)) return;
    const directory = /[\\/]$/.test(value);
    let relative;
    if (cwd === base && process.platform !== 'win32' && value.startsWith('./')) {
      relative = value.slice(2, directory ? -1 : undefined);
    } else relative = relativePath(base, path.resolve(cwd, value));
    if (!relative || path.isAbsolute(relative) || file && relative !== path.basename(file)) return;
    if (relative.split('/').some(part => !part || part === '.' || part === '..' || excluded(part))) return;
    return { relative, directory };
  }
  return {
    grep: !!row.part,
    push(bytes) {
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(body ? 10 : 0, start);
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        if (!body) {
          // Most names fit in one chunk. Decode only complete names.
          if (end < 0 || name) {
            name += part.toString('latin1');
            if (name.length > 65536) throw Error('Invalid search helper path.');
          }
          if (end >= 0) {
            if (row.part && (name || part.includes(10))) {
              if (!name) name = part.toString('latin1');
              binaryNotice();
            }
            const raw = name ? Buffer.from(name, 'latin1') : part;
            current = isUtf8(raw) && candidate(raw.toString());
            name = '';
            if (row.part) body = true;
            else if (current) row.add(current.relative, current.directory);
          }
        } else {
          if (current && !row.part(current.relative, part, end >= 0)) return false;
          if (end >= 0) body = false;
        }
        if (end < 0) break;
        start = end + 1;
      }
      return true;
    },
    end() {
      binaryNotice();
      if (name || body) throw Object.assign(Error('Search helper returned an incomplete record.'), { incomplete: true });
      return warning;
    },
  };
}

export async function externalFind(args, ctx, scope, output) {
  const argv = ['--color=never', '--show-errors', '--hidden', '--print0', '--type', 'f', '--type', 'd', '--exclude', '.git', '--exclude', 'node_modules',
    '--no-require-git', '--no-ignore-parent', '--no-global-ignore-file', ...scope.ignore, '--', '', scope.input];
  try {
    const warning = await run(ctx.binaries.fd, argv, ctx, scope.cwd, records(scope, output));
    return output.result(warning, 'fd');
  } catch (error) {
    if (!output.count || !(error.incomplete || error.exitCode != null)) throw error;
    return output.result(error.incomplete ? error.message : 'The finder stopped before all paths could be searched.', 'fd');
  }
}

// rg --column reports the first hit's one-based byte offset. Keep only a
// UTF-8 window around that offset even for a single multi-megabyte line.
function grepReader(scope, ctx, output) {
  const radius = (output.width + 2) * 3;
  let header = '', line, at, size = 0, parts = [];
  let previous, allowed;
  function part(name, bytes, end) {
    if (!line) {
      let i = 0;
      while (i < bytes.length && !line) {
        const c = String.fromCharCode(bytes[i++]);
        header += c;
        if (header.length > 48) throw Error('Invalid search helper position.');
        if (c === '-' || c === ':' && header.indexOf(':') !== header.length - 1) {
          const fields = /^(\d+)(?:-|:(\d+):)$/.exec(header);
          if (!fields || !(+fields[1] > 0) || fields[2] === '0') throw Error('Invalid search helper position.');
          line = Number(fields[1]);
          at = fields[2] ? Number(fields[2]) - 1 : null;
        }
      }
      bytes = bytes.subarray(i);
    }
    const offset = at ?? 0;
    const from = Math.max(0, offset - radius);
    const lo = Math.max(0, from - size), hi = Math.min(bytes.length, offset + radius - size);
    if (hi > lo) parts.push(bytes.subarray(lo, hi));
    size += bytes.length;
    if (!end) return true;
    if (!line || offset > size) throw Error('Invalid search helper record.');
    if (name !== previous) {
      previous = name;
      try { allowed = existingEntry(ctx, path.join(scope.base, name)).isFile(); }
      catch { allowed = false; }
    }
    let more = true;
    if (allowed) {
      const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      let start = 0;
      if (from) while ((buf[start] & 0xc0) === 0x80) start++;
      const index = at === null ? null : buf.toString('utf8', start, at - from).length;
      more = output.emit(name, line, buf.toString('utf8', start), index, from > 0, size > offset + radius);
    }
    header = ''; line = at = size = 0; parts = [];
    return more;
  }
  return records(scope, { part });
}

export async function externalGrep(args, ctx, scope, output) {
  const argv = ['--no-config', '--no-require-git', '--no-ignore-parent', '--no-ignore-global', '--no-ignore-exclude', '--crlf', ...scope.ignore,
    '--line-number', '--column', '--null', '--with-filename', '--no-heading', '--no-context-separator',
    '--color=never', '--hidden', '--sort', 'path'];
  if (args.ignoreCase) argv.push('--ignore-case');
  if (args.literal) argv.push('--fixed-strings');
  if (scope.glob) {
    const { pattern, negative } = scope.glob;
    const scoped = scope.input !== '.' && pattern.includes('/');
    const prefix = scoped ? scope.input.slice(2).replace(/[\\*?[\]{}]/g, '\\$&') + '/' : '';
    argv.push('--glob', (negative ? '!' : '') + prefix + (scoped ? pattern.replace(/^\//, '') : pattern));
  }
  for (const name of ['.git', 'node_modules', marker]) {
    argv.push('--iglob', '!**/' + name);
    if (scope.cwd === scope.base) argv.push('--iglob', '!**/' + name + '/**');
  }
  if (output.context) argv.push('--context', String(output.context));
  argv.push('--', args.pattern, scope.input);
  try {
    const warning = await run(ctx.binaries.rg, argv, ctx, scope.cwd, grepReader(scope, ctx, output));
    return output.result(warning, 'rg');
  } catch (error) {
    if (error.incomplete && output.count) return output.result(error.message, 'rg');
    if (error.exitCode !== 2 || !output.count) throw error;
    return output.result('Some files could not be searched. Check the path and refine the search.', 'rg');
  }
}
