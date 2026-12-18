# Dreaming project memory

Consolidate prior outcomes locally or review an optional model-generated memory proposal.

[Back to the README](../../README.md)

## Structural consolidation

Dreaming applies to registered projects with Team and Pipeline chats. Background scheduling is off by default. Structural consolidation needs no model calls or extra services; reflection is separate. [OpenClaw dreaming](https://docs.openclaw.ai/concepts/dreaming) inspires Light/REM/Deep consolidation of sourced observations. [Dream-RSI](https://arxiv.org/html/2609.14858v1) inspires comparisons of exploration strategies against frozen results. Scranton uses actually recorded autonomous retry chains, not invented independent worlds. This deterministic process is not a generative dream model or scientific evidence of better quality or speed.

```powershell
node bin/scranton.js dreaming status --data .scranton-data --project PROJECT-ID --json
node bin/scranton.js dreaming preview --data .scranton-data --project PROJECT-ID --json
node bin/scranton.js dreaming run --data .scranton-data --project PROJECT-ID
node bin/scranton.js dreaming on --data .scranton-data --project PROJECT-ID
node bin/scranton.js dreaming off --data .scranton-data --project PROJECT-ID
node bin/scranton.js dreaming rollback --data .scranton-data --project PROJECT-ID
```

`on` enables automatic sweeps only while the Registry server is running, the project is idle, and recovery is not blocking it (default interval: 360 minutes). Disabling keeps existing memory. Preview writes nothing. Rollback restores the latest preimage.

Policy application is independently off. Only `applyPolicy:true` in Settings lets the next real Pipeline run reduce a retry ceiling to `min(operator ceiling, learned ceiling)`, for the exact retry ceiling and check-recipe cohort. Dreaming no longer lowers Team cycle caps. Team uses progress and token budgets to decide when to ask for help, with a separate configured safety cap. Dreaming skips no steps, checks, rights, or approvals and never changes an active run.

Team uses structured cycle and gate outcomes. New Pipeline runs record explicit `dream_attempt` events. Older `check_finished` histories cannot reliably identify attempts and contribute only final structural observations, never invented replays. Pipeline abstains from replay and policy application when there are required final checks or no required step checks. The next planning prompt receives only bounded, revalidated, advisory memory. Failed changes do not count as delivered. Python Guidance and Procedural Graphs remain separate.

The structural store at `<data>/projects/<id>/dreaming` keeps fixed outcome descriptions, task hashes, and source digests, not raw tasks, prompts, logs, or agent prose. It writes no workspace `MEMORY.md`. Linked, external, or unsafe histories are rejected; human-influenced or truncated chains are excluded. Original histories can still contain sensitive data and are not sanitized. See [Dreaming internals](../DREAMING.md) for API, privacy, replay, and limits.

## Optional model reflection

Open **Dreams** in the project menu. Under **Settings**, choose a signed-in model and save its budget. **Generate proposal** sends redacted excerpts from up to four recent completed Team or Pipeline runs and bounded accepted notes. Each run contributes at most 2500 text characters, with at most 1500 per excerpt. The request includes up to 16000 characters in total. Output is limited to 8192 characters and 256–4096 tokens within at most 60 seconds. Review the disclosure before sending sensitive content. Masking is best effort. Even a failed or cancelled request can cost money or subscription quota.

**Review** shows the actual changes, reasons and quotes. Expand a source to inspect its path and digest. An assistant claim is separate from a recorded check or process result. Some suggestions may be omitted if evidence, targets or space are insufficient. Check every remaining change, especially removals. A model summary can mention suggestions that were dropped. **Apply proposal** adopts only the displayed changes. **Reject** discards the proposal. **Cancel generation** requests cancellation. **Roll back** shows which notes, settings and history would change before you confirm. It cannot refund usage.

A stale review must be refreshed. If settings changed elsewhere, your unsaved edits stay in the drawer until you resolve the conflict or discard them. Accepted notes are rechecked against their files before use. The combined advisory budget is 6000 characters, with up to 2000 available to Team by default. Current instructions and same-chat history take priority. No approvals or passing checks carry over.

Automatic generation requires both automatic sweeps and automatic proposals, a configured model, an idle project, new input and no pending proposal. It never approves its own changes. Manual sweeps and previews run locally. A new run signals cancellation of any active reflection. If generation fails, times out or is interrupted or cancelled, you may retry the same input once within the 64-attempt limit. The scheduler cannot retry it for you. Rejection or a no-change result requires new history before another request.

```sh
node bin/scranton.js dreaming propose --data .scranton-data --project PROJECT-ID --model openai/gpt-6-luna
node bin/scranton.js dreaming apply --data .scranton-data --project PROJECT-ID --proposal PROPOSAL-ID --json
node bin/scranton.js dreaming reject --data .scranton-data --project PROJECT-ID --proposal PROPOSAL-ID --json
node bin/scranton.js dreaming cancel --data .scranton-data --project PROJECT-ID --json
```

The bounded reflection transport uses `tools/dreaming-complete.js` and Scranton's own LLM clients without tools or sessions. It validates supported API output-token limits before inference and fails closed for unsupported payload paths. Catalogue presence does not prove endpoint compatibility; tests use offline/scripted providers.

The official Claude Code material reviewed for this feature describes Auto Memory and `/memory`, not a documented public `/dream` command. A third-party extracted consolidation prompt proves neither public availability nor triggers. **Managed Agents Dreams is a different product.** See the [research notes](../CLAUDE_CODE_DREAMING_RESEARCH.md) and [reflection protocol](../DREAMING.md#claude-inspired-optional-reflection).
