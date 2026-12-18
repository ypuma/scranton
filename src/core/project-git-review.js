import { gitError } from './project-git-command.js';
import { indexDigest, parseRawIndex, STATUS_LIMIT } from './git-status.js';

export const PATCH_LIMIT = 65536;
const flags = ['--cached', '--raw', '--no-abbrev', '-z', '--ita-invisible-in-index', '--ignore-submodules=dirty'];
export const diffOptions = ['--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short'];
export const stale = () => gitError(409, 'The branch or staged content changed. Review it again.');

// Reuse the repository-root check to resolve both the commit and the
// branch. Pin every comparison to this object, even if HEAD moves later.
export async function resolveRoot(git, review) {
  const options = review ? ['--revs-only', 'HEAD', '--symbolic-full-name', 'HEAD'] : [];
  const output = await git(['rev-parse', '--show-toplevel', ...options], { exact: true });
  const result = review && /\n([0-9a-f]{40}|[0-9a-f]{64})\n(?:(HEAD|refs\/heads\/[^\n]+)\n)?$/.exec(output);
  if (!result) return { root: output.replace(/\r?\n$/, '') };
  // A shadowing ref named HEAD can suppress the symbolic name.
  const sym = result[2] ?? (await git(['symbolic-ref', '--quiet', 'HEAD'], { exact: true, missing: true }))?.trim() ?? 'HEAD';
  if (sym !== 'HEAD' && !sym.startsWith('refs/heads/')) throw stale();
  return { root: output.slice(0, result.index), head: result[1], branch: sym === 'HEAD' ? '(detached)' : sym.slice(11) };
}

async function unborn(git) {
  const [ref, empty, current] = await Promise.all([
    git(['symbolic-ref', 'HEAD'], { exact: true }),
    git(['hash-object', '-t', 'tree', '--stdin']),
    git(['rev-parse', '--verify', '--quiet', 'HEAD'], { missing: true }),
  ]);
  if (current !== null || !ref.startsWith('refs/heads/') || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(empty)) throw stale();
  return { branch: ref.slice(11).trimEnd(), head: null, base: empty.trim() };
}

function indexPath(entries, file) {
  if (entries.has(file) || process.platform !== 'darwin') return file;
  // APFS accepts both Unicode spellings. Only retry Git's lookup when
  // there is a unique matching spelling in the index.
  const requested = file.normalize();
  let found;
  for (const path of entries.keys()) {
    if (path.normalize() !== requested) continue;
    if (found) throw stale();
    found = path;
  }
  return found ?? file;
}

function checkSelection(review, partial, file) {
  // Git treats a literal directory argument as a prefix and may return
  // several rows. Match the complete set, including removals.
  let seen = 0;
  for (const [path, entry] of review.entries) {
    if (path !== file && !path.startsWith(file + '/')) continue;
    if (entry !== partial.entries.get(path)) throw stale();
    seen++;
  }
  if (partial.entries.size !== seen) throw stale();
}

export async function stagedReview(git, ref, mergeParents, { patch = false, file } = {}) {
  const { branch, head, base = head } = ref.head ? ref : await unborn(git);
  const scoped = file !== undefined;
  const display = name => git([
    ...(scoped && process.platform === 'darwin' ? ['-c', 'core.precomposeunicode=false'] : []),
    'diff', ...diffOptions, ...flags, '--patch', ...(scoped ? ['--no-renames'] : []), base,
    '--', ...(scoped ? [name] : []),
  ], { patch: true, indexed: true, cap: PATCH_LIMIT });
  const [all, first] = await Promise.all([
    (!patch || scoped) && git(['diff-index', ...flags, '--no-renames', base, '--'], { cap: STATUS_LIMIT, exact: true }),
    patch && display(file),
  ]);
  // An all-files patch carries its own index entries from the same
  // process. Two separate status checks can miss a change and restore.
  const review = parseRawIndex(all === false ? first.records : all);
  let shown = first;
  if (scoped) {
    const name = indexPath(review.entries, file);
    if (file !== name) shown = await display(name);
    checkSelection(review, parseRawIndex(shown.records), name);
  }
  if (review.conflicts) {
    if (!patch) throw gitError(409, 'Resolve the merge conflicts before committing.');
    return { text: shown.text, truncated: shown.truncated, conflicts: review.conflicts };
  }
  const snapshot = indexDigest(branch, head, mergeParents, review.entries.values());
  return patch ? { text: shown.text, truncated: shown.truncated, snapshot } : { snapshot };
}
