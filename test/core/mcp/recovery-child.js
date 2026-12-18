import fs from 'node:fs';
import path from 'node:path';
import { createDurableRuntime } from '../../../src/core/durable/index.js';
import { createScriptedProvider, getModel } from '../../../src/core/llm/index.js';
import { startAgent, readAgentHistory } from '../../../src/core/agent/index.js';
import { parseMcpConfig } from '../../../src/core/mcp/config.js';
import { fixture } from './setup.js';

const [dir, phase, point] = process.argv.slice(2);
const log = path.join(dir, 'stdio.jsonl');
const mcp = parseMcpConfig({ mcpServers: { test: { command: process.execPath, args: [fixture, log], autoApprove: ['get-item', 'hang'] } } }, { PATH: '/usr/bin:/bin', SCRANTON_CREDENTIALS_DIR: dir, PI_CODING_AGENT_DIR: path.join(dir, 'empty-pi') });
const runtime = await createDurableRuntime({
  databasePath: path.join(dir, 'db.sqlite'), markerDir: path.join(dir, 'markers'), env: {},
  name: 'scranton-mcp-test', executorId: path.basename(dir), appVersion: 'mcp',
  systemDatabaseUrl: process.env.SCRANTON_TEST_DBOS_URL,
});
const code = point === 'during' ? 'await tools.mcp__test__hang({})'
  : 'const a=await tools.mcp__test__get_item({id:1});' + (point === 'between' ? 'await tools.mcp__test__get_item({id:2});' : '') + 'return a.structuredContent.amount';
const llm = createScriptedProvider(phase === 'crash'
  ? [{ toolCalls: [{ name: 'codemode', id: 'one', arguments: { code } }] }]
  : [{ text: 'Recovered [TASK_COMPLETE]' }]);
if (phase === 'crash' && point === 'during') {
  setInterval(() => { if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('tools/call')) process.exit(77); }, 10);
}
const agent = startAgent({
  invocationKey: 'same', cwd: dir, hiveDir: dir, runId: 'r', agentId: 'dwight', instanceId: 'i', sessionId: 'session', message: 'do task',
  env: { SCRANTON_CREDENTIALS_DIR: dir, PI_CODING_AGENT_DIR: path.join(dir, 'empty-pi') }, mcp, runtime, llm, model: getModel('openai', 'gpt-4o'), agentConfig: { tools: ['read'], keywords: ['TASK_COMPLETE'] },
  onToolEnd(result, step) {
    if (phase === 'crash' && step.endsWith(':mcp:0')) process.exit(77);
    fs.appendFileSync(path.join(dir, 'ends.jsonl'), JSON.stringify({ ...result, step }) + '\n');
  },
});
const result = await agent.done;
const history = await readAgentHistory(runtime, agent.workflowId);
await runtime.shutdown();
console.log(JSON.stringify({ result, tool: history.find(m => m.role === 'toolResult') }));
if (!result.ok) process.exitCode = 1;
