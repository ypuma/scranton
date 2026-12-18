"""Remember matches across processes without saving credentials or alternate patches.

A reference names a byte range in an existing, digest-bound record. Only the
first occurrence of each literal is needed. The matching bytes never enter the
reference. Callers project the original artifact, not a second copy of it.
"""
import hashlib
import json
import stat
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .errors import EngineError, FailureClass
from .state import PipelineState
from .tools.fs import write_bytes_atomic
from .tools.secrets import Redactor

# Fields re-used in status, progress, reply or report after a process change.
_FIELDS = frozenset({"task", "source_dir", "instructions", "baseline", "plan_revisions",
                     "answer", "review", "checks", "steps_done", "failure", "delivery"})


def _encode(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode()


def _references(data: bytes, literals: tuple[str, ...], *, is_json: bool) -> dict[str, Any]:
    ranges = []
    for value in literals:
        key = _encode(value)[1:-1] if is_json else value.encode(errors="surrogateescape")
        at = data.find(key)
        if at >= 0:
            ranges.append([at, len(key)])
    if not ranges:
        return {}
    return {"sha256": hashlib.sha256(data).hexdigest(), "ranges": sorted(ranges)}


def _prior_ranges(marker: Path, digest: str, length: int, *, require_match: bool) -> set[tuple[int, int]] | None:
    try:
        info = marker.lstat()
    except FileNotFoundError:
        return None
    try:
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 65536:
            raise ValueError
        record = json.loads(marker.read_bytes())
        if record["sha256"] != digest:
            if require_match:
                raise ValueError
            return set()
        ranges = record["ranges"]
        if not isinstance(ranges, list) or len(ranges) > 1024:
            raise ValueError
        for start, size in ranges:
            if not (type(start) is int and type(size) is int and 0 <= start < start + size <= length):
                raise ValueError
        return {(start, size) for start, size in ranges}
    except (ValueError, KeyError, TypeError):
        raise EngineError(FailureClass.INVALID_INPUT, "invalid_mask_refs", "Saved filtering record changed") from None


def write_artifact(path: Path, data: bytes) -> None:
    """Publish masking instructions before any matching bytes become visible."""
    marker = path.with_name(path.name + ".masks")
    refs = _references(data, Redactor.literals(), is_json=path.suffix == ".json")
    # Sign-out, rotation and a kill between the two writes must not erase a
    # known match when publishing the very same content under either name.
    partial = path.name == "partial.diff"
    if refs or partial or marker.exists(follow_symlinks=False):
        digest = refs.get("sha256") or hashlib.sha256(data).hexdigest()
        previous = _prior_ranges(marker, digest, len(data), require_match=False)
        candidate = (_prior_ranges(path.with_name("candidate.diff.masks"), digest, len(data), require_match=True)
                     if partial else None)
        ranges = {(start, size) for start, size in refs.get("ranges", [])}
        ranges.update(previous or (), candidate or ())
        if ranges or previous is not None:
            write_bytes_atomic(marker, _encode({"sha256": digest, "ranges": sorted(ranges)}))
    write_bytes_atomic(path, data)


def capture(state: PipelineState, update: Mapping[str, Any]) -> PipelineState:
    """Commit references in the same graph checkpoint as the text they protect."""
    fields = _FIELDS.intersection(update)
    if not fields or not (known := Redactor.literals()):
        return {}
    previous = state.get("mask_refs", {})
    refs = previous.copy()
    for field in fields:
        value = update[field]
        if field == "steps_done":
            value = [*state.get("steps_done", []), *value]
        elif field == "failure":
            value = state.get("failure") or value
        matches = _references(_encode(value), known, is_json=True) if value else {}
        if matches:
            refs[field] = matches
        else:
            refs.pop(field, None)
    return {"mask_refs": refs} if refs != previous else {}


def restore(state: Mapping[str, Any]) -> None:
    """Restore filtering only. A reference never becomes a provider credential."""
    matches = []
    try:
        for field, marker in state.get("mask_refs", {}).items():
            if field not in _FIELDS:
                raise ValueError
            data = _encode(state[field])
            if hashlib.sha256(data).hexdigest() != marker["sha256"]:
                raise ValueError
            for at, size in marker["ranges"]:
                if not (0 <= at < at + size <= len(data)):
                    raise ValueError
                matches.append(json.loads(b'"' + data[at:at + size] + b'"'))
    except (KeyError, ValueError, TypeError, AttributeError):
        raise EngineError(FailureClass.INVALID_INPUT, "invalid_mask_refs", "Saved filtering record changed") from None
    if matches:
        Redactor(matches)
