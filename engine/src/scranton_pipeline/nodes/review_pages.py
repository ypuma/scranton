"""A page is one review node and one normal metered call. Only accepted pages advance."""
import io
import json
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

from scranton_pipeline.agents.prompts import Prompt, build_reviewer_prompt
from scranton_pipeline.errors import EngineError, FailureClass
from scranton_pipeline.grounding import diff_hunks, digest, evidence_id
from scranton_pipeline.nodes.common import Dependencies
from scranton_pipeline.state import PipelineState

Row = dict[str, Any]


def _limit(message: str) -> EngineError:
    return EngineError(FailureClass.LIMIT, "review_coverage_exceeded",
                       f"{message} Review cannot approve unseen changes. Split the work or raise the review budget.")


def _parts(item: Row, room: int) -> Iterator[Row]:
    """Break large hunks only between complete lines. Concatenation restores the original hunk."""
    if len(json.dumps(item)) <= room:
        yield item
        return
    path = item["path"]
    offset = 0
    lines: list[str] = []
    used = 0

    def fragment() -> Row:
        payload = {"path": path, "content": "".join(lines)}
        return {**payload, "evidence_id": evidence_id("H", payload), "line_in_hunk": offset + 1}

    available = room - len(json.dumps(fragment())) - 10
    for line in io.StringIO(item["content"]):
        size = len(json.dumps(line)) - 2
        if size > available:
            raise _limit("One changed line exceeds the available prompt space.")
        if used + size > available:
            yield fragment()
            offset += len(lines)
            lines = []
            used = 0
        lines.append(line)
        used += size
    if lines:
        yield fragment()


def _pages(hunks: list[Row], room: int, maximum: int) -> list[list[Row]]:
    pages: list[list[Row]] = [[]]
    used = 0
    for item in hunks:
        for part in _parts(item, room):
            size = len(json.dumps(part))
            if used and used + 2 + size > room:
                if len(pages) >= maximum:
                    raise _limit(f"The diff needs more than {maximum} review calls.")
                pages.append([])
                used = 0
            used += size + (2 if used else 0)
            pages[-1].append(part)
    return pages


def _fully_shown(prompt: Prompt, hunks: list[Row]) -> bool:
    return not prompt.incomplete and [item for item in prompt.items if item["evidence_id"].startswith("H-")] == hunks


@dataclass(frozen=True)
class ReviewPage:
    prompt: Prompt
    binding: str
    total: int
    prior: list[Row]
    parts: int

    @property
    def number(self) -> int:
        return len(self.prior) + 1

    def accepted(self, raw: Row, seq: int) -> tuple[Row, Row | None]:
        if self.total == 1:
            return {}, raw
        records = [*self.prior, {"result": raw, "trace": seq}]
        if self.number < self.total:
            return {"binding": self.binding, "total": self.total, "records": records}, None
        return {}, _merge(records, self.parts)


def _merge(records: list[Row], parts: int) -> Row:
    # Preserve the exact supporting trace for each assessment, including across repairs.
    priority = {"not_met": 3, "met": 2, "unclear": 1}
    criteria: dict[str, Row] = {}
    sources = {}
    findings = []
    summaries: list[Row] = []
    verdict = "approve"
    for record in records:
        raw = record["result"]
        if raw["verdict"] == "request_changes":
            verdict = "request_changes"
        summaries.append({"verdict": raw["verdict"], "summary": raw["summary"]})
        findings.extend(raw["findings"])
        for assessment in raw["criteria"]:
            key = assessment["id"]
            if key not in criteria or priority[assessment["status"]] > priority[criteria[key]["status"]]:
                criteria[key] = assessment
                sources[key] = record["trace"]
    # Each call is bounded by the schema. The artifact records *all* findings,
    # including minor observations beyond the per-call limit. A revision only
    # needs summaries from pages requesting changes, with space for every page.
    selected = [s["summary"] for s in summaries if s["verdict"] == verdict]
    share = 32768 // len(selected) - 1
    summary = "\n".join(s if len(s) <= share else s[:share - 1] + "…" for s in selected)
    return {"verdict": verdict, "summary": summary, "criteria": list(criteria.values()),
            "findings": findings, "coverage": {"pages": len(records), "parts": parts,
                                               "assessments": sources, "summaries": summaries}}


def _repair(row: Row, room: int) -> Row | None:
    """Reserve space for this page's content before adding optional repair advice."""
    message = str(row.get("message", "")).split(" Valid IDs: ")[0]
    result = {"kind": "output_invalid", "message": message}
    if len(json.dumps(result)) <= room:
        return result
    suffix = " [TRUNCATED]"
    low, high = 0, len(message)
    while low < high:
        n = (low + high + 1) // 2
        if len(json.dumps({**result, "message": message[:n] + suffix})) <= room:
            low = n
        else:
            high = n - 1
    return {**result, "message": message[:low] + suffix} if low else None


def prepare(state: PipelineState, deps: Dependencies) -> ReviewPage:
    delivery = state.get("delivery") or {}
    diff = delivery["review_diff"]
    paths = [row["path"] for row in delivery["files"]]
    if diff.count("\ndiff --git ") + int(diff.startswith("diff --git ")) != len(paths):
        raise _limit("The diff and file list disagree.")
    if diff.startswith("Binary files ") or "\nBinary files " in diff:
        raise EngineError(FailureClass.LIMIT, "review_binary_diff",
                          "Git did not provide a textual diff. Check file types and .gitattributes before retrying.")
    hunks = diff_hunks(diff, paths=paths)
    previous = state.get("review_progress") or {}

    def render(current: PipelineState, items: list[Row], page: tuple[int, int] | None = None) -> Prompt:
        def build(view: PipelineState) -> Prompt:
            return build_reviewer_prompt(view, deps.cfg, graph=deps.procedure, skills=deps.skills, hunks=items, page=page)

        feedback = current.get("feedback") or {}
        if feedback.get("kind") != "output_invalid":
            return build(current)
        clean = build({**current, "feedback": None})
        if not _fully_shown(clean, items):
            return clean
        slack = (deps.cfg.limits.max_prompt_bytes + clean.instructions_bytes + clean.guidance_bytes
                 + clean.skills_bytes - len((clean.system + clean.user).encode()))
        if len(json.dumps(feedback)) > slack:
            trimmed = _repair(feedback, slack)
            # When a single call is full, fall back to the paged layout with its repair reserve.
            if trimmed is not None:
                return build({**current, "feedback": trimmed})
        return build(current)

    if not previous:
        full = render(state, hunks)
        if _fully_shown(full, hunks):
            return ReviewPage(full, "", 1, [], len(hunks))

    # Stable boundaries across retries. A rejected page only consumes its own repair allowance.
    maximum = deps.cfg.limits.max_llm_calls
    compact: PipelineState = {**state, "checks": [
        {**r, "output_tail": str(r.get("output_tail", ""))[-256:]} for r in state.get("checks", [])
    ]}
    shell = render({**compact, "feedback": None}, [], (maximum, maximum))
    room = (deps.cfg.limits.max_prompt_bytes + shell.instructions_bytes + shell.guidance_bytes
            + shell.skills_bytes - len((shell.system + shell.user).encode()))
    if shell.incomplete or room <= 0:
        raise _limit("The review instructions and acceptance criteria exceed the prompt budget.")
    pages = _pages(hunks, room - min(2400, room // 4), maximum)
    binding = digest({"diff": diff, "files": paths, "base": state["workspace"]["base_commit"],
                      "head": state["workspace"]["head_commit"], "round": state.get("review_round", 0),
                      "plan": state.get("plan"), "checks": state.get("checks", []),
                      "pages": [[h["evidence_id"] for h in p] for p in pages]})
    prior = previous.get("records", []) if previous.get("binding") == binding else []
    remaining = maximum - deps.ledger.totals().calls
    if len(pages) - len(prior) > remaining:
        raise _limit(f"Review requires {len(pages) - len(prior)} calls with {remaining} remaining.")
    page_hunks = pages[len(prior)]
    prompt = render(compact, page_hunks, (len(prior) + 1, len(pages)))
    if not _fully_shown(prompt, page_hunks):
        raise _limit("A review page does not fit alongside the validation feedback.")
    return ReviewPage(prompt, binding, len(pages), prior, sum(map(len, pages)))
