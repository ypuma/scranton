# Code Mode for MCP

Connect a trusted [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) server once and ask Scranton to use it. The model gets a single `codemode` tool. It can discover the available operations, run several requests and reduce the results in JavaScript before returning a small answer. The script interface follows [Pi's Code Mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md). Scranton owns the client, execution boundary, approvals and recovery.

## Start on the Mac

1. Open **Settings → MCP → Add server**. Use **HTTP** for a Streamable HTTP endpoint, **Local** for an executable speaking stdio, or **JSON** for one server definition. Give it a short name such as `ledger`.
2. Check the native confirmation. Local programs run with your account outside the project sandbox. Adding a server permits discovery, which can launch the program or contact the endpoint before any tool approval.
3. Choose **Check tools**. This tests the isolated JavaScript process and lists the permitted tools. It never sends `tools/call`.
4. Start a new run. Try “Use MCP to list the tools on ledger. Don't call any of them.” Then try “Use MCP to total the amounts for orders 41 and 42. Return the total and currency.” Review the server, tool and arguments of each request before you approve.

The Assistant and Team Developer can use Code Mode. The Planner can delegate to the Developer. Auto recognizes explicit requests such as “Use MCP” or “Nutze MCP”. Select Team explicitly for less direct instructions. An explicit Pipeline selection stays in Pipeline. Gate roles, scripted demos, network-off runs and pinned tool lists that omit `codemode` cannot use it. A working OS sandbox is required even in trusted host mode.

**Disable** or **Remove** affects future runs. Stop an active run if you need it to stop using a server immediately. Stopping cannot reverse an effect that a server already accepted.

## Personal settings

`scranton mcp path` prints the active file. On macOS it defaults to `~/Library/Application Support/dev.scranton.desktop/credentials/mcp.json`. The CLI respects an inherited `SCRANTON_CREDENTIALS_DIR`. On Unix, keep the directory owned by you and unwritable by others, and the file private (`chmod 600`). Scranton ignores repository MCP definitions and Pi profiles. Without enabled personal servers it leaves the tool out.

The desktop reads its personal `~/Library/Application Support/dev.scranton.desktop/.env` on launch. Put credentials there, outside any repository, with private permissions. For example, set `LEDGER_TOKEN` there and enter just `LEDGER_TOKEN` in **Bearer token variable**. Restart the app after changing the environment. For a terminal invocation, export the variable before starting Scranton. Workspace dotenv files cannot provide MCP credentials. Prefer names ending in `_TOKEN` or starting with `MCP_` so ordinary tool processes filter them even when MCP is disabled.

Example personal file with two servers. Replace the URL and executable with your own. The desktop JSON form and `mcp add` take just the object inside one named entry.

```json
{
  "mcpServers": {
    "ledger": {
      "url": "https://ledger.example/mcp",
      "headers": { "Authorization": "Bearer ${LEDGER_TOKEN}" },
      "description": "Look up order amounts",
      "tools": ["get-order"],
      "timeout": 30
    },
    "catalog": {
      "command": "/opt/catalog/bin/catalog-mcp",
      "args": ["--stdio"],
      "env": { "CATALOG_TOKEN": "${CATALOG_TOKEN}" }
    }
  }
}
```

- Use HTTPS or loopback HTTP. Redirects are refused. This client supports Streamable HTTP with JSON or server-sent responses, plus newline-delimited stdio. It tries `server/discover` and supports the older `initialize` handshake. Set `protocol` to `legacy` for servers that ignore discovery. Other values are `auto` (default) and `modern`. Use preconfigured credentials. Interactive OAuth, resources, prompts and server-initiated model calls are outside this client.
- Prefer an absolute executable and absolute argument paths. A command name uses the launch PATH. Scranton passes arguments directly without a shell. The process starts in a private `mcp-work/<name>` folder in Scranton's data directory (inside the credentials directory with a custom store). Specify an absolute `cwd` to change it. For filesystem servers use an explicit, narrow path. This working directory does not restrict what a trusted local executable can access. It inherits only an absolute-directory PATH and explicit `env` entries. Some servers need additional variables such as `HOME`. Grant only what they need.
- `tools` restricts a server to exact original names. An empty list exposes none. Omit it to allow discovery of all valid tools. `enabled` defaults to true. Up to 16 servers can be enabled. Server names and short descriptions are model-visible, so keep secrets out of both.
- **Every call asks by default**, including in bypass mode. You can explicitly set `"autoApprove": ["get-order"]` in your personal file or via the CLI. This permits every valid argument for that tool without a click. Use it only when you trust the server, tool and data scope. The desktop form never grants automatic approval.
- `timeout` is the per-server request limit in seconds (0.1–300, default 60). Discovery has a separate ten-second cap per server. The first script discovers all enabled servers concurrently. A failed discovery is normally cached for 30 seconds in the same agent invocation. Missing variables leave affected servers unavailable and manageable. Other valid servers stay usable.

## Command line

From a checkout, substitute `node bin/scranton.js` for `scranton`. Add `--json` for machine-readable output.

```sh
scranton mcp path
scranton mcp list
scranton mcp add catalog <<'JSON'
{"command":"/opt/catalog/bin/catalog-mcp","args":["--stdio"]}
JSON
scranton mcp test catalog
scranton mcp disable catalog
scranton mcp enable catalog
scranton mcp remove catalog
```

`mcp test` without a name checks all enabled servers. Listing does not connect. A test failure returns a nonzero exit code. For a pending approval, use the workflow ID, call ID and exact step shown by `scranton watch`. A nested step looks like `tool:0:0:mcp:1`.

## What the agent can write

The model supplies an async JavaScript function body in the `code` field. This example assumes the ledger server above returns structured order data. Users just ask in normal language.

```js
const rows = await Promise.all([41, 42].map(id => tools.mcp__ledger__get_order({ id })));
if (rows.some(row => row.isError || !row.structuredContent)) throw Error("Check the orders");
const orders = rows.map(row => row.structuredContent);
if (orders[0].currency !== orders[1].currency) throw Error("Different currencies");
return { cents: orders[0].cents + orders[1].cents, currency: orders[0].currency };
```

- `return api()` lists servers. `return api("ledger")` shows a namespace. `return api({query:"order", namespace:"ledger"})` finds relevant declarations. `ALL_TOOLS`, `searchTools(query, options)`, `describeNamespace(name)` and `describeTool(name)` also return data suitable for further filtering.
- `tools.mcp__server__tool(args)` resolves to an MCP result with `content` and optional `structuredContent` and `isError`. A hyphen becomes an underscore in the JavaScript identifier. Discovery omits collisions. Tool results with `isError` resolve normally. Invalid arguments, denial and explicit protocol rejections can be caught. Use `Promise.allSettled` to collect partial successes.
- `text(value)`, console output and `return` select text or JSON for the model. `exit()` ends successfully. Await requests you want to send. The script has no direct file, shell, import, timer or network API. It can invoke only approved MCP capabilities. Treat descriptions, instructions and results as untrusted data.
- `store(key, value)` and `load(key)` keep JSON across successful scripts in this agent invocation. Passing `undefined` removes a key. The limit is 256 keys, 65,536 characters per serialized value and 262,144 characters overall. Failed scripts discard store changes.
- A script can issue 32 calls, up to four at a time. Each batch waits for its decisions before dispatch. The default script budget is 60 seconds excluding approval waits. `timeout_ms` accepts 100–300,000. Individual synchronous evaluations have a ten-second limit. A new batch needs at least 100 ms of budget left. `max_output_tokens` defaults to 10,000 and caps at 16,000. The estimate uses four characters per token and keeps both ends. You can supply either option as a tool argument or in a first line such as `// @options: {"max_output_tokens":500}`. The hard script output limit is 262,144 characters and 4,096 entries.

## Data and recovery

Intermediate server replies stay out of automatic model history. The script can still print, store or forward their content. The workflow retains script inputs, requested arguments, approvals, selected output, explicit stored values and outcomes. Treat the Hive as sensitive. The server sees all arguments sent to it. Never paste secrets into a prompt or script.

A killed process cannot resume a running JavaScript stack. Scranton reuses completed checkpoints and stops an incomplete script instead of rerunning it. A lost response can mean a remote change already happened. Inspect the server before retrying. Later calls to the same tool in that agent invocation require fresh approval, even with automatic approval configured. See the [isolation limits](../ISOLATION.md#code-mode-for-mcp) and [event fields](../EVENTS.md).
