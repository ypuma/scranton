import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tempDir } from './helpers.js';
import { gitCommand } from '../../src/core/project-git-command.js';
import { projectGit } from '../../src/core/project-git.js';
import { runCli } from '../../src/core/cli.js';
import { createSession } from '../../src/core/session.js';
import { createProjectRegistry } from '../../src/core/projects.js';

async function fixture(t) {
  const root = tempDir(t, 'repo-', '.scratch/project-git'), workspace = path.join(root, 'work'), dataDir = path.join(root, 'data');
  await fs.mkdir(workspace);
  const env = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    SCRANTON_CREDENTIALS_DIR: path.join(root, 'credentials'), PI_CODING_AGENT_DIR: path.join(root, 'pi') };
  const git = (action, ...args) => projectGit(workspace, action, args, { env, dataDir });
  return { root, workspace, dataDir, env, git, write: (file, value) => fs.writeFile(path.join(workspace, file), value) };
}

test('first commit and subsequent partial staging preserve the index and unstaged work', async (t) => {
  const { git, write } = await fixture(t);
  assert.deepEqual(await git('status'), { repository: false });
  await git('init');
  assert.deepEqual(await git('log'), { commits: [], next: null });
  await write('a [sample].txt', 'one\n');
  await write('-b.txt', 'before\n');
  await git('stage', 'a [sample].txt', '-b.txt');
  await git('unstage', '-b.txt');
  assert.deepEqual((await git('status')).files.map((f) => [f.path, f.index]), [['a [sample].txt', 'A'], ['-b.txt', '?']]);
  await git('stage', '-b.txt');
  await git('commit', 'Base');
  await write('-b.txt', 'unrelated\n');
  await write('a [sample].txt', 'two\n');
  await git('stage', 'a [sample].txt');
  await write('a [sample].txt', 'three\n');
  assert.match((await git('diff', 'staged')).text, /\+two/);
  assert.match((await git('diff')).text, /\+three/);
  await git('commit', 'Only staged edits');
  const { commits } = await git('log');
  assert.deepEqual(commits.map((c) => c.subject), ['Only staged edits', 'Base']);
  const show = await git('show', commits[0].id.slice(0, 10));
  assert.equal(show.id, commits[0].id);
  assert.match(show.text, /\+two/);
  assert.doesNotMatch(show.text, /three|unrelated|-b\.txt/);
  assert.equal((await git('status')).files.length, 2);
  await assert.rejects(git('commit', 'Nothing staged'), /no changes added|nothing to commit/);
  await assert.rejects(git('stage', '../outside'), /project-relative/);
  await assert.rejects(git('show', '--all'), /commit hash/);
});

test('ask calls the selected model with the immutable commit, bounded patch, and no tools', async (t) => {
  const { workspace, git, write, dataDir, env } = await fixture(t);
  await git('init'); await write('large.txt', 'line one\n'.repeat(8000)); await write('z.js', 'export const after = true;');
  await git('stage', 'large.txt', 'z.js'); await git('commit', 'Add lines');
  const id = (await git('log')).commits[0].id;
  await write('large.txt', 'private working copy');
  env.SCRANTON_MICHAEL_PROVIDER = 'anthropic';
  env.SCRANTON_MICHAEL_MODEL = 'claude-opus-5-5';
  env.ANTHROPIC_API_KEY = 'test-fixture-api-key';
  delete env.ANTHROPIC_OAUTH_TOKEN;
  let payload;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    payload = JSON.parse(init.body);
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'It adds lines to large.txt.' } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }
    ];
    return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const result = await projectGit(workspace, 'ask', [id, 'What changed?'], { dataDir, env });
  assert.equal(result.text, 'It adds lines to large.txt.');
  assert.equal(result.id, id);
  assert.equal(payload.tools, undefined);
  const input = JSON.parse(payload.messages[0].content[0].text);
  assert.equal(input.question, 'What changed?');
  assert.ok(input.commit.includes(id));
  assert.match(input.commit, /Diff truncated/);
  assert.match(input.commit, /z\.js/, 'the question includes a file overview before the excerpt');
  assert.doesNotMatch(input.commit, /private working copy/);
  assert.ok(input.commit.length < 24500);
});

test('linked worktrees use their own branch and index even with an ambient GIT_DIR', async (t) => {
  const { root, workspace, env, dataDir, git, write } = await fixture(t);
  await git('init'); await write('a', 'base'); await git('stage', 'a'); await git('commit', 'Base');
  const other = path.join(root, 'linked');
  await promisify(execFile)('git', ['-C', workspace, 'worktree', 'add', '-q', '-b', 'feature', other], { env });
  const options = { env: { ...env, GIT_DIR: path.join(workspace, '.git'), GIT_INDEX_FILE: path.join(workspace, '.git', 'index') }, dataDir };
  await fs.writeFile(path.join(other, 'b'), 'change');
  await projectGit(other, 'stage', ['b'], options);
  await projectGit(other, 'commit', ['Feature'], options);
  assert.equal((await projectGit(other, 'status', [], options)).branch, 'feature');
  assert.deepEqual((await git('log')).commits.map((c) => c.subject), ['Base']);
  const misplaced = path.join(root, 'wrong');
  await fs.mkdir(misplaced);
  await fs.writeFile(path.join(misplaced, '.git'), 'gitdir: ' + path.join(workspace, '.git') + '\n');
  await assert.rejects(projectGit(misplaced, 'status', [], options), /another working tree|root of the Git working tree/);
});

test('session Git command scopes CLI operations to the project without creating a chat', async (t) => {
  const { root, workspace, dataDir, env } = await fixture(t);
  const registry = createProjectRegistry({ dataDir });
  const project = registry.addProject({ name: 'Repo', workspace });
  const session = createSession({ values: { data: dataDir, project: project.id }, cwd: root, env, pipelineCheck: () => null });
  let out = '';
  const stream = { write: (s) => { out += s; } };
  const ui = { run: async (argv) => assert.equal(await runCli(argv, { cwd: root, env, stdout: stream, stderr: stream }), 0, out) };
  await session.submit('/git init', ui);
  await session.submit('/git status', ui);
  assert.match(out, /Working tree clean/);
  let argv;
  await session.submit("/git ask HEAD What's different here?", { run: async (args) => { argv = args; } });
  assert.deepEqual(argv.slice(-3), ['ask', 'HEAD', "What's different here?"]);
  assert.deepEqual(registry.listChats(project.id), []);
  await assert.rejects(fs.stat(path.join(root, '.git')), { code: 'ENOENT' });
});

async function prepared(t) {
  const repo = await fixture(t);
  const { workspace, env, git, write } = repo;
  const raw = async (...argv) => (await promisify(execFile)('git', ['-C', workspace, ...argv], { env })).stdout;
  await git('init');
  await raw('symbolic-ref', 'HEAD', 'refs/heads/main');
  return { ...repo, raw, async base() { await write('a', 'one\n'); await git('stage', 'a'); await git('commit', 'First'); } };
}

test('snapshot covers staged bytes, HEAD, mode and branch without rejecting unrelated work', async t => {
  const { git, raw, write, workspace } = await prepared(t);
  const snapshot = async () => (await git('status')).snapshot;
  const unborn = await snapshot();
  assert.match(unborn, /^[0-9a-f]{64}$/);
  await write('a', 'one\n'); await git('stage', 'a');
  const first = await snapshot();
  assert.notEqual(first, unborn);
  const initial = await git('diff', 'staged');
  assert.equal(first, initial.snapshot);
  assert.equal(initial.truncated, false);
  await git('commit', 'First', first);
  const clean = await snapshot();
  assert.notEqual(clean, first);
  await raw('switch', '-qc', 'feature');
  assert.notEqual(await snapshot(), clean, 'same commit, different branch');
  await raw('switch', '-q', 'main');
  assert.equal(await snapshot(), clean);
  await write('a', 'two\n'); await git('stage', 'a');
  const reviewed = await snapshot();
  await write('b', 'untracked\n');
  await write('a', 'three\n');
  assert.equal(await snapshot(), reviewed, 'working copy changes do not affect staged content');
  await git('stage', 'a');
  const changed = await snapshot();
  assert.notEqual(changed, reviewed, 'the same M code can represent different bytes');
  await assert.rejects(git('commit', 'Stale message', reviewed), e => e.status === 409 && /changed/i.test(e.message));
  assert.equal(await snapshot(), changed);
  assert.equal((await git('log')).commits.length, 1);
  await assert.rejects(git('commit', 'Bad token', 'bad-snapshot'), { status: 400 });
  await raw('update-index', '--chmod=+x', 'a');
  assert.notEqual(await snapshot(), changed);
  await assert.rejects(git('commit', 'Wrong mode', changed), { status: 409 });
  await raw('update-index', '--chmod=-x', 'a');
  await write('a', 'four\n');
  await git('commit', 'Reviewed version', changed);
  assert.equal(await raw('show', 'HEAD:a'), 'three\n');
  assert.equal(await fs.readFile(path.join(workspace, 'a'), 'utf8'), 'four\n');
  const before = await snapshot();
  await raw('commit', '--allow-empty', '-qm', 'Moved');
  assert.notEqual(await snapshot(), before);
});

test('porcelain v2 retains branch display through unborn, tracking, divergence, gone and detached states', async t => {
  const { git, base, raw } = await prepared(t);
  async function compare() {
    const expected = (await raw('status', '--porcelain=v1', '-z', '--branch')).split('\0')[0].slice(3);
    const status = await git('status');
    assert.equal(status.branch, expected);
    assert.ok(Object.hasOwn(status, 'head'));
  }
  await compare();
  await base();
  await raw('branch', 'other');
  await raw('branch', '--set-upstream-to', 'other');
  await compare();
  await raw('commit', '-qm', 'Local', '--allow-empty');
  await compare();
  const id = (await raw('commit-tree', 'HEAD^{tree}', '-p', 'other', '-m', 'Upstream')).trim();
  await raw('update-ref', 'refs/heads/other', id);
  await compare();
  await raw('update-ref', '-d', 'refs/heads/other');
  await compare();
  await raw('checkout', '--detach', '-q');
  await compare();
});

test('literal filenames survive both sides of partial staging and per-file review', async t => {
  const { git, raw, write } = await prepared(t);
  const names = [' a  b ', '-note [2]', 'ümlaut', 'a\u202eb.txt'];
  if (process.platform !== 'win32') names.push('a\nb', ' x\ty', '   ', ':glob*');
  else names[0] = ' a  b';
  for (const name of names) await write(name, 'initial ' + name + '\n');
  await git('stage', ...names);
  const status = await git('status');
  assert.deepEqual(status.files.map(x => x.path.normalize()).sort(), names.slice().sort());
  await git('commit', 'Tracked', status.snapshot);
  for (const name of names) {
    await write(name, 'index ' + name + '\n');
    await git('stage', name);
    await write(name, 'working ' + name + '\n');
  }
  const both = await git('status');
  assert.ok(both.files.every(x => x.index === 'M' && x.worktree === 'M'));
  for (const name of names.slice(-3)) {
    const staged = await git('diff', 'staged', name);
    assert.equal(staged.snapshot, both.snapshot);
    assert.match(staged.text, /\+index /);
    assert.doesNotMatch(staged.text, /\+working /);
    assert.equal(staged.text.match(/^diff --git /gm)?.length, 1);
    const unstaged = await git('diff', 'unstaged', name);
    assert.match(unstaged.text, /\+working /);
    assert.equal(unstaged.text.match(/^diff --git /gm)?.length, 1);
  }
  assert.ok((await raw('status', '-z')).length);
  for (const ref of ['.', '../other', '.git/config', '/outside', 'a/../b', 'C:\\Windows']) {
    await assert.rejects(git('diff', 'unstaged', ref), { status: 400 });
  }
});

test('untracked preview is bounded to that regular untracked file and refuses links, directories and ignored files', async t => {
  const { git, root, workspace, write } = await prepared(t);
  await write('draft', 'é'.repeat(50000));
  await write('.gitignore', 'omitted\n');
  await write('omitted', 'never show');
  await fs.mkdir(path.join(workspace, 'folder'));
  await write('folder/inner', 'ok\n');
  const preview = await git('diff', 'untracked', 'draft');
  assert.equal(preview.truncated, true);
  assert.ok(preview.text.length < 65536 && !preview.text.includes('\uFFFD') && preview.text.startsWith('éé'));
  assert.equal((await git('diff', 'untracked', 'folder/inner')).text, 'ok\n');
  for (const name of ['omitted', 'folder', '.git/HEAD', '../work/draft']) {
    await assert.rejects(git('diff', 'untracked', name));
  }
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(root, 'work', 'omitted'), path.join(workspace, 'link'));
    await assert.rejects(git('diff', 'untracked', 'link'));
  }
  await git('stage', 'draft');
  await assert.rejects(git('diff', 'untracked', 'draft'));
  const diff = await git('diff', 'staged');
  assert.equal(diff.truncated, true);
  assert.match(diff.text, /Diff truncated/);
  assert.equal(diff.snapshot, (await git('status')).snapshot);
});

test('unmerged files are distinct, including add/add, and a conflicting index cannot commit', async t => {
  const { raw, git, base, write } = await prepared(t);
  await base();
  for (const branch of ['feature', 'main']) {
    await raw('checkout', '-q', ...(branch === 'feature' ? ['-b'] : []), branch);
    await write('a', 'a ' + branch);
    await write('b', 'b ' + branch);
    await git('stage', 'a', 'b');
    await git('commit', branch);
  }
  await assert.rejects(raw('merge', '--no-edit', 'feature'));
  const status = await git('status');
  assert.deepEqual(status.files.map(f => [f.path, f.index, f.worktree, f.conflicted]), [['a','U','U',true], ['b','A','A',true]]);
  await assert.rejects(git('commit', 'Unsafe', status.snapshot), e => e.status === 409 && /conflict/i.test(e.message));
  await assert.rejects(git('unstage', 'a', 'b'), { status: 409 });
  assert.equal((await git('status')).snapshot, status.snapshot);
  await write('a', 'done'); await write('b', 'done');
  await git('stage', 'a', 'b');
  assert.notEqual((await git('status')).snapshot, status.snapshot);
});

test('a restaging hook can fail safely and a verbose hook preserves Git’s commit outcome', { skip: process.platform === 'win32' }, async t => {
  const { raw, git, base, write, workspace } = await prepared(t);
  await base();
  const hook = path.join(workspace, '.git/hooks/pre-commit');
  await write('a', 'staged\n'); await git('stage', 'a');
  const old = await git('status');
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, '#!/bin/sh\nprintf reformatted > a\ngit add -- a\necho "Review again" >&2\nexit 1\n', { mode: 0o700 });
  await assert.rejects(git('commit', 'Edited', old.snapshot), /Review again/);
  const fresh = await git('status');
  assert.notEqual(fresh.snapshot, old.snapshot);
  await assert.rejects(git('commit', 'Edited', old.snapshot), { status: 409 });
  await fs.writeFile(hook, '#!/bin/sh\nhead -c 2097152 /dev/zero | tr "\\000" x >&2\n');
  await git('commit', 'Edited', fresh.snapshot);
  assert.equal(await raw('show', 'HEAD:a'), 'reformatted');
  assert.equal((await git('log')).commits.length, 2);
});

test('a pinned history page keeps its anchor when another commit appears', async t => {
  const { git, raw, base } = await prepared(t);
  await base();
  const before = await git('status');
  await raw('commit', '--allow-empty', '-qm', 'Added later');
  assert.deepEqual((await git('log', '0', before.head)).commits.map(c => c.subject), ['First']);
  await assert.rejects(git('log', '0', '--all'), { status: 400 });
});

test('untracked preview ignores stash metadata and respects path spelling on macOS', async t => {
  const { base, write, raw, git } = await prepared(t);
  await base();
  await write('a', 'stash this');
  await raw('stash', 'push', '-q');
  await raw('config', 'status.showStash', 'true');
  await raw('config', 'core.precomposeUnicode', 'true');
  const decomposed = 'u\u0308.txt';
  await write(decomposed, 'untracked file');
  const { files } = await git('status');
  assert.equal(files.length, 1);
  for (const name of [files[0].path, decomposed]) {
    assert.equal((await git('diff', 'untracked', name)).text, 'untracked file');
  }
});

test('a nested repository is identified as a directory without staging it', async t => {
  const { raw, git, write } = await prepared(t);
  await raw('init', '-q', 'nested');
  await write('nested/inner', 'separate repository');
  const name = process.platform === 'win32' ? 'sample.txt' : 'Q:sample.txt';
  await write(name, 'ordinary file');
  const item = (await git('status')).files.find(f => f.path === 'nested/');
  assert.equal(item?.directory, true);
  await git('stage', name);
  assert.equal((await git('status')).files.find(f => f.path === name).index, 'A');
  await assert.rejects(git('stage', 'nested/'), { status: 400 });
});

test('a pending merge with an identical tree still changes the approval snapshot', async t => {
  const { raw, base, git } = await prepared(t);
  await base();
  const id = (await raw('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Additional parent')).trim();
  const before = await git('status');
  await raw('merge', '-s', 'ours', '--no-ff', '--no-commit', id);
  const merging = await git('status');
  assert.notEqual(merging.snapshot, before.snapshot);
  assert.deepEqual(merging.mergeParents, [id]);
  await assert.rejects(git('commit', 'Unseen parent', before.snapshot), { status: 409 });
  await raw('merge', '--quit');
  assert.equal((await git('status')).snapshot, before.snapshot);
  await assert.rejects(git('commit', 'Former merge', merging.snapshot), { status: 409 });
});

test('a large commit summary may be clipped but never aborts a successful commit', async t => {
  const { write, git, raw } = await prepared(t);
  const names = Array.from({ length: 420 }, (_, n) => 'example-' + n + '-' + 'x'.repeat(50));
  for (const name of names) await write(name, 'x');
  await raw('add', '--all');
  const review = await git('status');
  assert.equal(review.files.length, names.length);
  const patch = await git('diff', 'staged');
  assert.equal(patch.snapshot, review.snapshot);
  assert.equal(patch.truncated, true);
  assert.ok(patch.text.startsWith('diff --git '));
  assert.ok(patch.text.endsWith('[Diff truncated]\n'));
  assert.ok(patch.text.length >= 65536);
  const result = await git('commit', 'Large', review.snapshot);
  assert.match(result.text, /output truncated/);
  assert.equal((await git('status')).files.length, 0);
  assert.equal((await git('log')).commits.length, 1);
});

test('a post-commit hook leaving a pipe open cannot turn a successful exit into a timeout', { skip: process.platform === 'win32' }, async t => {
  const { raw, git, base, workspace, write } = await prepared(t);
  await base();
  const hook = path.join(workspace, '.git/hooks/post-commit');
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, '#!/bin/sh\nsleep 4 &\n', { mode: 0o700 });
  await write('a', 'another version'); await git('stage', 'a');
  const review = await git('status');
  const started = Date.now();
  await git('commit', 'Committed', review.snapshot);
  assert.ok(Date.now() - started < 3000, 'waiting for the background hook instead of Git itself');
  assert.equal((await raw('log', '--oneline')).trim().split('\n').length, 2);
});

test('a concurrent stage and restore cannot label a different patch with the original snapshot', { skip: process.platform === 'win32' }, async t => {
  const { root, git, write, env, base } = await prepared(t);
  await base();
  await write('a', 'review A\n'); await git('stage', 'a');
  const review = await git('status');
  // The shim swaps in B for the index read, then puts everything back
  // before the caller can issue a second status query.
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'git'), [
    '#!/bin/sh', 'set -eu', 'export PATH="$ORIGINAL_PATH"',
    'case " $* " in',
    '  *" diff "*" --cached "*)',
    '    printf "review B\\n" > a', '    git add -- a',
    '    git "$@"',
    '    printf "review A\\n" > a', '    git add -- a', '    ;;',
    '  *) exec git "$@" ;;', 'esac', '',
  ].join('\n'), { mode: 0o700 });
  env.ORIGINAL_PATH = env.PATH;
  env.PATH = bin + ':' + env.PATH;
  const displayed = await git('diff', 'staged');
  assert.match(displayed.text, /\+review B/);
  assert.notEqual(displayed.snapshot, review.snapshot);
  assert.equal((await git('status')).snapshot, review.snapshot);
  await assert.rejects(git('commit', 'Saw B', displayed.snapshot), { status: 409 });
});

test('a staged submodule update remains visible even if local diff settings hide it', async t => {
  const { raw, base, git } = await prepared(t);
  await base();
  const head = (await raw('rev-parse', 'HEAD')).trim();
  await raw('config', 'diff.ignoreSubmodules', 'all');
  await raw('update-index', '--add', '--cacheinfo', '160000,' + head + ',dep');
  const review = await git('status');
  assert.equal(review.files[0].index, 'A');
  for (const args of [[], ['dep']]) {
    const patch = await git('diff', 'staged', ...args);
    assert.ok(patch.text.includes('Subproject commit ' + head));
    assert.equal(patch.snapshot, review.snapshot);
  }
  await git('commit', 'Stage gitlink', review.snapshot);
});

test('staged review matches status across rename, mode, intent, order and ref variants', async t => {
  const { workspace, raw, base, git, write } = await prepared(t);
  await base();
  const verify = async () => {
    const review = await git('status');
    for (const args of [[], ['a'], ['new'], ['dir'], ['dir/b'], ['missing']]) {
      const shown = await git('diff', 'staged', ...args);
      assert.equal(shown.snapshot, review.snapshot, 'snapshot for ' + (args[0] ?? 'everything'));
    }
    return review.snapshot;
  };
  await verify();
  await raw('mv', 'a', 'new');
  await fs.mkdir(path.join(workspace, 'dir'));
  await write('dir/b', 'another\n'); await git('stage', 'dir/b');
  await write('intent', 'not staged yet\n'); await raw('add', '-N', 'intent');
  await raw('update-index', '--chmod=+x', 'dir/b');
  const renamed = await verify();
  await write('.git/custom-order', 'new\ndir\na\n');
  await raw('config', 'diff.orderFile', '.git/custom-order');
  assert.equal(await verify(), renamed);
  assert.match((await git('diff', 'staged')).text, /rename to new/);
  await raw('switch', '--detach');
  const detached = await verify();
  assert.notEqual(renamed, detached);
  await git('commit', 'Detached', detached);
  await raw('rm', '--cached', 'new');
  await raw('add', '-N', 'new');
  await git('commit', 'Delete', await verify());
  assert.equal(await raw('ls-tree', 'HEAD', '--', 'new'), '');
});

test('resolved changes remain inspectable during a merge with other unresolved paths', async t => {
  const { raw, base, git, write } = await prepared(t);
  await base();
  await raw('switch', '-qc', 'feature');
  await write('a', 'theirs\n'); await write('b', 'already resolved\n');
  await git('stage', 'a', 'b'); await git('commit', 'Theirs');
  await raw('switch', '-q', 'main');
  await write('a', 'ours\n'); await git('stage', 'a'); await git('commit', 'Ours');
  await assert.rejects(raw('merge', '--no-edit', 'feature'));
  for (const files of [[], ['b']]) {
    const patch = await git('diff', 'staged', ...files);
    assert.equal(patch.conflicts, 1);
    assert.equal(patch.snapshot, undefined);
    assert.match(patch.text, /\+already resolved/);
  }
  await assert.rejects(git('commit', 'Unresolved', (await git('status')).snapshot), /conflict/);
});

test('scoped review respects the literal spelling of the staged index on macOS', { skip: process.platform !== 'darwin' }, async t => {
  const { git, raw, base, write } = await prepared(t);
  await base();
  const name = 'résumé.md', decomposed = name.normalize('NFD');
  await write(name, 'original spelling\n');
  const hash = (await raw('hash-object', '-w', name)).trim();
  await raw('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', '100644,' + hash + ',' + decomposed);
  for (const setting of ['true', 'false']) {
    await raw('config', 'core.precomposeunicode', setting);
    const status = await git('status');
    assert.ok(status.files.some(f => f.path === decomposed && f.index === 'A'));
    for (const path of [decomposed, name]) {
      const shown = await git('diff', 'staged', path);
      assert.match(shown.text, /\+original spelling/);
      assert.equal(shown.snapshot, status.snapshot);
    }
  }
});

test('a shadowing ref named HEAD still compares against the checked-out commit', async t => {
  const { git, raw, base, write } = await prepared(t);
  await base();
  const id = (await raw('rev-parse', 'HEAD')).trim();
  await raw('update-ref', 'refs/heads/HEAD', id);
  await write('a', 'the reviewed version\n');
  await git('stage', 'a');
  const review = await git('status'), patch = await git('diff', 'staged');
  assert.match(patch.text, /-one/);
  assert.equal(patch.snapshot, review.snapshot);
});

test('Windows separators resolve in review without changing POSIX backslash filenames', async t => {
  const { git, workspace, write } = await prepared(t);
  const name = 'src\\thing';
  if (process.platform === 'win32') await fs.mkdir(path.join(workspace, 'src'));
  await write(name, 'literal\n');
  assert.match((await git('diff', 'untracked', name)).text, /literal/);
  await git('stage', name);
  assert.match((await git('diff', 'staged', name)).text, /\+literal/);
});

test('a size limit in the middle of a character does not imply a corrupt filename', async t => {
  const { workspace, raw, env } = await prepared(t);
  await raw('config', 'test.message', 'ü');
  const git = gitCommand(workspace, { env });
  await assert.rejects(git(['config', 'test.message'], { cap: 1, exact: true }), { status: 413 });
});

test('cancelling an incomplete raw stream reports cancellation', { skip: process.platform === 'win32' }, async t => {
  const { root, workspace, env } = await prepared(t);
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'git'), '#!/bin/sh\nprintf ":100644"\ntouch started\nexec sleep 20\n', { mode: 0o700 });
  const control = new AbortController();
  const git = gitCommand(workspace, { env: { ...env, PATH: bin + ':' + env.PATH }, signal: control.signal });
  const pending = git(['diff'], { patch: true, indexed: true });
  const started = path.join(workspace, 'started');
  for (let i = 0; i < 100 && !await fs.stat(started).catch(() => null); i++) await new Promise(resolve => setTimeout(resolve, 10));
  control.abort();
  await assert.rejects(pending, /aborted/);
  assert.ok(await fs.stat(started));
});
