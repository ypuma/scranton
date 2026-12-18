// Filesystem and regexp work here runs exclusively in the cancellable worker.
import fs from 'node:fs';
import path from 'node:path';
import { globMatcher } from './glob.js';
import { existingEntry, readFlags, relativePath, resolveToolPath, sameRevision } from './path.js';
import { compare, excluded, unsafeName } from './search-results.js';

function ignoreRules(dir, inherited, tool, warn) {
  const rules = inherited.slice();
  for (const name of ['.gitignore', '.ignore', tool === 'grep' ? '.rgignore' : '.fdignore']) {
    const file = path.join(dir, name);
    let text, fd;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (!stat.isFile() || stat.size > 1024 * 1024) { warn('An ignore file could not be read.'); continue; }
      fd = fs.openSync(file, readFlags);
      if (!sameRevision(stat, fs.fstatSync(fd))) throw Error();
      const bytes = Buffer.allocUnsafe(stat.size);
      if (fs.readSync(fd, bytes) !== stat.size || !sameRevision(stat, fs.lstatSync(file))) throw Error();
      text = bytes.toString('utf8');
    } catch { warn('An ignore file could not be read.'); continue; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    for (let pattern of text.split(/\r?\n/)) {
      if (!pattern || pattern.startsWith('#')) continue;
      const negated = pattern.startsWith('!');
      if (negated) pattern = pattern.slice(1);
      pattern = pattern.replace(/(?<!\\) +$/, '');
      const directory = pattern.endsWith('/');
      if (directory) pattern = pattern.slice(0, -1);
      const anchored = pattern.startsWith('/');
      if (anchored) pattern = pattern.slice(1);
      if (!pattern) continue;
      try { rules.push({ dir, directory, negated, match: globMatcher(pattern, { basename: !anchored }) }); }
      catch { warn('An invalid ignore rule was skipped.'); }
    }
  }
  return rules;
}

export function* walk({ base, file, parents }, ctx, tool, warn, include, exclude) {
  if (file) { yield { file, name: path.basename(file), directory: false }; return; }
  function* visit(dir, inherited) {
    let rules, entries;
    try {
      resolveToolPath(ctx, dir);
      rules = ignoreRules(dir, inherited, tool, warn);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { warn('Some folders could not be searched.'); return; }
    // Same directory-first traversal as rg --sort path. Sorting full path
    // strings afterward would change the first match for Foo/a vs Foo+Ext.
    if (tool === 'grep') entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      if (excluded(entry.name) || unsafeName(entry.name) || entry.isSymbolicLink()) continue;
      const directory = entry.isDirectory();
      if (!directory && !entry.isFile()) continue;
      const file = path.join(dir, entry.name), name = relativePath(base, file);
      if (exclude?.(name, directory)) continue;
      let ignored = false, previous, relative;
      // The last matching rule wins. Adjacent rules share their base directory.
      for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i];
        if (rule.directory && !directory) continue;
        if (rule.dir !== previous) {
          previous = rule.dir;
          relative = rule.dir === base ? name : relativePath(rule.dir, file);
        }
        if (rule.match(relative)) { ignored = !rule.negated; break; }
      }
      if (ignored && !include?.(name, directory)) continue;
      if (!directory || tool === 'find') yield { file, name, directory };
      if (directory) yield* visit(file, rules);
    }
  }
  let inherited = [];
  for (const dir of parents) inherited = ignoreRules(resolveToolPath(ctx, dir), inherited, tool, warn);
  yield* visit(base, inherited);
}

// Literal patterns can cross a chunk boundary. For long lines retain only
// enough overlap for the next chunk or the first hit and its surroundings.
function lineScanner({ expression, literal, width }, consume, warn) {
  let carry = '', left = false, hit, skip = false, number = 0;
  function feed(piece, end) {
    if (!hit && !skip) {
      carry += piece;
      if (!end && literal !== null && carry.length > 128 * 1024) {
        const index = carry.search(expression);
        const overlap = literal.length + width + 2;
        if (index >= 0 && index + width < carry.length) {
          const start = Math.max(0, index - width);
          hit = [carry.slice(start, index + width + 1), index - start, left || start > 0];
          carry = '';
        } else if (carry.length > overlap) {
          carry = carry.slice(-overlap);
          left = true;
        }
      } else if (literal === null && carry.length > 4 * 1024 * 1024) {
        warn('A line exceeded the regular expression limit. Use a literal pattern or narrow the search.');
        skip = true;
        carry = '';
      }
    }
    if (!end) return true;
    number++;
    let more = true;
    if (!skip) {
      if (hit) more = consume(number, ...hit, true);
      else {
        const text = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
        const index = text.search(expression);
        more = consume(number, text, index === -1 ? null : index, left, false);
      }
    }
    carry = ''; left = false; hit = undefined; skip = false;
    return more;
  }
  return (chunk, final) => {
    let start = 0, end;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      if (!feed(chunk.slice(start, end), true)) return false;
      start = end + 1;
    }
    return start === chunk.length && !(final && (carry || hit || skip)) || feed(chunk.slice(start), final);
  };
}

function scan(file, ctx, buffer, processChunk, warn) {
  let fd;
  try {
    const stat = existingEntry(ctx, file);
    if (!stat.isFile()) throw Error();
    fd = fs.openSync(file, readFlags);
    if (!sameRevision(stat, fs.fstatSync(fd))) throw Error();
    let decoder, size = 0, more = true;
    while (size < stat.size && more) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - size), size);
      if (!n) throw Error();
      if (!size) {
        const bom = n >= 2 && buffer.readUInt16BE();
        const utf16 = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : null;
        if (!utf16 && buffer.subarray(0, Math.min(n, 8192)).includes(0)) return true;
        decoder = new TextDecoder(utf16 ?? 'utf8');
      }
      size += n;
      const final = size === stat.size;
      more = processChunk(decoder.decode(buffer.subarray(0, n), { stream: !final }), final);
    }
    if (!sameRevision(stat, fs.lstatSync(file))) warn('A file changed during the search.');
    return more;
  } catch { warn('Some files could not be searched.'); return true; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function searchFiles({ args, scope, ctx }, output, warn, progress) {
  const literal = args.literal || !/[.*+?^\x24{}()|[\]\\]/.test(args.pattern) ? args.pattern : null;
  const pattern = args.literal ? args.pattern.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&') : args.pattern;
  const expression = new RegExp(pattern, args.ignoreCase ? 'i' : '');
  const patternGlob = scope.glob?.pattern;
  const matcher = patternGlob && globMatcher(patternGlob.replace(/^\/|\/$/g, ''));
  const glob = !matcher ? null : (name, dir) => (!patternGlob.endsWith('/') || dir) && matcher(name);
  const include = scope.glob?.negative ? null : glob, exclude = scope.glob?.negative ? glob : null;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const { context, width } = output;
  for (const { name, file } of walk(scope, ctx, 'grep', warn, include, exclude)) {
    if (include && !include(name)) continue;
    const before = [];
    const consume = (line, text, at, left, right) => {
      if (at !== null || output.after(name, line)) {
        if (at !== null && output.before()) {
          for (const args of before) if (!output.emit(name, ...args)) return false;
        }
        before.length = 0;
        const more = output.emit(name, line, text, at, left, right);
        if (at !== null && (output.count === 1 || output.count % 32 === 0)) progress();
        return more;
      }
      if (context) {
        before.push([line, text.slice(0, width + 1), null, left, right]);
        if (before.length > context) before.shift();
      }
      return true;
    };
    const scanner = lineScanner({ expression, literal, width }, consume, warn);
    if (!scan(file, ctx, buffer, scanner, warn)) break;
  }
}
