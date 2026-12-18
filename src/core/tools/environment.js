import { privateMcpNames } from '../mcp/config.js';

// Keep Git's identity fields. A broad AUTH match otherwise drops only the
// author and can silently attribute commits to the local system account.
const gitIdentity = /^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$/i;
const privateName = /^MCP_|SCRANTON_(?:RUN_LEASE|PARENT_GUARD|PIPELINE_KEY_)|API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE|(?:^|_)KEY$|(?:^|_)ACCESS_KEY_ID$|DATABASE_URL|^DBOS_/i;

export function privateEnvironmentName(name) {
  return privateName.test(name) && !gitIdentity.test(name);
}

export function childEnv(base = process.env, { projectGit = false, reserved } = {}) {
  // A local, user-initiated Git action may need the host SSH signing agent.
  const personal = privateMcpNames();
  return Object.fromEntries(Object.entries(base).filter(([name]) =>
    !personal.has(name) && !reserved?.has(name) && (!privateEnvironmentName(name) || projectGit && /^SSH_AUTH_SOCK$/i.test(name))));
}
