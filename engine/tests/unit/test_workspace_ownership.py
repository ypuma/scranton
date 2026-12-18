"""Temporary folders may outlive their owner, or be replaced before cleanup."""
from pathlib import Path

import pytest
from test_grounding import grounded as grounded  # noqa: PLC0414
from test_r5 import deps_at, rows
from test_r8 import probe_case

from scranton_pipeline.errors import EngineError
from scranton_pipeline.nodes import grounding, parallel
from scranton_pipeline.tools.git import WorkspaceRepo


def lane_at(tmp_path):
    deps = deps_at(tmp_path)
    (deps.workspace / "tracked").write_text("baseline")
    repo = WorkspaceRepo.init(deps.workspace, deps.run_dir / "git")
    base = repo.commit_all("baseline")
    state = {"lane": {"wave": 1, "slot": 0, "step_id": "x", "source_workspace": str(deps.workspace),
                      "source_git_dir": str(repo.git_dir)}, "workspace": {"head_commit": base}}
    return state, deps, parallel.lane_dependencies(state, deps)


def occupy(path: Path):
    path.mkdir(parents=True)
    file = path / "mine"
    file.write_text("unchanged")
    return file


@pytest.mark.parametrize("stage", ["first", "retry", "cleanup", "new"])
def test_lane_never_removes_an_unowned_sibling(tmp_path, stage):
    state, deps, lane = lane_at(tmp_path)
    if stage != "first":
        parallel.lane_prepare(state, lane)
        lane.workspace.rename(tmp_path / "earlier")
    if stage == "new":
        parallel.cleanup_lanes({"wave": {"number": 1, "indices": [0]}}, deps)
    private = occupy(lane.workspace)
    if stage in {"first", "retry"}:
        try:
            parallel.lane_prepare(state, lane)
        except EngineError as exc:
            assert exc.code == "workspace_changed"
    parallel.cleanup_lanes({"wave": {"number": 1, "indices": [0]}}, deps)
    assert private.read_text() == "unchanged"
    assert list(lane.workspace.iterdir()) == [private]
    assert any(e["data"].get("code") == "cleanup_failed" for e in rows(deps))


def test_lane_replay_recovers_its_own_scratch(tmp_path):
    state, deps, lane = lane_at(tmp_path)
    for _ in range(2):
        result = parallel.lane_prepare(state, lane)
        assert result["workspace"]["path"] == str(lane.workspace)
        assert (lane.workspace / "tracked").read_text() == "baseline"
        assert not (lane.workspace / "stale").exists()
        (lane.workspace / "stale").touch()
    parallel.cleanup_lanes({"wave": {"number": 1, "indices": [0]}}, deps)
    assert not lane.workspace.exists()
    assert not any(e["data"].get("code") == "cleanup_failed" for e in rows(deps))


def test_lane_rechecks_the_size_limit_before_copy(tmp_path):
    state, deps, lane = lane_at(tmp_path)
    assert parallel.parallel_available(deps)
    lane.cfg = deps.cfg.model_copy(update={"execution": deps.cfg.execution.model_copy(update={"max_lane_workspace_bytes": 64})})
    (deps.workspace / "large").write_bytes(b"x" * 65)
    with pytest.raises(EngineError) as error:
        parallel.lane_prepare(state, lane)
    assert error.value.code == "lane_workspace_too_large"
    assert not lane.workspace.exists()


@pytest.mark.parametrize("cause", ["active", "nothing", "stopped", "replaced"])
def test_probe_never_cleans_an_unowned_sibling(grounded, cause, monkeypatch):
    from scranton_pipeline.tools.sandbox import HostSandbox
    state, deps = grounded
    criteria = probe_case(state, deps)
    workspace = deps.workspace.with_name(deps.workspace.name + "-probe")
    if cause == "nothing":
        state["workspace"]["head_commit"] = state["workspace"]["base_commit"]
    if cause == "stopped":
        deps.stop.cancel_file.touch()
    if cause == "replaced":
        run = HostSandbox.run

        def replace(self, *args, **kwargs):
            result = run(self, *args, **kwargs)
            workspace.rename(workspace.with_name("moved"))
            occupy(workspace)
            return result
        monkeypatch.setattr(HostSandbox, "run", replace)
    else:
        occupy(workspace)
    result = grounding.probe(state, deps, criteria)
    assert (workspace / "mine").read_text() == "unchanged"
    assert [f.name for f in workspace.iterdir()] == ["mine"]
    assert result["status"] in {"not_needed", "inconclusive"}
    assert criteria[0]["state"] == "met_not_demonstrated"


@pytest.mark.parametrize("cut", ["claimed", "partially_removed", "replaced", "before_claim"])
def test_discard_recovers_its_own_staged_folder_without_losing_a_replacement(tmp_path, monkeypatch, cut):
    from scranton_pipeline.tools import allocations

    workspace = tmp_path / "workspace"
    root = allocations.Allocation(tmp_path / "runs" / "unit0001", workspace, "main")
    root.allocate(None)
    (workspace / "output").write_text("data")
    with monkeypatch.context() as patch:
        def fail(detached):
            assert not workspace.exists()
            if cut == "partially_removed":
                (detached / ".scranton-sandbox-owned").unlink()
            if cut == "replaced":
                occupy(workspace)
            raise OSError("kill point")

        if cut == "before_claim":
            def swap(self, destination):
                original(self, tmp_path / "ours")
                occupy(self)
                original(self, destination)
            original = Path.rename
            patch.setattr(Path, "rename", swap)
            with pytest.raises(EngineError):
                root.remove()
        else:
            patch.setattr(allocations, "remove_tree", fail)
            with pytest.raises(OSError):
                root.remove()
    if cut in {"before_claim", "replaced"}:
        with pytest.raises(EngineError):
            root.remove()
        private, = tmp_path.rglob("mine")
        assert private == workspace / "mine"
        assert private.read_text() == "unchanged"
    else:
        root.remove()
        assert not workspace.exists() and not root.receipt.exists()
        assert not list(tmp_path.glob(".scranton-removed-*"))


def test_receipt_is_not_authority_to_delete_an_unrelated_proof(tmp_path):
    from scranton_pipeline.tools.allocations import Allocation

    root = Allocation(tmp_path / "runs" / "unit0001", tmp_path / "aux", "probe")
    root.allocate(None)
    root.proof.write_text("unchanged")
    root.remove()
    assert root.proof.read_text() == "unchanged"
    with pytest.raises(EngineError):
        root.allocate(None)
    assert root.proof.read_text() == "unchanged"


@pytest.mark.parametrize("node", ["apply_edits", "verify", "implement_context", "ground", "plan", "lane_prepare"])
def test_verify_the_active_copy_again_after_every_model_or_tool_boundary(tmp_path, node):
    from scranton_pipeline.graph import instrument

    deps = deps_at(tmp_path)
    deps.workspace.rmdir()
    deps.allocation_slot = "main"
    deps.allocation.allocate(None)
    deps.workspace.rename(tmp_path / "earlier")
    saved = occupy(deps.workspace)
    calls = []

    def next_action(state, deps):
        calls.append(True)
        return {}

    state = {"workspace": {"path": str(deps.workspace)}, "run_id": "test0001", "task": "demo",
             "source_dir": str(tmp_path), "delivery_mode": "patch"}
    if node == "lane_prepare":
        state["lane"] = {"wave": 1, "slot": 0, "step_id": "x"}
    result = instrument(node, next_action, deps)(state)
    assert not calls and result["failure"]["code"] == "workspace_changed"
    assert saved.read_text() == "unchanged"


@pytest.mark.parametrize("cut", ["cancel", "suspend"])
def test_a_large_lane_copy_obeys_stop_between_file_operations(tmp_path, monkeypatch, cut):
    from scranton_pipeline.errors import RunCancelled, SuspendRequested
    from scranton_pipeline.tools import workspace

    state, deps, lane = lane_at(tmp_path)
    for i in range(512):
        (deps.workspace / f"part-{i}").write_text("material")
    original = workspace._copy_file
    copied = []

    def interrupted(source, dest):
        original(source, dest)
        copied.append(source)
        if len(copied) == 1:
            if cut == "cancel":
                deps.stop.cancel_file.touch()
            else:
                deps.stop.request_suspend()

    with monkeypatch.context() as patch:
        patch.setattr(workspace, "_copy_file", interrupted)
        with pytest.raises(RunCancelled if cut == "cancel" else SuspendRequested):
            parallel.lane_prepare(state, lane)
    assert 0 < len(copied) < 128
    parallel.cleanup_lanes({"wave": {"number": 1, "indices": [0]}}, deps)
    assert not lane.workspace.exists()


@pytest.mark.parametrize("code", ["unsupported", "different_volume", "disabled", "denied"])
def test_copy_falls_back_only_for_unsupported_clone_operations(tmp_path, monkeypatch, code):
    import ctypes
    import errno

    from scranton_pipeline.tools import workspace

    source = tmp_path / "source"
    source.mkdir()
    original = source / "original"
    original.write_text("before")
    original.chmod(0o500)

    def simulate(*args):
        ctypes.set_errno({"unsupported": errno.ENOTSUP, "different_volume": errno.EXDEV,
                          "denied": errno.EACCES}[code])
        return -1

    monkeypatch.setattr(workspace, "_clone", None if code == "disabled" else simulate)
    target = tmp_path / "target"
    if code == "denied":
        with pytest.raises(PermissionError):
            workspace.copy_workspace(source, target, None)
        assert not (target / "original").exists()
    else:
        workspace.copy_workspace(source, target, None)
        copied = target / "original"
        assert not copied.samefile(original)
        assert copied.stat().st_mode == original.stat().st_mode
        copied.chmod(0o700)
        copied.write_text("after")
        assert original.read_text() == "before"


def test_rebinding_a_workspace_cannot_remove_the_previous_allocation(tmp_path):
    state, _, lane = lane_at(tmp_path)
    parallel.lane_prepare(state, lane)
    marker = lane.workspace / "mine"
    marker.write_text("unchanged")
    lane.workspace = tmp_path / "different"
    with pytest.raises(EngineError) as error:
        parallel.lane_prepare(state, lane)
    assert error.value.code == "workspace_changed"
    assert marker.read_text() == "unchanged"
    assert not lane.workspace.exists()
