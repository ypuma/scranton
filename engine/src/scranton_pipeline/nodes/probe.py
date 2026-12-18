"""Re-run a test on two fresh copies that differ only by non-test edits."""
import errno
from collections.abc import Callable
from functools import partial
from pathlib import Path
from time import monotonic
from typing import Any

from ..config import CheckConfig
from ..errors import EngineError
from ..state import PipelineState
from ..tools.allocations import Allocation
from ..tools.git import WorkspaceRepo
from ..tools.sandbox import build_sandbox
from ..tools.workspace import matches, remove_lane, snapshot
from .common import Dependencies


class _Unavailable(Exception):
    """No defensible comparison can be made from these inputs."""


class _Budget(Exception):
    """Leave room in the active budget for delivery and cleanup."""


def compare_pair(pair: dict[str, str], execute: Callable[[str], str]) -> None:
    """Observe A/B. Confirm only a difference, in reverse order. Stop on any contradiction."""
    pair["control"] = execute("control")
    if pair["control"] != "passed":
        pair["reason"] = "control_failed"
        return
    pair["restored"] = execute("restored")
    if pair["restored"] == "passed":
        pair["status"] = "not_demonstrated"
        return
    if pair["restored"] != "failed":
        pair["reason"] = "incomplete"
        return
    pair["repeat_restored"] = execute("repeat_restored")
    if pair["repeat_restored"] == "failed":
        pair["repeat_control"] = execute("repeat_control")
        if pair["repeat_control"] == "passed":
            pair["status"] = "demonstrated"
            return
    pair["reason"] = "inconsistent"


def _restore(repo: WorkspaceRepo, workspace: Path, scratch: Path, base: str,
             changes: list[tuple[str, str]]) -> None:
    restore = []
    for kind, name in changes:
        path = workspace / name
        if kind == "A":
            path.unlink()
            for parent in path.parents:
                if parent == workspace:
                    break
                try:
                    parent.rmdir()
                except OSError as exc:
                    if exc.errno not in {errno.ENOTEMPTY, errno.EEXIST}:
                        raise
                    break
        elif kind in {"M", "D"}:
            restore.append(name)
        else:
            raise _Unavailable
    # Git would recursively replace a directory, possibly deleting a test
    # or a generated dependency. Only empty directories may disappear.
    if any((workspace / p).is_dir() for p in restore):
        raise _Unavailable
    remove_lane(scratch)
    scratch.mkdir()
    repo.restore_into(workspace, base, restore, scratch)


def probe(state: PipelineState, deps: Dependencies, criteria: list[dict[str, Any]]) -> dict[str, Any]:
    pending = [c for c in criteria if c["state"] == "met_not_demonstrated"]
    if not pending:
        return {"status": "not_needed"}
    if deps.cfg.grounding.counterfactual == "off":
        return {"status": "off"}
    checks = [c for c in deps.cfg.checks if c.kind == "test" and any(c.id in r["checks"] for r in pending)]
    if not checks:
        return {"status": "not_needed"}
    limits = deps.cfg.limits
    deadline = monotonic() + .25 * (limits.max_active_seconds - state.get("active_seconds", 0))
    forecast = {row["id"]: row.get("duration_s", 0) for row in state.get("checks", [])}
    workspace = deps.workspace.with_name(deps.workspace.name + "-probe")
    scratch = deps.run_dir / "probe-git"
    allocation = Allocation(deps.run_dir, workspace, "probe")
    pairs = [{"id": c.id, "control": "not_run", "restored": "not_run", "status": "inconclusive"} for c in checks]
    result: dict[str, Any] = {"status": "inconclusive", "checks": [c.id for c in checks], "pairs": pairs}

    def available() -> None:
        if deps.stop.should_stop():
            raise _Unavailable("stopped")
        if monotonic() >= deadline:
            raise _Budget

    def execute(check: CheckConfig, arm: str) -> str:
        available()
        start = monotonic()
        estimate = forecast.get(check.id, 0)
        if estimate * (2 if arm in {"control", "repeat_restored"} else 1) > deadline - start:
            raise _Budget
        allocation.remove()
        available()
        box = build_sandbox(deps.cfg.sandbox, workspace=workspace, run_id=deps.run_dir.name,
                            trust_host=deps.trust_host, name_suffix="probe",
                            state_dir=deps.run_dir / "sandbox-state", run_dir=deps.run_dir)
        original.copy_into(workspace, box, check=available, allocation=allocation, workers=4)
        allocation.verify()
        if snapshot(deps.workspace, check=available).stamp != original.stamp:
            raise _Unavailable("workspace_changed")
        if arm.endswith("restored"):
            available()
            repo.timeout_s = min(repo.timeout_s, max(.001, deadline - monotonic()))
            _restore(repo, workspace, scratch, base, changes)
        available()
        try:
            allocation.verify()
            run = box.run(check.argv, timeout_s=min(check.timeout_s, max(.001, deadline - monotonic())),
                          stop=deps.stop, writable_state=False, tail_bytes=limits.max_output_tail_bytes,
                          max_log_bytes=limits.max_log_bytes,
                          log_path=deps.run_dir / "artifacts" / "logs" / f"probe-{arm}-{check.id}.log")
        except EngineError as exc:
            if exc.code in {"executable_not_found", "process_start_failed"}:
                return "error"
            raise
        available()
        allocation.verify()
        forecast[check.id] = max(estimate, monotonic() - start)
        if run.timed_out:
            return "timed_out"
        if run.stopped or run.exit_code is None or not 0 <= run.exit_code < 125:
            return "error"
        return "passed" if run.exit_code == 0 else "failed"

    try:
        available()
        repo = deps.repo()
        base = state["workspace"]["base_commit"]
        repo.timeout_s = min(repo.timeout_s, max(.001, deadline - monotonic()))
        all_changes = repo.changed_files(base, state["workspace"]["head_commit"])
        changes = [(kind, p) for kind, p in all_changes if not matches(p, deps.cfg.grounding.test_globs)]
        if not changes or len(all_changes) == len(changes):
            return {"status": "not_needed"}
        original = snapshot(deps.workspace, check=available)
        if original.size > deps.cfg.execution.max_lane_workspace_bytes:
            raise _Unavailable("workspace_too_large")
        for check, pair in zip(checks, pairs, strict=True):
            try:
                compare_pair(pair, partial(execute, check))
            except _Budget:
                pair["reason"] = "budget"
        if snapshot(deps.workspace).stamp != original.stamp:
            raise _Unavailable("workspace_changed")
    except _Budget:
        return {**result, "reason": "budget"}
    except EngineError as exc:
        if exc.code in {"sandbox_failed", "output_not_closed", "process_cleanup_failed"}:
            raise
        return {**result, "reason": exc.code}
    except _Unavailable as exc:
        return {**result, "reason": str(exc) or "restore_failed"}
    except (OSError, ValueError):
        return {**result, "reason": "copy_failed"}
    finally:
        for directory in (workspace, scratch):
            try:
                if directory == workspace:
                    allocation.remove()
                else:
                    remove_lane(directory)
            except (OSError, EngineError):
                deps.events.emit("warning", code="cleanup_failed", message="Probe cleanup failed", path=str(directory))
    if deps.stop.should_stop():
        return result
    changed = {p["id"] for p in pairs if p["status"] == "demonstrated"}
    incomplete = {p["id"] for p in pairs if p["status"] == "inconclusive"}
    if not incomplete:
        result["status"] = "not_demonstrated"
    for criterion in pending:
        if changed.intersection(criterion["checks"]) and not incomplete.intersection(criterion["checks"]):
            criterion.update(state="demonstrated", by="probe")
            result["status"] = "demonstrated"
    return result
