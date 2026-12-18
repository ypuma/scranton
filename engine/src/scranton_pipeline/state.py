"""JSON-only graph state and pure reducers."""
import operator
from typing import Annotated, Any, TypedDict

from .models import Plan, PlanStep


def merge_counters(left: dict[str, int], right: dict[str, int]) -> dict[str, int]:
    result = dict(left)
    for key, value in right.items():
        result[key] = result.get(key, 0) + value
    return result


def append_bounded(left: list[dict[str, Any]], right: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return (left + right)[-200:]


def keep_first[T](left: T, right: T) -> T:
    return left if left else right


def merge_lanes(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    return {**left, **right} if right else {}


class PipelineState(TypedDict, total=False):
    wave: dict[str, Any]
    serial_steps: list[str]
    waves: list[dict[str, Any]]
    lanes: Annotated[dict[str, Any], merge_lanes]
    lane: dict[str, Any]
    run_id: str
    task: str
    mask_refs: dict[str, dict[str, Any]]
    cross_run_history: dict[str, Any]
    source_dir: str
    delivery_mode: str
    instructions: dict[str, Any]
    workspace: dict[str, Any]
    repo: dict[str, Any]
    baseline: list[dict[str, Any]]
    plan_revision: int
    plan_revisions: list[dict[str, Any]]
    previous_plan: dict[str, Any] | None
    replan_request: dict[str, Any] | None
    replan_brief: dict[str, Any] | None
    plan_evidence: list[dict[str, Any]]
    plan_requests: list[dict[str, Any]]
    answer: dict[str, Any]
    plan: dict[str, Any] | None
    plan_digest: str
    risk_flags: list[str]
    plan_approval: dict[str, Any] | None
    mode: str
    step_index: int
    step_evidence: list[dict[str, Any]]
    step_requests: list[dict[str, Any]]
    pending_edits: dict[str, Any] | None
    feedback: dict[str, Any] | None
    checks: list[dict[str, Any]]
    steps_done: Annotated[list[dict[str, Any]], operator.add]
    deviations: list[str]
    review: dict[str, Any] | None
    review_round: int
    review_progress: dict[str, Any]
    delivery: dict[str, Any] | None
    delivery_manifest: dict[str, dict[str, Any]]
    delivery_approval: dict[str, Any] | None
    counters: Annotated[dict[str, int], merge_counters]
    active_seconds: Annotated[float, operator.add]
    history: Annotated[list[dict[str, Any]], append_bounded]
    usage: dict[str, int]
    failure: Annotated[dict[str, str] | None, keep_first]
    outcome: Annotated[str, keep_first]


def initial_planning(state: PipelineState) -> bool:
    return (state.get("plan_revision", 0) == 0 and not counter(state, "replans")
            and not state.get("steps_done") and state.get("step_index", -1) == -1
            and not state.get("plan_approval") and not state.get("previous_plan")
            and not state.get("replan_request") and not state.get("replan_brief")
            and not state.get("wave") and not state.get("lanes")
            and not any(v for k, v in state.get("counters", {}).items() if k.startswith(("attempts:", "repairs:", "context:", "waves")))
            and not any(h.get("node") in {"select_step", "implement", "run_lane", "replan"} for h in state.get("history", [])))


def get_plan(state: PipelineState) -> Plan | None:
    raw = state.get("plan")
    return Plan.model_validate(raw) if raw is not None else None


def current_step(state: PipelineState) -> PlanStep | None:
    plan = get_plan(state)
    index = state.get("step_index", -1)
    return plan.steps[index] if plan is not None and 0 <= index < len(plan.steps) else None


def edit_scope(state: PipelineState) -> list[PlanStep]:
    """The same accepted steps supply automatic reads, grounding and write validation."""
    if state.get("mode") not in {"revision", "integration"}:
        step = current_step(state)
        return [step] if step else []
    plan = get_plan(state)
    if not plan:
        return []
    if state.get("mode") == "revision":
        return plan.steps
    return [plan.steps[i] for i in state.get("wave", {}).get("indices", [])
            if state.get("lanes", {}).get(plan.steps[i].id, {}).get("state") == "merged"]


def done_ids(state: PipelineState) -> set[str]:
    return {s["step_id"][5:] for s in state.get("steps_done", []) if s["step_id"].startswith("step:")}


def counter(state: PipelineState, key: str) -> int:
    return state.get("counters", {}).get(key, 0)
