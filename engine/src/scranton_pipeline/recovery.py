"""Run-local receipts that bridge the gaps before LangGraph's async writes commit.

Only the run owner can publish status, supply input or accept a decision. A
receipt is private, lives in the same SQLite file as the checkpoints, and is
never inferred from the (redacted) status or event projections.
"""
import hashlib
import json
import sqlite3
import stat
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command

from . import privacy
from .errors import EngineError, FailureClass
from .grounding import digest as grounding_digest
from .state import PipelineState
from .tools.fs import sha256_file


def _invalid(code: str, message: str) -> EngineError:
    return EngineError(FailureClass.INVALID_INPUT, code, message)


def _read(directory: Path, key: str) -> Any:
    # Each transaction has its own short-lived connection. Do not rely on
    # a library-private lock or share transactions with graph worker threads.
    with closing(sqlite3.connect(directory / "checkpoints.sqlite")) as cur:
        if not cur.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scranton_receipts'").fetchone():
            return None  # Older runs still resume from their ordinary checkpoints.
        row = cur.execute("SELECT value FROM scranton_receipts WHERE name=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None


def _store(directory: Path, key: str, value: Any) -> None:
    with closing(sqlite3.connect(directory / "checkpoints.sqlite")) as cur, cur:
        cur.execute("CREATE TABLE IF NOT EXISTS scranton_receipts (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
        cur.execute("INSERT INTO scranton_receipts (name,value) VALUES (?,?) "
                    "ON CONFLICT(name) DO UPDATE SET value=excluded.value", (key, json.dumps(value)))


def recording(directory: Path) -> dict[str, Any]:
    value = _read(directory, "recording")
    return value if isinstance(value, dict) else {}


def save_recording(directory: Path, receipt: dict[str, Any]) -> None:
    _store(directory, "recording", receipt)


def bind_run(directory: Path, metadata: dict[str, Any], *, starting: bool) -> bool:
    # Losing the database of a busy run must never look like an interrupted
    # startup. Bind the input before publishing run.json or any running status.
    digest = hashlib.sha256(json.dumps(metadata, sort_keys=True).encode()).hexdigest()
    if starting:
        _store(directory, "input", digest)
        return True
    expected = _read(directory, "input")
    if expected is not None and digest != expected:
        raise _invalid("run_changed", "Saved run input changed")
    return expected is not None


def initial_state(metadata: dict[str, Any]) -> PipelineState:
    state: PipelineState = {"run_id": metadata["run_id"], "task": metadata["task"],
        "source_dir": metadata["source_dir"], "delivery_mode": metadata["delivery_mode"],
        "step_index": -1, "mode": "step", "counters": {}, "active_seconds": 0.0, "history": [],
        "plan_revision": 0, "plan_revisions": [], "steps_done": [], "failure": None, "outcome": "", "review_round": 0}
    if "cross_run_history" in metadata:
        state["cross_run_history"] = metadata["cross_run_history"]
    state.update(privacy.capture({}, state))
    return state


def bootstrap(directory: Path) -> PipelineState:
    metadata = json.loads((directory / "run.json").read_bytes())
    if (metadata.get("run_id") != directory.name or not bind_run(directory, metadata, starting=False)
            or _read(directory, "workspace") is not None):
        raise _invalid("missing_checkpoint", "Cannot re-create an interrupted run without its initial receipt")
    return initial_state(metadata)


def workspace_identity(path: Path) -> list[int]:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or path.is_junction():
        raise EngineError(FailureClass.SECURITY, "workspace_changed", "Workspace directory changed")
    return [info.st_dev, info.st_ino, getattr(info, "st_birthtime_ns", 0)]


def remember_workspace(directory: Path, path: Path) -> None:
    _store(directory, "workspace", [str(path), *workspace_identity(path)])


def verify_workspace(directory: Path, path: Path, *, preparing: bool = False) -> None:
    expected = _read(directory, "workspace")
    if expected is None and not preparing and _read(directory, "input") is None:
        return  # Pre-upgrade run with a completed snapshot.
    try:
        if expected and expected == [str(path), *workspace_identity(path)]:
            return
    except OSError:
        pass
    raise EngineError(FailureClass.SECURITY, "workspace_changed", "Workspace no longer belongs to this run")


def pending(payload: dict[str, Any]) -> dict[str, Any]:
    value = {**payload}
    path_key = "plan_path" if value["gate"] == "plan" else "diff_path"
    value["path"] = value.pop(path_key)
    return value


@dataclass(frozen=True)
class Gate:
    checkpoint: str
    payload: dict[str, Any]
    answer: dict[str, Any] | None
    submitted: bool

    def verify(self, gate: str | None, digest: str | None) -> None:
        if self.payload["gate"] != gate or self.payload["digest"] != digest:
            raise _invalid("stale_digest", "Decision disagrees with checkpoint gate")
        # A display path may be masked or stale. Hash the artifact from the
        # exact interrupt that will consume the decision.
        path = Path(self.payload["plan_path" if gate == "plan" else "diff_path"])
        try:
            actual = sha256_file(path)
        except OSError:
            raise _invalid("stale_digest", "Gate artifact is unavailable") from None
        if gate == "delivery":
            actual = grounding_digest({"diff_sha256": actual, "grounding": self.payload["grounding"],
                                       "risk_flags": self.payload["risk_flags"]})
        if actual != digest:
            raise _invalid("stale_digest", "Gate artifact changed")

    def record(self, directory: Path, answer: dict[str, Any]) -> None:
        # The owner serializes decisions. Only the exact interrupt checkpoint
        # can consume this answer, even if a later plan has the same digest.
        if self.answer is not None:
            raise _invalid("not_waiting", "Decision already recorded")
        _store(directory, "answer", {"checkpoint": self.checkpoint, "gate": self.payload["gate"], "value": answer})


@dataclass(frozen=True)
class Submission:
    gate: Gate
    answer: dict[str, Any]

    def command(self, directory: Path) -> Command[Any] | None:
        if self.gate.answer is None:
            self.gate.record(directory, self.answer)
        return None if self.gate.submitted else Command(resume=self.answer)


def open_gate(saver: SqliteSaver, directory: Path) -> Gate | None:
    saved = saver.get_tuple({"configurable": {"thread_id": directory.name}})
    if not saved:
        return None
    privacy.restore(saved.checkpoint["channel_values"])
    writes = saved.pending_writes or []
    interrupts = [i.value for _, channel, value in writes if channel == "__interrupt__" for i in value]
    if not interrupts:
        return None
    if len(interrupts) != 1 or interrupts[0].get("gate") not in {"plan", "delivery"}:
        raise _invalid("unknown_gate", "Expected one approval checkpoint")
    payload = interrupts[0]
    checkpoint = saved.checkpoint["id"]
    row = _read(directory, "answer")
    answer = None
    if row and row["checkpoint"] == checkpoint:
        if row["gate"] != payload["gate"]:
            raise _invalid("stale_digest", "Decision disagrees with checkpoint gate")
        answer = row["value"]
    # LangGraph writes the command's value, then the node's list of consumed
    # values. Either is durable. Never submit the same command a second time.
    submitted = False
    for _, channel, value in writes:
        if channel != "__resume__":
            continue
        value = value[0] if isinstance(value, list) and len(value) == 1 else value
        if not isinstance(value, dict) or (answer is not None and answer != value):
            raise _invalid("stale_digest", "Conflicting saved decisions")
        submitted = True
        answer = value
    if answer is not None and (answer.get("digest") != payload["digest"] or answer.get("decision") not in {"approve", "reject"}):
        raise _invalid("stale_digest", "Invalid saved decision")
    return Gate(checkpoint, payload, answer, submitted)
