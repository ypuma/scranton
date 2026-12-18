"""Private lane workspaces and the sole, replay-safe main-tree merger."""
import json
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any

from scranton_pipeline.agents.gateway import admission_guard
from scranton_pipeline.errors import EngineError, FailureClass, RunCancelled, SuspendRequested
from scranton_pipeline.nodes import workflow
from scranton_pipeline.nodes.common import Dependencies, at_commit, restore_green, scope_id
from scranton_pipeline.observability import EventLog, iter_rows
from scranton_pipeline.state import PipelineState, counter, get_plan
from scranton_pipeline.tools.allocations import Allocation
from scranton_pipeline.tools.fs import write_bytes_atomic
from scranton_pipeline.tools.git import Change, WorkspaceRepo
from scranton_pipeline.tools.workspace import copy_workspace, remove_lane, workspace_bytes


class LaneEvents(EventLog):
    def __init__(self, parent: EventLog, lane: str) -> None:
        super().__init__(parent.path, parent.run_id, parent.redactor)
        self.parent = parent
        self.lane = lane

    def emit(self, type: str, *, node: str | None = None, **data: Any) -> int:
        return self.parent.emit(type, node=node, **{**data, "lane": self.lane})


def lane_paths(deps: Dependencies, number: int, slot: int) -> tuple[Path, Path]:
    suffix = f"{number}-{slot}"
    return deps.workspace.with_name(deps.workspace.name + "-l" + suffix), deps.run_dir / "lanes" / suffix


def lane_dependencies(state: PipelineState, deps: Dependencies) -> Dependencies:
    lane = state["lane"]
    workspace, directory = lane_paths(deps, lane["wave"], lane["slot"])
    cfg = deps.cfg.model_copy(update={"policy": deps.cfg.policy.model_copy(update={"scope": "strict"})})
    slot = f"l{lane['wave']}-{lane['slot']}"
    return replace(deps, workspace=workspace, git_dir=directory / "git", cfg=cfg,
                   allocation_slot=slot,
                   lane_suffix=slot, events=LaneEvents(deps.events, lane["step_id"]))


def parallel_available(deps: Dependencies, number: int = 1, count: int = 0) -> bool:
    for slot in range(count):
        workspace, _ = lane_paths(deps, number, slot)
        if not Allocation(deps.run_dir, workspace, f"l{number}-{slot}").available():
            deps.events.emit("warning", code="parallel_unavailable", message="Private copy unavailable, using sequential execution")
            return False
    try:
        size = workspace_bytes(deps.workspace)
    except EngineError as exc:
        if exc.code not in {"lane_link", "lane_special"}:
            raise
        if not any(e["type"] == "warning" and e["data"].get("code") == "parallel_unavailable" for e in iter_rows(deps.events.path)):
            reason = "links" if exc.code == "lane_link" else "special files"
            deps.events.emit("warning", code="parallel_unavailable", message=f"Workspace contains {reason}; using sequential execution")
        return False
    if size > deps.cfg.execution.max_lane_workspace_bytes:
        if not any(e["type"] == "warning" and e["data"].get("code") == "lane_workspace_too_large" for e in iter_rows(deps.events.path)):
            deps.events.emit("warning", code="lane_workspace_too_large", message="Workspace exceeds lane copy limit; using sequential execution")
        return False
    return True


def lane_prepare(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    # This node has no committed checkpoint until the complete baseline exists.
    lane = state["lane"]
    source = Path(lane["source_workspace"])
    directory = deps.git_dir.parent if deps.git_dir else deps.run_dir / "lanes"
    assert deps.allocation is not None
    deps.allocation.remove()
    remove_lane(directory)
    guard = admission_guard.get()

    def check() -> None:
        if guard:
            guard()  # Capture the graph deadline before handing work to threads.
        elif deps.stop.cancel_requested():
            raise RunCancelled()
        elif deps.stop.suspend_requested():
            raise SuspendRequested()

    width = max(2, len(state.get("wave", {}).get("indices", [])))
    copy_workspace(source, deps.workspace, workflow.sandbox(deps), allocation=deps.allocation,
                   max_bytes=deps.cfg.execution.max_lane_workspace_bytes, workers=4 // width, check=check)
    deps.allocation.verify()
    repo = WorkspaceRepo.init(deps.workspace, deps.git_dir, timeout_s=deps.cfg.limits.git_timeout_s)
    source_repo = WorkspaceRepo(source, Path(lane["source_git_dir"]), timeout_s=deps.cfg.limits.git_timeout_s)
    tracked = [p for p in source_repo._run(["ls-tree", "-rz", "--name-only", state["workspace"]["head_commit"]]).split("\0") if p]
    if tracked:
        repo.add_paths(tracked, force=True)
    base = repo.commit_paths([], "Pipeline lane baseline")
    deps.events.emit("lane_started")
    return {"workspace": {**state["workspace"], "path": str(deps.workspace), "base_commit": base,
                           "head_commit": base, "green_commit": base}}


def lane_finish(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    failure = state.get("failure")
    status = "cancelled" if state.get("outcome") == "cancelled" else "failed" if failure or state.get("replan_request") else "passed"
    result = {"step_id": state["lane"]["step_id"], "state": status, "failure": failure,
              "replan_request": state.get("replan_request"), "workspace": state.get("workspace"), "checks": state.get("checks", []),
              "slot": state["lane"]["slot"], "attempt": counter(state, "attempts:" + scope_id(state))}
    deps.events.emit("lane_finished", status=status)
    return {"lanes": {result["step_id"]: result}}


def cleanup_lanes(state: PipelineState, deps: Dependencies) -> None:
    def clean(slot: int) -> None:
        workspace, directory = lane_paths(deps, state["wave"]["number"], slot)
        for path in (workspace, directory):
            for attempt in range(3):
                try:
                    if path == workspace:
                        Allocation(deps.run_dir, path, f"l{state['wave']['number']}-{slot}").remove()
                    else:
                        remove_lane(path)
                    break
                except Exception:  # noqa: BLE001 - cleanup must not prevent terminal status
                    if attempt == 2:
                        deps.events.emit("warning", code="cleanup_failed", message="Lane cleanup failed", path=str(path))
                    else:
                        time.sleep(.05 * (attempt + 1))

    count = len(state.get("wave", {}).get("indices", []))
    if count > 1:
        # Receipt and metadata paths are disjoint. Join before publishing
        # any later state so no cleanup outlives the run lock.
        with ThreadPoolExecutor(max_workers=min(4, count)) as pool:
            list(pool.map(clean, range(count)))
    elif count == 1:
        clean(0)


def rollback_integration(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    wave = state.get("wave", {})
    if not wave.get("records"):
        return {}
    return {"workspace": restore_green(state, deps),
            "wave": {**wave, "records": [], "deferred": {}},
            "lanes": {sid: {**lane, "state": "failed"} if lane["state"] == "merged" else lane
                      for sid, lane in state.get("lanes", {}).items()}}


def finish_integration(state: PipelineState) -> dict[str, Any]:
    wave = state["wave"]
    return {"steps_done": wave.get("records", []), "wave": {**wave, "records": [], "deferred": {}},
            **wave.get("deferred", {})}


def _merge_files(deps: Dependencies, lane_repo: WorkspaceRepo, head: str, rows: list[Change]) -> None:
    # The step's checkout may be gone, reused or still receiving late
    # writes from a check. Only the private commit was accepted.
    policy = deps.policy()
    with tempfile.TemporaryDirectory(dir=lane_repo.git_dir.parent, prefix="merge-") as directory:
        scratch = Path(directory)
        copy = scratch / "files"
        copy.mkdir()
        lane_repo.restore_into(copy, head, [row.path for row in rows if row.action != "D"], scratch)
        deps.verify_workspace()
        for row in rows:
            target = policy.writable(row.path)
            if row.action == "D":
                target.unlink(missing_ok=True)
            else:
                data = (copy / row.path).read_bytes()
                if not Change.matches(row.blob, data):
                    raise EngineError(FailureClass.SECURITY, "lane_changed", "Private copy differs from the verified step")
                mode = 0o700 if row.mode == "100755" and row.action == "A" else None
                write_bytes_atomic(target, data, mode=mode)


def merge_wave(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    wave = state["wave"]
    receipt = deps.run_dir / "artifacts" / f"wave-{wave['number']}.json"

    def publish(update: dict[str, Any]) -> dict[str, Any]:
        # A kill can separate the receipt, journal and cleanup. Recovery
        # repeats the publication by wave number before removing copies.
        summary = update["waves"][-1]
        deps.events.emit("wave_merged", wave=wave["number"], merged=summary["merged"], failed=summary["failed"])
        cleanup_lanes(state, deps)
        return update

    if receipt.exists():
        update: dict[str, Any] = json.loads(receipt.read_text(encoding="utf-8"))
        deps.repo().reset_hard(update["workspace"]["head_commit"])
        return publish(update)
    plan = get_plan(state)
    assert plan is not None
    for lane in state["lanes"].values():
        failure = lane.get("failure")
        if failure and failure["code"] in {"sandbox_failed", "output_not_closed"}:
            return {"failure": failure}
    repo = deps.repo()
    repo.reset_hard(state["workspace"]["head_commit"])
    merged, failed, records = [], [], []
    serial = list(state.get("serial_steps", []))
    counters: dict[str, int] = {}
    paths_seen: set[str] = set()
    head = state["workspace"]["head_commit"]
    lanes = dict(state["lanes"])
    merged_changes: list[tuple[str, str]] = []
    for index in wave["indices"]:
        step = plan.steps[index]
        lane = lanes[step.id]
        if lane["state"] != "passed":
            failure = lane.get("failure") or {}
            if failure.get("node") == "lane_prepare" and failure.get("code") in {"workspace_changed", "lane_workspace_too_large"}:
                deps.events.emit("warning", code="parallel_unavailable", message="Private copy unavailable; retrying step sequentially")
                serial.append(step.id)
                continue
            failed.append(step.id)
            continue
        _, directory = lane_paths(deps, wave["number"], lane["slot"])
        view = directory / "merge"
        view.mkdir(exist_ok=True)
        lane_repo = WorkspaceRepo(view, directory / "git", timeout_s=deps.cfg.limits.git_timeout_s)
        data = lane["workspace"]
        rows = lane_repo.changes(data["base_commit"], data["head_commit"])
        changes = [(row.action, row.path) for row in rows]
        normalized = {deps.policy().normalize(p).casefold() for _, p in changes}
        if normalized & paths_seen:
            serial.append(step.id)
            # The discarded lane did not advance this step's sequential repair loop.
            for prefix in ("attempts:", "context:", "repairs:"):
                key = prefix + "step:" + step.id
                counters[key] = -counter(state, key)
            continue
        declared = {deps.policy().normalize(f.path).casefold() for f in step.files}
        if not normalized <= declared:
            raise EngineError(FailureClass.SECURITY, "lane_scope", "Committed lane files exceed declared scope")
        _merge_files(deps, lane_repo, data["head_commit"], rows)
        prior = head
        head = repo.commit_paths([p for _, p in changes], f"Pipeline merge step:{step.id}")
        if repo.changes(prior, head) != rows:
            raise EngineError(FailureClass.SECURITY, "lane_changed", "Merge differs from the verified step")
        records.append({"step_id": "step:" + step.id, "attempts": lane["attempt"], "commit": head,
                        "changed_files": [p for _, p in changes]})
        merged_changes.extend(changes)
        paths_seen |= normalized
        merged.append(step.id)
        lanes[step.id] = {**lane, "state": "merged"}
    update = {"workspace": at_commit(state["workspace"], head, merged_changes),
              "active_seconds": max((r.get("active_seconds", 0.0) for r in lanes.values()), default=0.0), "lanes": lanes, "serial_steps": serial, "counters": counters,
              "mode": "integration", "feedback": None,
              "pending_edits": None, "step_evidence": [], "step_requests": []}
    bad = [lanes[s] for s in failed]
    terminal = next((r["failure"] for r in bad if r.get("failure") and r["failure"]["failure_class"] not in {"implementation", "checks_failed"}), None)
    deferred: dict[str, Any] = {}
    if terminal:
        deferred["failure"] = terminal
    elif any(r["state"] == "cancelled" for r in bad) or deps.stop.cancel_requested():
        deferred["outcome"] = "cancelled"
    elif bad:
        reason = bad[0].get("failure") or bad[0]["replan_request"]
        kind = FailureClass.CHECKS_FAILED if reason["code"] == "checks_exhausted" else FailureClass.IMPLEMENTATION
        index = next(i for i in wave["indices"] if plan.steps[i].id == bad[0]["step_id"])
        deferred.update(workflow.request_replan({**state, "mode": "step", "step_index": index, "checks": bad[0].get("checks", [])}, deps,
            EngineError(kind, reason["code"], reason["message"]), "merge_wave"))
    update["wave"] = {**wave, "records": records, "deferred": deferred}
    if not records:
        update.update(deferred)
    summary = {"number": wave["number"], "merged": merged, "failed": failed}
    update["waves"] = [*state.get("waves", []), summary]
    workflow.json_write(receipt, update)
    return publish(update)
