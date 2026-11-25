import fs from 'node:fs';
import path from 'node:path';

// Same exclusions as the worktree snapshot: never project content, often huge or private.
const SKIPPED = new Set(['.scranton-sandbox-owned', '.git', 'node_modules', '.scratch', '.pi', '.ssh', '.aws', '.azure', '.config', 'target', 'dist', 'build', 'out', '.next', 'coverage', '.npmrc', '.netrc', '.git-credentials', '.env']);
const MAX_LISTED = 200, MAX_VISITED = 5000, MAX_DEPTH = 6;

/**
 * A bounded file overview of the agent's working directory. Agents otherwise spend their first
 * model round trips on ls/find just to learn what exists. Names only, no contents; links are not followed.
 */
export function workspaceOverview(root) {
  const files = [];
  let visited = 0, complete = true;
  const walk = (dir, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { complete = false; return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (SKIPPED.has(entry.name)) continue;
      if (++visited > MAX_VISITED) { complete = false; return; }
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (/[\x00-\x1f\x7f]/.test(name)) continue;
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH) { files.push(`${name}/ (not expanded)`); complete = false; }
        else walk(path.join(dir, entry.name), name, depth + 1);
      } else if (entry.isFile()) files.push(name);
    }
  };
  walk(root, '', 0);
  const shown = files.slice(0, MAX_LISTED);
  // Private checkouts carry the sandbox marker; their .git points into isolation storage the sandbox hides.
  const isolated = fs.existsSync(path.join(root, '.scranton-sandbox-owned'));
  const intro = 'Your working directory is the project root. Tool paths are relative to it; there is no /workspace prefix.' +
    (isolated ? '\nGit is not available in this private checkout: Scranton tracks the changes itself, and gates receive the changed files in their message. Do not run git commands or request access to Scranton storage.' : '');
  if (!files.length) return `${intro}\nIt contains no project files yet.`;
  const more = files.length > shown.length ? `\n- ... and ${files.length - shown.length} more` : '';
  const note = complete ? '' : ' (partial listing)';
  return `${intro}\nProject files${note}, so you do not need to list them first:\n${shown.map((f) => `- ${f}`).join('\n')}${more}`;
}
