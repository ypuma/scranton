"""Prevalidated byte edits and journaled source delivery."""
import ast
import json
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..config import Limits
from ..errors import EngineError, FailureClass
from ..models import FileEdit
from .delivery import ApprovedFiles, SourceApplyResult, deliver
from .fs import (
    PathPolicy,
    detect_newline,
    file_mode,
    is_dependency_manifest,
    write_bytes_atomic,
)
from .workspace_lock import workspace_writer


@dataclass(frozen=True)
class ApplyOutcome:
    ok: bool
    changed: list[str]
    rejected: list[str]
    undeclared: list[str]


def _write(path: Path, data: bytes, mode: int | None) -> None:
    if mode is None:
        write_bytes_atomic(path, data)
    else:
        write_bytes_atomic(path, data, mode=mode)


def _newline(text: str, newline: str) -> bytes:
    return text.replace("\r\n", "\n").replace("\n", newline).encode("utf-8")


def validate_and_apply(edits: Sequence[FileEdit], *, workspace: Path, policy: PathPolicy, declared: Collection[str],
                       scope: str, undeclared_budget: int, limits: Limits,
                       deviations: Collection[str] = ()) -> ApplyOutcome:
    proposed: dict[str, bytes | None] = {}
    originals: dict[str, bytes | None] = {}
    original_modes: dict[str, int | None] = {}
    rejected: list[str] = []
    undeclared: list[str] = []
    seen: set[str] = set()
    declared_keys = {str(policy.resolve(p)).casefold() for p in declared}
    for edit in edits:
        rel = policy.normalize(edit.path)
        path = policy.writable(rel)
        key = str(path).casefold()
        if key in seen:
            rejected.append(f"{rel}: duplicate target")
            continue
        seen.add(key)
        if key not in declared_keys:
            undeclared.append(rel)
            if scope == "strict" or is_dependency_manifest(path):
                rejected.append(f"{rel}: not declared in approved plan")
        try:
            if path.exists() and not path.is_file():
                raise ValueError("target is not a regular file")
            if path.is_file() and path.stat().st_size > limits.max_file_bytes:
                raise ValueError("file too large")
            old = path.read_bytes() if path.exists() else None
            originals[rel] = old
            original_modes[rel] = file_mode(path)
            if old is not None and len(old) > limits.max_file_bytes:
                raise ValueError("file too large")
            if edit.action == "create":
                if old is not None:
                    raise ValueError("create target exists")
                new = (edit.content or "").encode("utf-8")
            else:
                if old is None:
                    raise ValueError("target does not exist")
                if b"\0" in old:
                    raise ValueError("binary file")
                old.decode("utf-8")
                newline = detect_newline(old)
                if edit.action == "delete":
                    new = None
                elif edit.content is not None:
                    new = _newline(edit.content, newline)
                else:
                    new = old
                    for number, replacement in enumerate(edit.replacements, 1):
                        search = _newline(replacement.search, newline)
                        first = new.find(search)
                        if first < 0:
                            raise ValueError(f"replacement {number}: no match. Check the current text and whitespace")
                        second = new.find(search, first + 1)
                        if second >= 0:
                            left, right = (new.count(b"\n", 0, offset) + 1 for offset in (first, second))
                            raise ValueError(f"replacement {number}: matches at line {left} and line {right}. "
                                             "Include adjacent text to identify one occurrence")
                        new = new.replace(search, _newline(replacement.replace, newline), 1)
            if new == old:
                raise ValueError("no-op edit")
            if new is not None:
                if len(new) > limits.max_file_bytes:
                    raise ValueError("file too large")
                if b"[REDACTED]" in new and b"[REDACTED]" not in (old or b""):
                    raise ValueError("redaction marker introduced; use targeted replacements on unredacted code")
                text = new.decode("utf-8")
                if "\0" in text:
                    raise ValueError("binary content")
                if path.suffix.lower() == ".py":
                    ast.parse(text)
                if path.suffix.lower() == ".json":
                    json.loads(text)
            proposed[rel] = new
        except (OSError, ValueError, UnicodeError, SyntaxError) as exc:
            rejected.append(f"{rel}: {exc}")
    if undeclared and len({p.casefold() for p in (*deviations, *undeclared)}) > undeclared_budget:
        rejected.append("Undeclared file budget exceeded")
    if len(edits) > limits.max_changed_files:
        rejected.append("Changed file budget exceeded")
    if rejected:
        return ApplyOutcome(False, [], rejected, undeclared)
    try:
        for rel, data in proposed.items():
            target = policy.writable(rel)
            if data is None:
                target.unlink()
            else:
                write_bytes_atomic(target, data)
    except OSError as exc:
        for rel, data in originals.items():
            if data is None:
                (workspace / rel).unlink(missing_ok=True)
            else:
                _write(policy.writable(rel), data, original_modes[rel])
        raise EngineError(FailureClass.INFRASTRUCTURE, "edit_io_error", "Edits rolled back after I/O failure") from exc
    return ApplyOutcome(True, list(proposed), [], undeclared)


def apply_to_source(*, workspace: Path, source: Path, changes: Sequence[tuple[str, str]],
                    manifest: Mapping[str, Mapping[str, Any]], backup_dir: Path, journal_path: Path,
                    policy: PathPolicy, cancelled: Callable[[], bool] | None = None,
                    approved: ApprovedFiles | None = None) -> SourceApplyResult:
    # Recovery needs the lock even during cancellation, to undo our own partial writes.
    with workspace_writer(source, None if journal_path.exists() else cancelled):
        return deliver(workspace, source, changes, manifest, backup_dir, journal_path, policy,
                       write=write_bytes_atomic, cancelled=cancelled, approved=approved)
