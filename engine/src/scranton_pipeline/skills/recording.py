"""Finish eligible local evidence under the run lock, without model access."""
import uuid
from contextlib import suppress
from typing import TYPE_CHECKING

from .. import recovery
from ..observability import iter_rows
from . import assess, experience, history, store

if TYPE_CHECKING:
    from ..nodes.common import Dependencies

ELIGIBLE = {"succeeded", "failed"}


def _warn(deps: "Dependencies", exc: Exception) -> None:
    with suppress(OSError):
        deps.events.emit("warning", code="skills_update_failed", message=f"Skill library update failed ({type(exc).__name__})")


def prepare(deps: "Dependencies", outcome: str) -> None:
    """Call before either the final conversation receipt or terminal status."""
    if deps.recording is None or outcome not in ELIGIBLE:
        return
    try:
        # Never backfill runs that finished with skills disabled, even if the
        # project is switched on again before recovery.
        library = store.load(deps.recording)
        state = "skipped" if library.settings.mode == "off" else "pending"
        recovery.save_recording(deps.run_dir, {"state": state, "outcome": outcome,
            "revision": library.revision, "assessment_id": uuid.uuid4().hex})
    except Exception as exc:  # noqa: BLE001 - optional evidence cannot prevent a terminal status
        _warn(deps, exc)


def complete(deps: "Dependencies", outcome: str) -> None:
    library = deps.recording
    if library is None or outcome not in ELIGIBLE:
        return
    try:
        receipt = recovery.recording(deps.run_dir)
        if receipt.get("state") != "pending" or receipt.get("outcome") != outcome:
            return

        def settle(state: str) -> None:
            recovery.save_recording(deps.run_dir, {**receipt, "state": state})

        def reserve(seq: int) -> bool:
            # Sequenced under the library lock before append. A dead worker
            # may have already appended and outlived the deduplication window.
            if "seq" in receipt:
                return bool(0 <= seq - receipt["seq"] < experience.KEEP_RECORDS)
            receipt["seq"] = seq
            recovery.save_recording(deps.run_dir, receipt)
            return True

        if "seq" in receipt and any(row["type"] == "skills_updated" for row in iter_rows(deps.events.path)):
            settle("done")
            return
        current = store.load(library)
        if current.settings.mode == "off":
            settle("skipped")
            return
        # The library's own journal commits all changes from one assessment
        # together. A stop after promotion but before the run event must
        # reproduce that decision, never assess the now-active skill again.
        if "seq" in receipt and current.revision > receipt["revision"]:
            changes = [r for r in history.entries(library, after_revision=receipt["revision"])
                       if r.get("assessment_id") == receipt["assessment_id"]]
            if changes:
                deps.events.emit("skills_updated", ingested=True, revision=changes[0]["revision"],
                                 promoted=[r["skill"] for r in changes if r["action"] == "promote"],
                                 retired=[r["skill"] for r in changes if r["action"] == "retire"])
                settle("done")
                return
        added = experience.ingest(deps.run_dir, library, reserve=reserve)
        if not added and not any(row.get("run_id") == deps.run_dir.name for row in store.records(library)):
            settle("skipped")
            return
        result = assess.apply(library, assess.Policy(max_bytes=deps.cfg.skills.max_bytes), assessment_id=receipt["assessment_id"])
        deps.events.emit("skills_updated", ingested=added or "seq" in receipt, promoted=result["promoted"],
                         retired=result["retired"], revision=result["revision"])
        settle("done")
    except Exception as exc:  # noqa: BLE001 - transient errors stay pending for explicit repair
        _warn(deps, exc)
