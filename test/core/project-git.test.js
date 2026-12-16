import './isolation-test-root.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tempDir } from './helpers.js';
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
  await git('init'); await write('large.txt', 'line one\n'.repeat(8000));
  await git('stage', 'large.txt'); await git('commit', 'Add lines');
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
