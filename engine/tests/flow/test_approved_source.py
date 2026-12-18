"""Delivery reads the reviewed Git objects, even if the disposable worktree changes."""
import copy
import hashlib
import json
import os
import re
import stat

import pytest

from scranton_pipeline import runner
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.demo.fixture import EDIT, PLAN
from scranton_pipeline.tools.git import WorkspaceRepo

from .conftest import script


def approve(run, status):
    return runner.resume(run, gate=status.pending["gate"], digest=status.pending["digest"], decision="approve", trust_host=True)


def ready(case, *, review=True):
    cfg = EngineConfig.model_validate({**case["cfg"], "review": {"enabled": review}})
    status = runner.start(source=case["source"], task="Fix addition", cfg=cfg, run_root=case["root"],
                          run_id="reviewed01", delivery="apply", trust_host=True)
    run = case["root"] / status.run_id
    status = approve(run, status)
    assert status.status == "awaiting_approval", status.failure
    assert status.pending["gate"] == "delivery"
    return run, status


@pytest.mark.parametrize("event", ["moved", "edited", "concurrent", "index-lock"])
def test_delivery_never_resets_a_live_working_copy(case, event, monkeypatch):
    run, status = ready(case)
    folder = run / "workspace"
    path = folder / "calculator.py"
    before = path.read_bytes()
    sentinel = folder / "user-file.txt"
    sentinel.write_text("untouched")
    if event == "moved":
        folder = folder.rename(case["tmp"] / "held")
    elif event == "index-lock":
        (run / "git/index.lock").write_text("interrupted Git operation")
    elif event == "edited":
        path.write_text("# user draft")
    elif event == "concurrent":
        # Previously a save after the final git reset changed the delivered
        # bytes without changing the diff, the approval, or the Git commit.
        reset = WorkspaceRepo.reset_hard

        def edit_after_reset(repo, commit):
            reset(repo, commit)
            if repo.workspace == folder:
                path.write_bytes(b"# never approved\n")

        monkeypatch.setattr(WorkspaceRepo, "reset_hard", edit_after_reset)
    result = approve(run, status)
    assert result.status == "succeeded", result.failure
    assert result.delivery["applied"]
    assert (case["source"] / "calculator.py").read_bytes() == before
    assert (folder / "user-file.txt").read_text() == "untouched"
    assert (folder / "calculator.py").read_bytes() == (b"# user draft" if event == "edited" else before)


@pytest.mark.parametrize("review", [True, False])
def test_text_edit_with_diff_disabled_is_visible_to_both_reviewers(case, review):
    (case["source"] / ".gitattributes").write_bytes(b"*.py -diff\n")
    run, status = ready(case, review=review)
    diff = (run / "delivery/candidate.diff").read_bytes()
    assert b"+    return a + b" in diff and b"-    return a - b" in diff
    assert b"Binary files" not in diff
    assert re.search(rb"index [0-9a-f]{40,64}\.\.[0-9a-f]{40,64}", diff)
    assert [(row["added"], row["removed"]) for row in status.pending["files"]] == [(1, 1)]
    assert approve(run, status).status == "succeeded"


def test_an_edited_snapshot_precondition_cannot_authorize_an_overwrite(case):
    run, status = ready(case)
    destination = case["source"] / "calculator.py"
    destination.write_bytes(b"# independently edited after review\n")
    path = run / "artifacts/source_manifest.json"
    manifest = json.loads(path.read_bytes())
    manifest["calculator.py"].update(size=destination.stat().st_size, sha256=hashlib.sha256(destination.read_bytes()).hexdigest())
    path.write_text(json.dumps(manifest))
    result = approve(run, status)
    assert result.status == "failed"
    assert destination.read_text() == "# independently edited after review\n"
    assert not result.delivery["applied"]


def test_only_regular_approved_files_and_original_permissions_reach_source(case):
    source = case["source"]
    old = source / "calculator.py"
    extra = "docs/Grüße + summary.txt"
    removed = source / "removed.txt"
    removed.write_bytes(b"remove")
    if os.name != "nt":
        old.chmod(0o750)
    plan, turn = copy.deepcopy(PLAN), copy.deepcopy(EDIT)
    for name, action in [(extra, "create"), (removed.name, "delete")]:
        row = {"path": name, "action": action}
        plan["plan"]["steps"][0]["files"].append(row)
        turn["edits"].append({**row, **({"content": "added\n"} if action == "create" else {})})
    script(case, "planner", [plan])
    script(case, "implementer", [turn])
    run, status = ready(case)
    assert approve(run, status).status == "succeeded"
    assert not removed.exists()
    assert (source / extra).read_bytes() == b"added\n"
    if os.name != "nt":
        assert stat.S_IMODE(old.stat().st_mode) == 0o750
        assert stat.S_IMODE((source / extra).stat().st_mode) == 0o600
