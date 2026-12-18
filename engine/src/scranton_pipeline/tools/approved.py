"""Materialize only the approved Git objects, outside the mutable worktree."""
import hashlib
import json
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ..errors import EngineError, FailureClass, RunCancelled
from .delivery import ApprovedFiles, SourceApplyResult, completed
from .fs import PathPolicy, sha256_file
from .git import WorkspaceRepo
from .patches import apply_to_source


def preconditions(workspace: dict[str, Any], files: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    raw = Path(workspace["manifest_path"]).read_bytes()
    if workspace.get("manifest_digest") and hashlib.sha256(raw).hexdigest() != workspace["manifest_digest"]:
        raise EngineError(FailureClass.SECURITY, "manifest_changed", "Source snapshot manifest changed")
    manifest = json.loads(raw)
    return {f["path"]: manifest[f["path"]] for f in files if f["path"] in manifest}


def apply_approved(*, run_dir: Path, source: Path, workspace: dict[str, Any], delivery: dict[str, Any],
                   manifest: dict[str, dict[str, Any]] | None, policy: PathPolicy, timeout_s: float,
                   cancelled: Callable[[], bool]) -> SourceApplyResult:
    journal = run_dir / "delivery" / "apply-journal.json"
    base, head = workspace["base_commit"], workspace["head_commit"]
    key = json.dumps([run_dir.name, str(source), base, head, delivery["diff_sha256"], delivery.get("gate_digest")])
    committed = completed(journal, key)
    if committed is not None:
        return committed
    if cancelled() and not journal.exists():
        raise RunCancelled
    try:
        changed = sha256_file(Path(delivery["diff_path"])) != delivery["diff_sha256"]
    except OSError:
        changed = True
    if changed and not journal.exists():
        raise EngineError(FailureClass.SECURITY, "delivery_changed", "Approved delivery artifact changed")
    # Old checkpoints predate the per-delivery baseline. The original blob
    # must also match the private base commit during source verification.
    if manifest is None:
        manifest = preconditions(workspace, delivery["files"])
    parent = run_dir / "tmp" / "delivery"
    parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="call-", dir=parent) as directory:
        scratch = Path(directory)
        copy = scratch / "files"
        copy.mkdir()
        repo = WorkspaceRepo(copy, run_dir / "git", timeout_s=timeout_s)
        approved = {row.path: row for row in repo.changes(base, head)}
        changes = [(row.action, policy.normalize(row.path)) for row in approved.values()]
        actions = {"create": "A", "modify": "M", "delete": "D"}
        if changes != [(actions.get(f["action"]), f["path"]) for f in delivery["files"]]:
            raise EngineError(FailureClass.SECURITY, "delivery_changed", "Approved file list changed")
        # No reset, clean or lock in the original worktree/index. Each read is
        # also verified against the committed blob before any source writes.
        repo.restore_into(copy, head, [path for action, path in changes if action != "D"], scratch)
        result = apply_to_source(workspace=copy, source=source, changes=changes, manifest=manifest,
                                 backup_dir=run_dir / "delivery" / "backups", journal_path=journal,
                                 policy=policy, cancelled=lambda: changed or cancelled(), approved=ApprovedFiles(key, approved))
    if changed and result.rolled_back and not result.conflicts and not cancelled():
        raise EngineError(FailureClass.SECURITY, "delivery_changed", "Delivery artifact changed. Source edits rolled back.")
    return result
