"""Exercise the actual private repository, committed context and rollback boundaries."""
from pathlib import Path
from types import SimpleNamespace

import pytest
from test_grounding import grounded as grounded  # noqa: PLC0414
from test_patches import apply

from scranton_pipeline.models import FileEdit, ImplementerTurn, Replacement
from scranton_pipeline.nodes import parallel, workflow
from scranton_pipeline.tools.git import WorkspaceRepo


def initialized(grounded):
    state, deps = grounded
    repo = WorkspaceRepo.init(deps.workspace, deps.repo().git_dir)
    head = repo.commit_all("initial")
    state["workspace"].update(base_commit=head, head_commit=head, green_commit=head)
    return state, deps


def apply_turn(state, deps, *edits):
    return workflow.apply_edits({**state, "pending_edits": {"kind": "edits", "edits": edits}}, deps)


def read_tools(state, deps):
    requests = [{"kind": "list"}, {"kind": "search", "query": "addition"}]
    update = workflow.context({**state, "step_requests": requests}, deps, planner=False)
    return {i["request"]["kind"]: i for i in update["step_evidence"]}


@pytest.mark.parametrize("route", ["rollback", "replan"])
def test_inventory_follows_the_commit_and_reset_without_picking_up_check_files(grounded, route):
    state, deps = initialized(grounded)
    state["plan"]["steps"][0]["files"] = [{"action": "create", "path": "added.py"},
                                          {"action": "delete", "path": "calculator.py"}]
    update = apply_turn(state, deps, {"action": "create", "path": "added.py", "content": "# addition\n"},
                        {"action": "delete", "path": "calculator.py"})
    assert state["workspace"]["files"] == ["calculator.py"]
    current = {**state, **update}
    (deps.workspace / "untracked.txt").write_text("addition")
    tools = read_tools(current, deps)
    assert tools["list"]["content"] == "added.py"
    assert tools["search"]["content"] == "added.py:1: # addition" and not tools["search"]["truncated"]
    if route == "rollback":
        current["wave"] = {"records": [{"step_id": "step:x"}]}
        current.update(parallel.rollback_integration(current, deps))
    else:
        current["replan_request"] = {"code": "checks_exhausted", "message": "retry"}
        current.update(workflow.replan(current, deps))
    assert read_tools(current, deps)["list"]["content"] == "calculator.py"
    assert current["workspace"]["head_commit"] == state["workspace"]["green_commit"]


def test_replan_refreshes_the_repository_overview_from_last_verified_work(grounded):
    state, deps = initialized(grounded)
    state.update(workflow.index_repo(state, deps))
    state.update(apply_turn(state, deps, {"action": "create", "path": "helper.py", "content": "x = 1\n"}))
    state["workspace"]["green_commit"] = state["workspace"]["head_commit"]
    state["replan_request"] = {"code": "step_blocked", "message": "retry"}
    state.update(workflow.replan(state, deps))
    assert "helper.py" in state["repo"]["tree"]
    assert "helper.py" in read_tools(state, deps)["list"]["content"]


def test_scope_limit_counts_distinct_deviations_across_attempts(grounded):
    state, deps = initialized(grounded)
    for name in ("extra.py", "other.py"):
        state.update(apply_turn(state, deps, {"action": "create", "path": name, "content": "x = 1\n"}))
    update = apply_turn(state, deps, {"action": "modify", "path": "extra.py", "content": "x = 2\n"})
    assert update.get("workspace") and not update["feedback"]
    state.update(update)
    rejected = apply_turn(state, deps, {"action": "create", "path": "third.py", "content": "x = 3\n"})
    assert rejected["feedback"]["kind"] == "edits_rejected"
    assert not (deps.workspace / "third.py").exists()


@pytest.mark.parametrize("text,search,expected", [("aaa", "aa", "line 1"), ("x\nx", "x", "line 2"),
                                                   ("unchanged", "missing", "no match")])
def test_exact_replacement_diagnoses_absent_or_overlapping_matches_without_mutation(tmp_path, text, search, expected):
    (tmp_path / "source").write_text(text)
    result = apply(tmp_path, [FileEdit(path="source", action="modify",
                                      replacements=[Replacement(search=search, replace="replacement")])])
    assert not result.ok and expected in result.rejected[0].lower()
    assert (tmp_path / "source").read_text() == text


def test_equivalent_reads_do_not_starve_a_different_file(grounded):
    state, deps = initialized(grounded)
    path = deps.workspace / "other.py"
    path.write_text("answer = 42")
    limit = (deps.workspace / "calculator.py").stat().st_size + path.stat().st_size
    deps.cfg = deps.cfg.model_copy(update={"limits": deps.cfg.limits.model_copy(update={"max_context_bytes": limit})})
    requests = [{"kind": "read", "path": name} for name in ("./calculator.py", "calculator.py", "other.py")]
    update = workflow.context({**state, "step_requests": requests}, deps, planner=False)
    assert [item["ok"] for item in update["step_evidence"]] == [True, True]
    assert update["step_evidence"][-1]["content"] == "answer = 42"


@pytest.mark.parametrize("mode", ["step", "integration", "revision"])
def test_failed_create_is_read_for_the_next_edit_in_each_scope(grounded, mode):
    state, deps = initialized(grounded)
    state["plan"]["steps"][0]["files"] = [{"action": "create", "path": "new.py"}]
    state.update(apply_turn(state, deps, {"action": "create", "path": "new.py", "content": "first = 1\n"}))
    state.update(mode=mode, wave={"indices": [0], "number": 1}, lanes={"fix": {"state": "merged"}},
                 feedback={"kind": "checks_failed", "message": "fix the new file"})
    captured = []

    def complete(role, **kwargs):
        captured.append(kwargs["user"])
        return SimpleNamespace(parsed=ImplementerTurn.model_validate({"kind": "edits", "edits": [
            {"action": "modify", "path": "new.py", "content": "second = 2\n"}]}))

    deps.gateway = SimpleNamespace(complete=complete)
    result = workflow.implement(state, deps)
    assert "first = 1" in captured[0]
    assert result.get("pending_edits") and not result.get("feedback")


def test_a_current_preread_needs_one_hash_check_and_no_second_read(grounded, monkeypatch):
    state, deps = grounded
    state.update(workflow.select_step(state, deps))
    original = Path.open
    reads = []

    def instrument(path, *args, **kwargs):
        if path == deps.workspace / "calculator.py":
            reads.append(path)
        return original(path, *args, **kwargs)

    def complete(role, **kwargs):
        assert "return a - b" in kwargs["user"]
        return SimpleNamespace(parsed=ImplementerTurn.model_validate({"kind": "need_context",
            "context_requests": [{"kind": "list"}]}))

    monkeypatch.setattr(Path, "open", instrument)
    deps.gateway = SimpleNamespace(complete=complete)
    assert workflow.implement(state, deps)["step_requests"]
    assert len(reads) == 1

def test_only_merged_steps_are_offered_for_integration_repair(grounded):
    state, deps = initialized(grounded)
    state["plan"]["steps"].append({**state["plan"]["steps"][0], "id": "deferred",
                                   "files": [{"action": "create", "path": "later.py"}]})
    state.update(mode="integration", wave={"indices": [0, 1], "number": 2},
                 lanes={"fix": {"state": "merged"}, "deferred": {"state": "failed"}})

    def complete(role, **kwargs):
        assert "return a - b" in kwargs["user"]
        assert "later.py" not in kwargs["user"]
        return SimpleNamespace(parsed=ImplementerTurn.model_validate({"kind": "edits", "edits": [
            {"action": "create", "path": "later.py", "content": "outside = True"}]}))

    deps.gateway = SimpleNamespace(complete=complete)
    rejected = workflow.implement(state, deps)
    assert "out_of_scope_edit" in rejected["feedback"]["message"]
    assert not rejected.get("pending_edits")
    guarded = apply_turn(state, deps, {"action": "create", "path": "later.py", "content": "outside = True"})
    assert guarded["feedback"]["kind"] == "edits_rejected"
    assert not (deps.workspace / "later.py").exists()
