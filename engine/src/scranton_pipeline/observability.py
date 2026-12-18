"""Durable, redacted lifecycle and usage records."""
import json
import logging
import math
import os
import sys
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .errors import EngineError, FailureClass, SuspendRequested
from .models import RunStatus, Usage
from .provider_limits import ProviderWaits
from .public_records import EVENT, USAGE_ROW, public_status, redact_record
from .tools._locking import file_lock
from .tools.fs import write_bytes_atomic
from .tools.secrets import Redactor


def iter_rows(path: Path) -> Iterator[dict[str, Any]]:
    try:
        stream = path.open("rb")
    except FileNotFoundError:
        return
    with stream:
        for line in stream:
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(row, dict):
                yield row


def _rows(path: Path) -> list[dict[str, Any]]:
    return list(iter_rows(path))


def _stamp(path: Path) -> tuple[int, ...]:
    try:
        info = path.stat()
    except FileNotFoundError:
        return ()
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _event_key(kind: str, data: dict[str, Any]) -> tuple[str, ...] | None:
    if kind in {"run_started", "run_finished", "skills_updated"}:
        return (kind,)
    if kind in {"wave_started", "wave_merged"} and isinstance(data.get("wave"), int):
        return (kind, str(data["wave"]))
    if kind in {"gate_waiting", "gate_decided"} and data.get("digest"):
        return (kind, str(data.get("gate")), str(data["digest"]), str(data.get("revision", 0)))
    return None


def _append(path: Path, row: dict[str, Any]) -> None:
    _append_rows(path, [row])


def _append_rows(path: Path, rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as stream:
        stream.seek(0, 2)
        size = stream.tell()
        if size:
            stream.seek(-1, 2)
            if stream.read(1) != b"\n":
                stream.write(b"\n")
        stream.writelines((json.dumps(row, ensure_ascii=True, separators=(",", ":")) + "\n").encode() for row in rows)
        stream.flush()
        os.fsync(stream.fileno())


class EventLog:
    def __init__(self, path: Path, run_id: str, redactor: Redactor) -> None:
        self.path = path
        self.run_id = run_id
        self.redactor = redactor
        self._sequence = 0
        self._recorded: dict[tuple[str, ...], int] = {}
        self._version: tuple[int, ...] | None = None

    def emit(self, type: str, *, node: str | None = None, **data: Any) -> int:
        with file_lock(self.path.with_suffix(".lock")):
            # One owner normally emits a whole run. Rebuild under lock after any outside write.
            if self._version != _stamp(self.path):
                self._sequence = 0
                self._recorded.clear()
                for old in iter_rows(self.path):
                    number, body = old.get("seq"), old.get("data")
                    if not isinstance(number, int) or isinstance(number, bool):
                        continue
                    self._sequence = max(self._sequence, number)
                    key = _event_key(str(old.get("type")), body if isinstance(body, dict) else {})
                    if key is not None:
                        self._recorded[key] = number
                self._version = _stamp(self.path)
            # Checkpoints can legitimately replay a notification. Events
            # never grant approval. Separate plan revisions can repeat a hash.
            key = _event_key(type, data)
            if key is not None and key in self._recorded:
                return self._recorded[key]
            seq = self._sequence + 1
            row = {"seq": seq, "ts": datetime.now(UTC).isoformat(), "run_id": self.run_id,
                   "type": type, "node": node, "data": data}
            _append(self.path, redact_record(row, self.redactor, EVENT))
            if key is not None:
                self._recorded[key] = seq
            self._sequence, self._version = seq, _stamp(self.path)
            return seq


class UsageLedger:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._changed = threading.Condition()
        self._waits = ProviderWaits()
        self._pending: dict[int, dict[str, Any]] = {}
        self._version: tuple[int, ...] | None = None
        self._cached: list[dict[str, Any]] = []
        self._encoded: list[bytes] | None = None

    @staticmethod
    def _line(row: dict[str, Any]) -> bytes:
        return (json.dumps(row, ensure_ascii=True) + "\n").encode()

    def _locked_rows(self) -> list[dict[str, Any]]:
        # Called under _changed then file_lock. A settled row and removal of
        # its reservation are one transition. Another owner may append or atomically
        # replace this file. Never publish an uncommitted in-memory change.
        version = _stamp(self.path)
        if version != self._version:
            self._cached = _rows(self.path)
            self._encoded = None
            self._version = version
        for slot, reservation in self._pending.items():
            if slot >= len(self._cached) or self._cached[slot] != reservation:
                raise EngineError(FailureClass.INFRASTRUCTURE, "usage_reservation_changed", "Usage reservation changed")
        return self._cached

    def record(self, *, role: str, model: str, input_tokens: int, output_tokens: int, ok: bool, duration_s: float) -> None:
        if min(input_tokens, output_tokens, duration_s) < 0:
            raise ValueError("Usage cannot be negative")
        with file_lock(self.path.with_suffix(".lock")):
            _append(self.path, redact_record({"role": role, "model": model, "input_tokens": input_tokens,
                "output_tokens": output_tokens, "ok": ok, "duration_s": duration_s}, Redactor(), USAGE_ROW))

    @staticmethod
    def charge(row: dict[str, Any]) -> int:
        return int(row["input_tokens"]) - int(row.get("cached_input_tokens", 0)) + int(row["output_tokens"])

    def reserve(self, *, role: str, model: str, scope: str, input_tokens: int, output_tokens: int,
                max_calls: int, max_tokens: int,
                check_wait: Callable[[], float | None] | None = None, retry_key: str = "",
                wait_limit_s: float = 600) -> tuple[int, int, int]:
        estimate = input_tokens + output_tokens
        with self._changed:
            while True:
                with file_lock(self.path.with_suffix(".lock")):
                    rows = self._locked_rows()
                    spent = sum(self.charge(row) for row in rows)
                    # A reservation left by a dead owner stays charged. Only this live run can settle its own.
                    pending = sum(self.charge(rows[i]) for i in self._pending) if check_wait else 0
                    if len(rows) >= max_calls or spent - pending >= max_tokens:
                        raise EngineError(FailureClass.LIMIT, "llm_budget_exhausted",
                                          f"Model budget exhausted ({len(rows)}/{max_calls} calls, "
                                          f"{spent - pending}/{max_tokens} uncached input + output tokens)")
                    delay = self._waits.remaining(rows, retry_key)
                    if not delay and (not pending or spent + estimate <= max_tokens):
                        role_cursor = sum(r.get("role") == role for r in rows)
                        scope_cursor = sum(r.get("role") == role and r.get("scope", "") == scope for r in rows)
                        reserved: dict[str, Any] = {"role": role, "model": model, "scope": scope,
                            "input_tokens": input_tokens, "output_tokens": output_tokens,
                            "ok": False, "duration_s": 0, "reserved": True, "estimated": True}
                        _append(self.path, reserved)
                        slot = len(rows)
                        rows.append(reserved)
                        if self._encoded is not None:
                            self._encoded.append(self._line(reserved))
                        self._version = _stamp(self.path)
                        self._pending[slot] = reserved
                        return slot, role_cursor, scope_cursor
                # A cap is not a forecast. Let an in-flight call settle before refusing another lane.
                # Never reserve tokens for a sleeping lane or hold a file lock while waiting.
                remaining = check_wait() if check_wait else None
                if delay and delay >= (wait_limit_s if remaining is None else remaining):
                    raise SuspendRequested(f"Provider wait ({math.ceil(delay)}s) exceeds remaining run time. Resume later.")
                self._changed.wait(timeout=min(0.1, delay) if delay else 0.1)
                if check_wait:
                    check_wait()

    def finish(self, reservation: int, *, input_tokens: int, output_tokens: int, ok: bool, duration_s: float,
               cached_input_tokens: int = 0, estimated: bool = False, reason: str = "",
               retry_key: str = "", retry_after_ms: int = 0) -> None:
        with self._changed:
            try:
                with file_lock(self.path.with_suffix(".lock")):
                    rows = self._locked_rows()
                    if reservation not in self._pending:
                        raise EngineError(FailureClass.INFRASTRUCTURE, "usage_reservation_changed", "Usage reservation changed")
                    rows = rows.copy()
                    rows[reservation] = rows[reservation].copy()
                    rows[reservation].update(input_tokens=input_tokens, output_tokens=output_tokens, ok=ok,
                                             duration_s=duration_s, reserved=False, estimated=estimated)
                    if reason:
                        rows[reservation]["reason"] = reason
                    if retry_key and retry_after_ms:
                        rows[reservation].update(self._waits.record(retry_key, retry_after_ms))
                    if cached_input_tokens:
                        rows[reservation]["cached_input_tokens"] = cached_input_tokens
                    # Keep atomic replacement and the public JSONL format. Only
                    # the newly settled row needs fresh serialization.
                    encoded = self._encoded.copy() if self._encoded is not None else list(map(self._line, rows))
                    encoded[reservation] = self._line(rows[reservation])
                    write_bytes_atomic(self.path, b"".join(encoded))
                    self._encoded = encoded
                    self._cached = rows
                    self._version = _stamp(self.path)
            finally:
                self._pending.pop(reservation, None)
                self._changed.notify_all()

    def snapshot(self) -> list[dict[str, Any]]:
        with self._changed, file_lock(self.path.with_suffix(".lock")):
            return [row.copy() for row in self._locked_rows()]

    def totals(self) -> Usage:
        return self.sum_usage(self.snapshot())

    @staticmethod
    def sum_usage(rows: list[dict[str, Any]]) -> Usage:
        return Usage(calls=len(rows), input_tokens=sum(int(r["input_tokens"]) for r in rows),
                     output_tokens=sum(int(r["output_tokens"]) for r in rows))

    def calls_for(self, role: str) -> int:
        with self._changed, file_lock(self.path.with_suffix(".lock")):
            return sum(row.get("role") == role for row in self._locked_rows())


def write_status(run_dir: Path, status: RunStatus) -> None:
    write_bytes_atomic(run_dir / "status.json", json.dumps(public_status(status), ensure_ascii=True).encode())


def read_status(run_dir: Path) -> RunStatus | None:
    path = run_dir / "status.json"
    return RunStatus.model_validate_json(path.read_bytes()) if path.exists() else None


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        text = record.getMessage()
        if record.exc_info:
            text += "\n" + self.formatException(record.exc_info)
        return json.dumps({"ts": datetime.now(UTC).isoformat(), "level": record.levelname,
                           "message": Redactor().redact(text)})


def configure_logging(level: str = "INFO") -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(_JsonFormatter())
    logging.basicConfig(level=level, handlers=[handler], force=True)
