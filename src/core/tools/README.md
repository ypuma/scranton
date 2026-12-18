# Deterministic agent tools

ESM entry point: `index.js`. The durable agent workflow calls these tools with its
role allowlist and the configured executor's spawn adapter.

```js
import { runTool, toolDefinitions } from './index.js';
const allow = ['read', 'grep', 'find', 'ls', 'write', 'edit'];
const definitions = toolDefinitions(allow);
const result = await runTool('read', { path: 'src/main.js', offset: 1 }, {
  root: absoluteWorkspace,
  allow,
  signal,
  env: process.env,
  binaries: { rg: null, fd: null },
});
// result: { content: string, isError: boolean, details: object }
```

`toolDefinitions(allow)` returns fresh plain JSON Schema definitions with no extra properties allowed. Runtime argument errors and tool failures are returned, not thrown. `edit` additionally accepts the legacy `{ path, oldText, newText }` form; its advertised schema uses `edits` only. Numeric positions and counts must be positive safe integers except that `context` and `byteOffset` may be zero. Shell timeout is a positive number of seconds, at most 1800.

## Context and result metadata

- `root`: absolute working directory; paths are confined to this tree.
- `allow`: explicit array of allowed names; absent means deny all.
- `signal`: optional AbortSignal. File mutations observe cancellation before committing; cancellation after a committed rename does not turn success into an ambiguous failure.
- `limits`: positive integer overrides: `maxLines` (200), `maxBytes` (10240), `readMaxLines` (2000), `readMaxBytes` (51200), `grepMaxLineLength` (500), `grepTimeoutMs` (5000, JS worker for grep and find). Notices are outside the retained-content budget.
- `env`: base child environment; defaults to process.env, then secret/session variable names are removed. A supplied object replaces rather than extends process.env.
- `binaries`: optional absolute rg/fd executable paths. When omitted, `binaries.js` checks bundled `tools/bin/` first, then PATH from `env` (or process.env). In an explicit object, missing/null entries force native fallback. Runtime resolution never installs, downloads or imports Pi; desktop preparation stages hash-pinned binaries from `tools-lock.json`.
- `spawn`: optional Node-compatible `(file, argv, options) => ChildProcess`. Used for shell and search launches. Adapters must preserve the child stream/events contract. A returned child may declare `killOwnsTree: true` only when its `kill()` tears down its process tree (native Job/process group or Docker in-container group). Otherwise timeout/abort uses host process-tree cleanup, including for an injected plain Node spawn. Taskkill is a host cleanup operation, not dispatched as an agent command.
- Shell tools mark injected spawns with `trackCommand: true`. The [Mac adapter](../sandbox-native/README.md#macos-team-commands) uses a private watcher for group cleanup after a shell exits. A timeout or abort can leave partial effects. A `terminationUnknown` result means the tool could not confirm cleanup. Inspect the state before any new action.
- `chat`: optional async `({to, text}) => ack` callback; invoked once, with no retry. Its acknowledgement is JSON encoded. `ack.ok === false` marks an error.

Every result includes `details.idempotency`: `pure` for read/search/list; `guarded` for edit/write; `at-most-once` for shells/chat. Successful guarded results include `files: [{path, before, after}]`, using absolute paths and SHA-256 over exact file bytes (`before: null` for a new file).

## Layout

- `schema.js`: definitions and small recursive validator.
- `path.js`: lexical containment and existing-component reparse checks, macOS OS-alias exception, mutation prohibition for `.git`.
- `truncate.js`: central limits, head/tail truncation, size and list notices.
- `file-observations.js` tracks which line ranges, byte ranges and revisions the Team workflow can use for a whole-file replacement.
- `read.js` checks regular files. `read-range.js` scans for lines and `read-index.js` locates repeated reads on stable files. `file-revision.js` checks an opened revision and computes its digest. `files.js` owns exact edits, guarded replacements and the per-file queue.
- `glob.js`: own glob compiler, including brace alternatives and character classes.
- `search.js` selects the project scope and runs helpers or a worker. `search-external.js` decodes rg and fd. `search-walk.js` traverses and scans in the worker. `search-results.js` provides the shared order, context, clipping and truncation rules.
- `process.js`: environment filtering, shell resolution, injectable launcher, timeout/abort cleanup and bounded shell tail buffering.
- `binaries.js`: bundled/PATH rg/fd resolution without runtime downloads.

## Deliberate parity differences

- Strong workspace containment; no `~`, `@` stripping, Unicode normalization, external links/junctions, screenshot-name guesses or WSL relay. All symlinks/junctions are rejected, including internal aliases, except verified macOS `/var` and `/tmp` OS aliases. This also prevents an alias from bypassing the `.git` write prohibition.
- Exact LF-normalized edit only, with original BOM and untouched line endings preserved. No fuzzy matching or JSON-string/object coercion for edits. All overlapping occurrences are counted, not merely non-overlapping string splits.
- Images and binary reads are errors. The read tool omits a leading UTF-8 byte order mark. The Team dispatcher points it out for writers. Exact edits retain it and full writes use the supplied text.
- Smaller default search/list/shell output caps, shell timeout default 120 seconds, maximum 1800, and no output spill. Atomic writes alone create a short-lived sibling file and remove it on success/failure.
- The reader checks the opened revision against the path before and after each read. Shell output is bounded in memory.

### File reading

`read({ path, offset, limit })` counts lines from one. The default result ends
at a line boundary. For a line larger than the byte cap, follow the notice with
`read({ path, offset, byteOffset: 0 })`. Each part returns at most one line.
Its optional `byteLimit` can lower the cap. The next `byteOffset` counts UTF-8
bytes from zero after any leading BOM. It includes CR and excludes LF. A
mid-character start rounds down. A cap smaller than the next character
produces an error. The last part discloses a final LF. Invalid UTF-8 in the
selected text produces an error with the first affected line.

A full scan keeps only the requested prefix and a fixed-size buffer. On macOS
and Linux, each workflow without write or edit tools can also keep cumulative
newline counts per 16 KiB block for files over 256 KiB. The index covers up
to eight files with a shared 256 KiB count budget. Files over 1 GiB take the
scan path. Each hit repeats access and header checks and reads the requested
data from the current file. No contents or handles survive in the index.
It is local to the workflow and is dropped on restart.

Indexing requires both modification and change time to be at least two
seconds old. Reuse requires matching device, inode, mode, size and timestamps.
Unreliable filesystem change times could give stale line numbers. An agent
with a write tool scans and hashes all bytes on every page, even when the
read output is short. The index never supplies overwrite evidence.

### Search

Results identify the backend in `details.backend`. Ordinary searches use the
bundled rg and fd when present. Both take paths relative to their working
directory, including in the Docker adapter. A helper launch failure is an error.
Missing helpers, multiple ancestor ignore scopes and special ignore files at
the selected scope use the cancellable JavaScript worker. Direct inputs must be
regular files or directories. A parent above the selected root cannot supply
ignore rules. The default tree search excludes Git internals, node_modules and
sandbox markers. An explicit dependency directory can be searched on its own.

- rg sorts by path, one directory at a time. Both readers keep context around
  visible matches and bound the row count. Context may shrink so a large request
  cannot consume the whole row budget before the hit. One long line shows the
  first match and its surroundings. rg sends a NUL-terminated filename, line and
  byte position. The decoder retains a window around that offset. Helper memory
  use outside the Node process remains subject to each executable's behavior.
- fd names are NUL-delimited too. Matches share the same glob filter and sorting
  as the worker. Keep the first displayable names plus one to prove truncation,
  independent of fd worker order. Truncation totals describe the retained sample.
  Check permissions and the actual entry before accepting a candidate. An exact
  native realpath covers all components for existing Unix entries. Aliases, Windows
  reparse points, direct reads and mutations take the full component check.
  Filesystem warnings from fd mark the search incomplete even on exit zero.
- For filename globs with a single star and literal text, one optional directory
  prefix and one segment suffice. General patterns use a finite state machine.
  Each reachable state is visited once per UTF-16 position, including empty
  transitions. Brace alternatives share continuations. The finder sends general
  patterns over 32 code units and all patterns over 4096 to the worker. This
  bounds work on a burst of fd results. Time-limited find samples are provisional
  and can omit paths that sort ahead of the displayed paths.
- The worker handles UTF-8 and BOM-marked UTF-16. It skips likely binary files.
  Literal searches can span chunks without keeping an entire long line. A regex
  line over four million UTF-16 code units returns an incomplete search. Invalid
  rules or unreadable files also produce errors. A later timeout can return an
  earlier sample of matches. Inspect `isError` and `details.incomplete` before
  using partial evidence. An abort stops the operation.
- rg uses Rust regex. The worker uses JavaScript regex. Inline flags, POSIX
  classes, backreferences and lookaround differ. Prefer `literal: true` for text.
  The worker reads project-local .gitignore, .ignore and tool-specific rules.
  It supports glob, directory, anchored and negated patterns. The helper and worker
  need not agree on every dialect, escaped pattern, local Git exclude, linked
  rule file or binary format. Positive grep globs can override ignored entries,
  including matching directories. The worker skips linked ignore files. Native
  tools resolve their own nested rules under the selected execution policy.
  Keep untrusted projects in an OS sandbox.

### File replacement

The Team dispatcher tracks displayed lines per SHA-256 revision. Parts of one
line count only once they cover every byte. Adjacent and overlapping ranges
merge. Each file retains at most 64 disjoint whole-line ranges and 64 byte
ranges or oversized-line notices. Forgetting ranges on overflow can require
another read. The first interval survives so following the suggested cursor
makes progress. An agent can use an exact edit to preserve unrelated text.
Deliberate `replaceUnread: true` permits full regeneration
when the agent cannot or should not read a file. It cannot authorize overwriting
a changed revision. An isolated `runTool` call outside the dispatcher has no
conversation or recorded reads. See the [Team workflow](../agent/README.md).

Planning and execution open the target with nonblocking, no-follow flags where
available and check its identity. An overwrite streams the existing file into
SHA-256. An edit also needs its contents. A prepared overwrite can reuse its
expected digest while staging if the revision metadata still matches. Every
rename attempt compares the actual destination bytes to that digest and checks
the mode, file identity, revision and parent. There is no async yield between
the final identity checks and rename. A busy rename yields to cancellation and
holds the per-file queue.

A short sibling name fits beside long filenames. The writer flushes the
staged file before rename and attempts a POSIX directory flush afterward.
Existing permissions are preserved. New files use 0o666 minus the umask.
An unconfirmed directory flush or a failed notification adds a warning to
the committed result. Replaying a committed intent compares its after-hash.
On recovery Scranton only removes a leftover staging file with the exact
expected digest. Partial and substituted files need inspection. An atomic
rename and a database checkpoint are separate operations.

These path checks are not an OS sandbox. A hostile concurrent host process can still swap a directory between the final validation and a filesystem operation (including temp creation or rename): Node's portable path-based API does not provide directory-handle-relative rename. Shell command contents and protection against that remaining race require the configured executor's OS isolation; explicit trusted-host mode provides none.

### Shell output

`bash` and `powershell` each use independent UTF-8 decoders for stdout and stderr. Output follows arrival order. The collector periodically keeps only a suffix large enough to hold the configured byte limit, a final newline and any split characters. The shared formatter applies the exact byte and line limits after both pipes close. No extra output file is created. `node evidence/bench-shell-output.mjs` compares the result with a full in-memory decode for 5,000 deterministic cases and measures the handler with injected pipe fragments. That benchmark excludes command startup and sandbox cost.

## Verification

Run `node --test "test/core/tools/*.test.js"` from the repository root. Fixtures stay in `.scratch/tools-tests/`. Real rg/fd tests resolve bundled or PATH binaries and otherwise state a skip reason. Shell tests skip only when the respective shell is unavailable.

Use `node evidence/verify-agent-search.mjs` to compare helpers and worker text, truncation and success for a generated corpus. Use `node evidence/bench-agent-search.mjs 5000 5` for fresh-process and warm timings. The optional third and fourth benchmark arguments point to the source and helper distribution. The verifier takes those paths as its first two arguments. Peak RSS covers Node and its worker threads. It excludes child processes.

Use `node evidence/verify-agent-globs.mjs /path/to/old/checkout` to check a finite
corpus against an earlier implementation. The repeated-wildcard regression runs
under a subprocess deadline, separately from that small-input comparison.
Use `node evidence/verify-read-coverage.mjs` to enumerate page decisions against a
four-line bitset and `node evidence/verify-agent-checkpoints.mjs --compact`
to interrupt a real workflow after each SQLite commit around summarization.
The read verifier also compares live and restored coverage when a retained
exchange leaves the prompt. Run the corresponding restart case with
`node evidence/verify-agent-checkpoints.mjs --retire`.
Use `node evidence/bench-agent-mutations.mjs` to measure the file transaction,
or set `BENCH_REVIEW=1` to include readable-file approval preflight.

Removing the positive glob override from the walker breaks the rg comparison with `glob: '*.txt'`. Replacing the raw bounded shell accumulator with per-chunk `truncate` calls makes the chunk-boundary newline test fail (`thirdfourth` instead of separate lines).

The implementation was written independently after studying Pi's MIT tool sources. No substantial implementation block was copied verbatim; requested interface descriptions, notices and edit error strings are retained for compatibility.
