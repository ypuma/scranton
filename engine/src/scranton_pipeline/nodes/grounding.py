"""Grounding validators run inside the role's existing bounded repair path."""
import json
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

from scranton_pipeline.agents.prompts import Prompt
from scranton_pipeline.errors import EngineError, FailureClass, SuspendRequested
from scranton_pipeline.grounding import (
    cited_ids,
    digest,
    recompute_summary,
    registry_row,
)
from scranton_pipeline.models import ContextRequest
from scranton_pipeline.nodes.common import Dependencies, scope_id
from scranton_pipeline.nodes.probe import probe
from scranton_pipeline.observability import _rows, iter_rows
from scranton_pipeline.state import PipelineState, edit_scope, get_plan
from scranton_pipeline.tools.context import fulfil, normalize_request, request_error
from scranton_pipeline.tools.fs import read_text, write_bytes_atomic
from scranton_pipeline.tools.workspace import matches


def absence(claim: dict[str, Any], deps: Dependencies) -> dict[str, Any]:
    hits, searched, complete = [], 0, True
    subject = claim["subject"]
    policy = deps.policy()
    def normalized(value: str, *, glob: bool = False) -> str:
        value = value.replace("\\", "/")
        while value.startswith("./"):
            value = value[2:]
        try:
            policy.normalize(re.sub(r"\[[^\]]*\]|[?*]", "glob", value) if glob else value)
        except EngineError as exc:
            raise ValueError("Invalid absence path: " + deps.redactor.redact(value)) from exc
        return value
    patterns = [normalized(p, glob=True).casefold() for p in claim.get("paths", [])]
    if claim["kind"] == "missing_file":
        subject = normalized(subject)
    paths = sorted(p.relative_to(deps.workspace).as_posix() for p in deps.workspace.rglob("*") if p.is_file() or claim["kind"] == "missing_file" and p.is_dir())
    if len(paths) > deps.cfg.limits.max_workspace_files:
        return {"status": "unverifiable", "hits": [], "files_searched": 0}
    for rel in paths:
        if patterns and not matches(rel.casefold(), patterns):
            continue
        try:
            local = deps.workspace / rel
            if local.is_symlink() or local.is_junction() or any(p.is_symlink() or p.is_junction() for p in local.parents if p != deps.workspace and p.is_relative_to(deps.workspace)):
                complete = False
                continue
            if policy.is_protected(rel):
                continue
            path = policy.resolve(rel)
            if path.is_symlink() or path.is_junction():
                complete = False
                continue
            if claim["kind"] == "missing_file":
                searched += 1
                if rel.casefold() == subject.casefold() or Path(rel).name.casefold() == subject.casefold():
                    hits.append({"path": rel, "line": 1})
            else:
                text, cut = read_text(path, deps.cfg.limits.max_file_bytes)
                searched += 1
                complete = complete and not cut
                for n, line in enumerate(text.splitlines(), 1):
                    if re.search(r"(?<!\w)" + re.escape(subject) + r"(?!\w)", line):
                        hits.append({"path": rel, "line": n})
                        break
        except EngineError as exc:
            if exc.code != "not_text":
                complete = False
        except OSError:
            complete = False
        if len(hits) >= deps.cfg.limits.max_search_matches:
            break
    status = "refuted" if hits else "verified" if complete and searched else "unverifiable"
    if status == "verified":
        deps.events.emit("absence_verified", kind=claim["kind"], subject=deps.redactor.redact(subject), files_searched=searched, meaning="not found in the files models may read")
    return {"meaning": "not found in the files models may read", "status": status, "kind": claim["kind"], "subject": deps.redactor.redact(subject), "hits": hits, "files_searched": searched}


@dataclass
class Evaluation:
    violations: list[dict[str, str]]
    missing: list[str]
    absences: list[dict[str, Any]]
    retry_block: bool = False
    trace_seq: int = 0

    def reject(self, deps: Dependencies) -> bool:
        return bool(self.violations) and deps.cfg.grounding.mode == "enforce"


def evaluate(state: PipelineState, deps: Dependencies, role: str, prompt: Prompt, raw: dict[str, Any]) -> Evaluation:
    violations: list[dict[str, str]] = []
    missing: list[str] = []
    absences: list[dict[str, Any]] = []
    def violation(kind: str, detail: str) -> None:
        violations.append({"kind": kind, "detail": deps.redactor.redact(detail)})
    shown = prompt.shown
    cited = cited_ids(raw)
    for ident in cited:
        if ident not in shown:
            violation("unknown_citation", ident)
    reads = [i for i in prompt.items if i.get("ok") and i.get("request", {}).get("kind") == "read"]
    total, seen = 0, 0
    plan = get_plan(state)
    if role == "planner" and raw.get("plan"):
        targets = [f for s in raw["plan"]["steps"] for f in s["files"] if f["action"] != "create"]
        for target in targets:
            total += 1
            if any(i["request"]["path"] == target["path"] for i in reads):
                seen += 1
            else:
                missing.append(target["path"])
                if target["path"] not in prompt.unverifiable:
                    violation("unseen_target", target["path"])
        claims = raw["plan"].get("absent", [])
    else:
        claims = [raw["blocked_claim"]] if raw.get("blocked_claim") else []
    if role == "implementer":
        declared = {f.path for s in edit_scope(state) for f in s.files}
        for edit in raw.get("edits", []):
            path = edit["path"]
            if path not in declared and (deps.cfg.policy.scope == "strict" or state.get("mode") == "integration"):
                violation("out_of_scope_edit", path)
            if edit["action"] == "create":
                continue
            total += 1
            full = edit.get("content") is not None
            if any(i["request"]["path"] == path and (not full or not i["truncated"] and not i["request"].get("start_line") and not i["request"].get("end_line")) for i in reads):
                seen += 1
            else:
                missing.append(path)
                violation("unseen_edit", path + (": full overwrite requires a complete read; use replacements" if full else ""))
    for request in raw.get("context_requests", []):
        try:
            normalize_request(ContextRequest.model_validate(request), deps.policy())
        except EngineError:
            violation("protected_request", request_error(ContextRequest.model_validate(request), deps.redactor))
    for claim in claims:
        result = absence(claim, deps)
        absences.append(result)
        if result["status"] == "refuted":
            violation("false_absence", json.dumps(result["hits"]))
            deps.events.emit("absence_refuted", kind=claim["kind"], subject=deps.redactor.redact(claim["subject"]), hits=result["hits"])
    if role == "implementer" and raw.get("kind") == "blocked" and not claims:
        absences.append({"status": "unverifiable"})
    if role == "reviewer":
        changed = {f["path"] for f in (state.get("delivery") or {}).get("files", [])}
        required = {c.id for c in plan.acceptance_criteria if c.verified_by == "review"} if plan else set()
        for assessment in raw.get("criteria", []):
            if assessment["id"] in required and assessment["status"] == "met" and not any(c in shown and c.startswith(("H-", "K-")) for c in assessment.get("citations", [])):
                violation("unsupported_assessment", assessment["id"])
        for finding in raw.get("findings", []):
            if finding.get("path") not in changed or finding["severity"] in {"major", "blocking"} and not any(c in shown and c.startswith(("H-", "K-")) for c in finding.get("citations", [])):
                violation("unsupported_finding", finding.get("path", ""))
    lane = state.get("lane", {}).get("step_id")
    scope = f"plan:r{state.get('plan_revision', 0)}" if role == "planner" else f"review:{state.get('review_round', 0)}" if role == "reviewer" else scope_id(state)
    retry_block = False
    if raw.get("kind") == "blocked" and any(a["status"] == "refuted" for a in absences):
        retry_block = not any(r.get("absence", {}).get("refuted") for r in _rows(deps.run_dir / "grounding.jsonl")
                              if r.get("scope") == scope and r.get("lane") == lane)
    rejected = bool(violations) and deps.cfg.grounding.mode == "enforce"
    deps.grounding_log.register([registry_row(i, kind="context" if i["evidence_id"].startswith("E-") else "check" if i["evidence_id"].startswith("K-") else "hunk", commit=state.get("workspace", {}).get("head_commit", "")) for i in prompt.items])
    trace_seq = deps.grounding_log.append_trace({"ts": datetime.now(UTC).isoformat(), "type": "output", "role": role, "scope": scope,
        "node": {"planner": "plan", "implementer": "implement", "reviewer": "review"}[role], "lane": lane,
        "mode": deps.cfg.grounding.mode, "weights": deps.cfg.grounding.weights.model_dump(),
        "shown": shown, "cited": cited, "violations": violations,
        "absence": {k: sum(a["status"] == k for a in absences) for k in ("verified", "refuted", "unverifiable")},
        "targets": {"total": total, "seen": seen}, "unverifiable_target": prompt.unverifiable, "accepted": not rejected})
    deps.events.emit("grounding", role=role, scope=scope, accepted=not rejected, violations=[v["kind"] for v in violations], cited=len(cited), shown=len(shown), **({"lane": lane} if lane else {}))
    return Evaluation(violations, missing, absences, retry_block, trace_seq)


def repair_evidence(state: PipelineState, deps: Dependencies, evaluation: Evaluation, key: str) -> list[dict[str, Any]]:
    requests = [ContextRequest(kind="read", path=p) for p in dict.fromkeys([*evaluation.missing, *[h["path"] for a in evaluation.absences for h in a.get("hits", [])]])]
    items = [i for request in requests for i in fulfil([request], workspace=deps.workspace, policy=deps.policy(), files=state["workspace"]["files"], limits=deps.cfg.limits, redactor=deps.redactor)]
    return [*cast(list[dict[str, Any]], state.get(key, [])), *[{**i.model_dump(mode="json"), "python_read": True} for i in items]]


def decide_criteria(state: PipelineState, deps: Dependencies) -> list[dict[str, Any]]:
    plan = get_plan(state)
    if not plan:
        return []
    current = {r["id"]: r for r in state.get("checks", []) if r.get("commit") == state["workspace"]["head_commit"]}
    baseline = {r["id"]: r for r in state.get("baseline", [])}
    assessments = {c["id"]: c for c in (state.get("review") or {}).get("criteria", [])}
    review_rows = [r for r in _rows(deps.run_dir / "grounding.jsonl") if r.get("role") == "reviewer" and r.get("accepted")]
    coverage = (state.get("review") or {}).get("coverage")
    sources = {r["seq"]: r["shown"] for r in review_rows if "seq" in r}
    result = []
    for c in plan.acceptance_criteria:
        ids = c.checks or [r.id for r in deps.cfg.checks if r.required] if c.verified_by == "checks" else []
        by = "none"
        changed_inputs = any(rows.get(i, {}).get("batch_modified_tracked")
                             for rows in (current, baseline) for i in ids)
        if c.verified_by == "checks":
            if not ids:
                status = "undecided"
            elif not all(current.get(i, {}).get("status") == "passed" for i in ids):
                status = "not_met"
            elif changed_inputs:
                status = "unclear"
            elif any(baseline.get(i, {}).get("status") in {"failed", "timed_out", "error"} for i in ids):
                status, by = "demonstrated", "baseline"
            else:
                status = "met_not_demonstrated"
        else:
            a = assessments.get(c.id, {})
            # A citation must have been shown on the very page that supplied this assessment.
            if coverage:
                shown = sources.get(coverage["assessments"].get(c.id), [])
            else:
                shown = review_rows[-1]["shown"] if review_rows else []
            valid = any(i in shown and i.startswith(("H-", "K-")) for i in a.get("citations", []))
            status = "attested" if a.get("status") == "met" and valid else "unclear" if a.get("status") in {"met", "unclear"} else "not_met" if a else "undecided"
            by = "review" if a else "none"
        decision: dict[str, Any] = {"id": c.id, "verified_by": c.verified_by, "state": status, "by": by, "checks": ids}
        if changed_inputs:
            decision["batch_modified_tracked"] = True
        if by == "baseline" and (len(ids) > 1 or baseline[ids[0]]["status"] != "failed"):
            decision["previous"] = [{"id": i, "status": baseline[i]["status"]} for i in ids
                                    if baseline.get(i, {}).get("status") in {"failed", "error", "timed_out"}]
        result.append(decision)
    return result


def ground(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    started = time.monotonic()
    legacy = digest({"head": state["workspace"]["head_commit"], "plan": state.get("plan_digest"), "review": state.get("review")})
    identity = digest({"version": 2, "decision": legacy, "plan": state.get("plan"),
                       "base": state["workspace"]["base_commit"],
                       "checks": [c.model_dump(mode="json") for c in deps.cfg.checks],
                       "policy": deps.cfg.grounding.model_dump(mode="json"),
                       "observed": [[{k: row.get(k) for k in ("id", "status", "commit", "evidence_id", "batch_modified_tracked")}
                                     for row in rows] for rows in (state.get("baseline", []), state.get("checks", []))]})
    path = deps.run_dir / "artifacts" / "grounding.json"
    if path.exists():
        receipt = json.loads(path.read_text())
        if receipt.get("identity") in {identity, legacy}:
            return {}
    previous = next((r for r in reversed(_rows(deps.run_dir / "grounding.jsonl")) if r.get("type") == "criteria"), None)
    if previous is None or previous.get("identity") not in {identity, legacy}:
        previous = None
        criteria = decide_criteria(state, deps)
        result = probe(state, deps, criteria)
        if deps.stop.cancel_requested():
            return {"outcome": "cancelled"}
        if deps.stop.suspend_requested():
            raise SuspendRequested()
        deps.grounding_log.append_trace({"type": "criteria", "identity": identity, "criteria": criteria, "probe": result,
            "mode": deps.cfg.grounding.mode, "weights": deps.cfg.grounding.weights.model_dump()})
    else:
        identity = previous["identity"]
        criteria, result = previous["criteria"], previous["probe"]
    # The run owns this node exclusively. The trace is the durable decision,
    # and the receipt certifies that both events have reached the journal.
    reported = {r.get("type") for r in iter_rows(deps.events.path)
                if isinstance(r.get("data"), dict) and r["data"].get("identity") == identity} if previous is not None else set()
    if "criteria_decided" not in reported:
        states = {s: sum(c["state"] == s for c in criteria) for s in sorted({c["state"] for c in criteria})}
        deps.events.emit("criteria_decided", identity=identity, states=states)
    if "probe_finished" not in reported:
        deps.events.emit("probe_finished", identity=identity, status=result["status"], checks=result.get("checks", []))
    summary = recompute_summary(deps.run_dir)
    write_bytes_atomic(path, json.dumps({"identity": identity, **summary}).encode())
    if deps.stop.cancel_requested():
        return {"outcome": "cancelled"}
    if state.get("active_seconds", 0) + time.monotonic() - started >= deps.cfg.limits.max_active_seconds:
        raise EngineError(FailureClass.LIMIT, "run_time_exhausted", "Active run time exhausted")
    return {}
