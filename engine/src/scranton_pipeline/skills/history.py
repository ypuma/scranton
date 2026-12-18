"""Recover the history of a skill decision without replacing an append-only log.

A single pending file under the library lock remembers already-redacted bytes.
library.json is still the commit point for revisions. A rejection changes no
revision, so publishing its pair of appends commits the cooldown and its reason.
Readers can overlay either incomplete append without modifying the project.
"""
import hashlib
import json
import os
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from scranton_pipeline.errors import EngineError, FailureClass
from scranton_pipeline.tools.fs import write_bytes_atomic

PENDING = ".history-pending.json"
JOURNAL = "journal.jsonl"
REJECTED = "rejected.jsonl"
Row = dict[str, Any]


def _conflict() -> EngineError:
    return EngineError(FailureClass.INFRASTRUCTURE, "skill_history_conflict",
                       "Skill history and its recovery record disagree. Check the library before editing.")


class Addition(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    offset: int = Field(ge=0)
    payload: str = Field(min_length=1)

    @classmethod
    def plan(cls, path: Path, rows: list[Row]) -> "Addition":
        offset, prefix = 0, ""
        try:
            with path.open("rb") as stream:
                offset = stream.seek(0, os.SEEK_END)
                if offset:
                    stream.seek(-1, os.SEEK_END)
                    if stream.read(1) != b"\n":
                        prefix = "\n"
        except FileNotFoundError:
            pass
        lines = (json.dumps(row, ensure_ascii=True, separators=(",", ":")) + "\n" for row in rows)
        return cls(offset=offset, payload=prefix + "".join(lines))

    def missing(self, path: Path) -> bytes:
        # Only accept a byte prefix at the original offset. Never truncate a
        # concurrent editor's changes or deduplicate two legitimate equal rows.
        data = self.payload.encode()
        try:
            with path.open("rb") as stream:
                if stream.seek(0, os.SEEK_END) < self.offset:
                    raise _conflict()
                stream.seek(self.offset)
                tail = stream.read(len(data))  # A legacy writer may have appended after a complete batch.
        except FileNotFoundError:
            if self.offset:
                raise _conflict() from None
            tail = b""
        if not data.startswith(tail):
            raise _conflict()
        return data[len(tail):]

    def finish(self, path: Path) -> None:
        rest = memoryview(self.missing(path))
        # Also flush when a previous process wrote everything but died before fsync.
        with path.open("ab", buffering=0) as stream:
            while rest:
                written = stream.write(rest)
                if not written:
                    raise OSError("Short write to skill history")
                rest = rest[written:]
            os.fsync(stream.fileno())


class Pending(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    version: Literal[1] = 1
    revision: int = Field(ge=0)
    digest: str | None = Field(pattern=r"^[a-f0-9]{64}$")
    journal: Addition
    rejected: Addition | None

    def committed(self, root: Path) -> bool:
        if self.digest is None:
            return True
        try:
            data = (root / "library.json").read_bytes()
        except FileNotFoundError:
            return False
        if hashlib.sha256(data).hexdigest() == self.digest:
            return True
        try:
            revision = json.loads(data)["revision"]
            if type(revision) is int:
                if revision < self.revision:
                    return False
                # A legacy writer can refresh evidence or advance the library
                # without retiring our marker. It would have replaced our
                # snapshot if it had reused this uncommitted revision number.
                snapshot = root / "revisions" / f"{self.revision}.json"
                if snapshot.is_file() and hashlib.sha256(snapshot.read_bytes()).hexdigest() == self.digest:
                    return True
        except (ValueError, KeyError, TypeError):
            pass
        raise _conflict()

    def finish(self, root: Path) -> None:
        if self.rejected:
            self.rejected.finish(root / REJECTED)
        self.journal.finish(root / JOURNAL)
        _remove(root)


def _remove(root: Path) -> None:
    for attempt in range(41):
        try:
            (root / PENDING).unlink()
            return
        except PermissionError as exc:
            # Windows readers may briefly omit delete sharing.
            if getattr(exc, "winerror", None) not in {5, 32, 33} or attempt == 40:
                raise
            time.sleep(0.05)


def _pending(root: Path) -> Pending | None:
    try:
        tx = Pending.model_validate_json((root / PENDING).read_bytes())
    except FileNotFoundError:
        return None
    except ValidationError:
        raise _conflict() from None
    if (tx.digest is None) != (tx.rejected is not None):
        raise _conflict()
    return tx


def recover(root: Path) -> None:
    """Every writer under the library lock settles its predecessor first."""
    try:
        if tx := _pending(root):
            if tx.committed(root):
                tx.finish(root)
            else:
                _remove(root)
    except OSError as exc:
        raise EngineError(FailureClass.INFRASTRUCTURE, "skill_history_pending",
                          "Could not finish saving the previous skill history. Check access and disk space.") from exc


def pending_revision(root: Path, revision: int) -> bool:
    try:
        tx = _pending(root)
        return bool(tx and tx.digest and tx.revision == revision)
    except (OSError, EngineError):
        return True  # Never report a failure for an edit that already committed.


def _replace(path: Path, data: bytes) -> None:
    try:
        write_bytes_atomic(path, data, mode=0o600 if path.name == PENDING else None)
    except OSError:
        # An error during cleanup can follow a successful rename.
        if not path.is_file() or path.read_bytes() != data:
            raise


def commit(root: Path, revision: int, rows: list[Row], *, library: bytes | None = None,
           rejection: Row | None = None) -> None:
    """Called under the writer lock with redacted rows and one kind of decision."""
    if (library is None) == (rejection is None):
        raise ValueError("Expected one skill revision or rejection")
    tx = Pending(revision=revision, digest=hashlib.sha256(library).hexdigest() if library is not None else None,
                 journal=Addition.plan(root / JOURNAL, rows),
                 rejected=Addition.plan(root / REJECTED, [rejection]) if rejection is not None else None)
    _replace(root / PENDING, tx.model_dump_json().encode())
    if library is not None:
        _replace(root / "library.json", library)
    try:
        tx.finish(root)
    except (OSError, EngineError):
        # The decision is committed. The reader and the next writer have the
        # complete payload, even with no disk space left for another byte.
        pass


def _backwards(path: Path, end: int, suffix: bytes) -> Iterator[bytes]:
    """Read only enough blocks to answer a bounded history query."""
    if suffix:
        yield suffix
    if not end:
        return
    with path.open("rb") as stream:
        while end:
            start = max(0, end - 16384)
            stream.seek(start)
            yield stream.read(end - start)
            end = start


def _lines(path: Path, end: int, suffix: bytes) -> Iterator[bytes]:
    parts: list[bytes] = []
    for block in _backwards(path, end, suffix):
        lines = block.split(b"\n")
        if len(lines) > 1:
            yield lines[-1] + b"".join(reversed(parts))
            parts.clear()
            yield from reversed(lines[1:-1])
        parts.append(lines[0])
    if parts:
        yield b"".join(reversed(parts))


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def _boundary(root: Path, path: Path, rejected: bool) -> tuple[int, bytes]:
    """Pin one complete prefix before reading. Later appends cannot invalidate it."""
    for attempt in range(12):
        size = _size(path)
        tx = _pending(root)
        addition = (tx.rejected if rejected else tx.journal) if tx else None
        if tx and addition:
            try:
                if not tx.committed(root):
                    return addition.offset, b""
                if addition.missing(path):
                    return addition.offset, addition.payload.encode()
                return max(size, addition.offset + len(addition.payload.encode())), b""
            except (EngineError, OSError):
                if _pending(root) == tx:
                    raise
        # A writer could have completed between stat and observing no marker.
        # Compare lengths here, never after parsing a potentially long file.
        elif size == _size(path):
            return size, b""
        if attempt:
            time.sleep(0.001)
    raise EngineError(FailureClass.INFRASTRUCTURE, "skill_history_busy",
                      "Skill history changed during the read. Refresh and try again.")


def entries(root: Path, *, rejected: bool = False, limit: int | None = None,
            after_revision: int | None = None) -> list[Row]:
    """Read-only, including on an absent library. Never mix two snapshots."""
    path = root / (REJECTED if rejected else JOURNAL)
    end, suffix = _boundary(root, path, rejected)
    rows: list[Row] = []
    decode = json.JSONDecoder().decode
    for line in _lines(path, end, suffix):
        if line:
            try:
                row = decode(line.decode())
            except ValueError:
                # Match iter_rows on older encodings and damaged records.
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
            if isinstance(row, dict):
                if after_revision is not None and type(row.get("revision")) is int and row["revision"] <= after_revision:
                    break
                rows.append(row)
                if limit and len(rows) == limit:
                    break
    rows.reverse()
    return rows
