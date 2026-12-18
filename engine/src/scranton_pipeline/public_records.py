"""Mask decoded data while retaining the engine's declared protocol controls."""
import re
from typing import Any, Literal, get_args, get_origin

from pydantic import BaseModel

from .models import (
    CheckResult,
    Criterion,
    CriterionAssessment,
    FileIntent,
    Finding,
    Plan,
    PlanStep,
    Review,
    Risk,
    RunStatus,
    StepRecord,
)
from .tools.secrets import Redactor


def _fields(names: str | type[BaseModel], **children: Any) -> dict[str, Any]:
    # Keys are public only at the declared position. A literal enum is
    # already a closed vocabulary. All other strings need filtering.
    if isinstance(names, str):
        return {**dict.fromkeys(names.split()), **children}
    fields: dict[str, Any] = {}
    for key, field in names.model_fields.items():
        choices = get_args(field.annotation) if get_origin(field.annotation) is Literal else ()
        fields[field.serialization_alias or key] = frozenset(choices) if choices else None
    return {**fields, **children}


_DIGEST = re.compile(r"[0-9a-f]{64}")
_RUN_ID = re.compile(r"[a-z0-9]{8,32}")
_TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)")
_GATE = frozenset({"plan", "delivery"})
_ROLE = frozenset({"planner", "implementer", "reviewer", "refiner"})
_NODE = frozenset({
    "prepare_workspace", "index_repo", "baseline_checks", "plan", "plan_context", "approve_plan", "select_step",
    "implement", "implement_context", "apply_edits", "verify", "review", "ground", "package", "approve_delivery",
    "apply_to_source", "finalize", "replan", "merge_wave", "run_lane", "lane_prepare", "lane_finish",
})
_RISKS = frozenset({
    "dependency_manifest_change", "deletes_files", "many_files", "ci_or_build_config", "baseline_red", "replan",
    "criteria_not_demonstrated", "criteria_without_checks", "checks_modified_tracked", "grounding_violations",
})
_FILES = _fields("path added removed deviation", action=frozenset({"create", "modify", "delete"}))
_LANES = _fields("step_id title attempt", state=frozenset({"running", "passed", "failed", "cancelled", "merged"}))
_CHECK = _fields(CheckResult, kind=frozenset({"syntax", "lint", "typecheck", "test", "security", "other"}),
                 baseline_unchanged=None, new_failures=None, batch_modified_tracked=None)
_ARM = _CHECK["status"] | {"not_run"}
_REASON = frozenset({
    "control_failed", "incomplete", "inconsistent", "budget", "stopped", "workspace_changed",
    "workspace_too_large", "restore_failed", "copy_failed", "git_failed",
})
_PAIR = _fields("id", status=frozenset({"demonstrated", "not_demonstrated", "inconclusive"}), reason=_REASON,
                control=_ARM, restored=_ARM, repeat_control=_ARM, repeat_restored=_ARM)
_GROUNDING = _fields(
    "answer trajectory unadjusted violation_rate adjusted outputs",
    mode=frozenset({"observe", "enforce"}), tier=frozenset({"clean", "minor", "major", "failing"}),
    violations=_fields("unknown_citation unsupported_assessment unsupported_finding unseen_target "
                       "unseen_edit false_absence protected_request out_of_scope_edit"),
    criteria=_fields("id checks batch_modified_tracked", by=frozenset({"baseline", "probe", "review", "none"}),
                     state=frozenset(["demonstrated", "met_not_demonstrated", "attested", "not_met", "unclear", "undecided"]),
                     verified_by=_fields(Criterion)["verified_by"], previous=_fields("id", status=_CHECK["status"])),
    probe=_fields("checks", reason=_REASON, pairs=_PAIR,
                  status=frozenset({"not_needed", "demonstrated", "not_demonstrated", "inconclusive", "off"})),
)
_FAILURE = _fields("failure_class code message", node=_NODE)
_USAGE = _fields("calls input_tokens output_tokens cached_input_tokens estimated_calls estimated_cost "
                 "max_total_tokens max_llm_calls reserved_calls reserved_input_tokens reserved_tokens")
_DELIVERY = _fields("applied diff_path", files=_FILES, risk_flags=_RISKS, diff_sha256=_DIGEST, gate_digest=_DIGEST,
                    conflicts=_fields("path reason"), grounding=_GROUNDING, mode=frozenset({"apply", "patch"}))
_STATUS = _fields(
    RunStatus, node=_NODE, run_id=_RUN_ID, created_at=_TIME, updated_at=_TIME, failure=_FAILURE, usage=_USAGE, checks=_CHECK,
    delivery=_DELIVERY, grounding=_GROUNDING, artifacts=_fields("plan diff report_md report_json"),
    pending=_fields("path plan_path diff_path revision replan_reason", risk_flags=_RISKS, files=_FILES,
                    gate=_GATE, digest=_DIGEST, grounding=_GROUNDING),
    reply=_fields("from kind text citations truncated"), skills=_fields("enabled revision mode shown trial"),
    progress=_fields("step_count step_index step_title attempt review_round plan_revision replans_left steps_done",
                     lanes=_LANES, review_pages=_fields("done total")),
)
_EVENT_TYPES = frozenset({
    "absence_refuted", "absence_verified", "agent_message", "check_finished", "context", "criteria_decided",
    "dream_attempt", "edits_applied", "edits_rejected", "failure", "feedback", "gate_decided", "gate_waiting",
    "grounding", "instructions", "lane_finished", "lane_started", "llm_call", "log", "node_finished",
    "node_started", "probe_finished", "procedure", "replan_requested", "replanned", "review_page", "route",
    "run_finished", "run_reply", "run_resumed", "run_started", "sandbox_failed", "sandbox_ready", "skills",
    "skills_updated", "warning", "wave_merged", "wave_started",
})
EVENT = _fields("seq", node=_NODE, run_id=_RUN_ID, ts=_TIME, type=_EVENT_TYPES,
                data=_fields("duration_s level code message text kind citations truncated by model usage revision",
                             gate=_GATE, digest=_DIGEST, decision=frozenset({"approve", "reject"}),
                             status=_STATUS["status"], role=_ROLE))
USAGE_ROW = _fields("model input_tokens output_tokens ok duration_s", role=_ROLE)
_PLAN = _fields(Plan, risks=_fields(Risk), acceptance_criteria=_fields(Criterion), steps=_fields(PlanStep, files=_fields(FileIntent)))
_REPORT = _fields(
    "schema task plan_summary limitations", status=_STATUS["status"], failure=_FAILURE,
    delivery=_DELIVERY, usage=_USAGE, timeline=EVENT, grounding=_GROUNDING,
    plan_revisions=_fields("revision replaced_reason", plan=_PLAN), waves=_fields("number merged failed"),
    acceptance_criteria=_fields(Criterion), assessments=_fields(CriterionAssessment), steps=_fields(StepRecord),
    changed_files=_fields("path action added removed deviation"), baseline=_CHECK, checks=_CHECK,
    review=_fields(Review, findings=_fields(Finding), criteria=_fields(CriterionAssessment), coverage=_fields("parts pages")),
)
_LABEL = re.compile(r"(?:api[_-]?key|access[_-]?token|token|password|secret|authorization|cookie)", re.IGNORECASE)


def redact_record(value: Any, redactor: Redactor, shape: Any = None) -> Any:
    if isinstance(value, str):
        if isinstance(shape, frozenset) and value in shape:
            return value
        if isinstance(shape, re.Pattern) and shape.fullmatch(value) and not redactor.registered(value):
            return value
        return redactor.redact(value)
    if isinstance(value, list):
        return [redact_record(v, redactor, shape) for v in value]
    if isinstance(value, dict):
        fields = shape if isinstance(shape, dict) else {}
        result = {}
        for raw, item in value.items():
            name = str(raw)
            key = name if name in fields else redactor.redact(name)
            if _LABEL.fullmatch(name) and item is not None:
                result[key] = "[REDACTED]"
            else:
                result[key] = redact_record(item, redactor, fields.get(name))
        return result
    return value


def public_status(status: RunStatus) -> dict[str, Any]:
    value: dict[str, Any] = redact_record(status.model_dump(mode="json", by_alias=True), Redactor(), _STATUS)
    value["task"] = value["task"][:500]
    return value


def public_report(record: dict[str, Any], redactor: Redactor) -> dict[str, Any]:
    result: dict[str, Any] = redact_record(record, redactor, _REPORT)
    return result
