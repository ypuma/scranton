"""Source delivery: stable inputs, file-specific intent, terminal receipts and guarded undo."""
import hashlib
import json
import os
import secrets
import stat
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Never

from ..errors import EngineError, FailureClass, RunCancelled
from ..models import StrictModel
from .fs import PathPolicy, file_mode, rename_exclusive, sha256_file, write_bytes_atomic
from .git import Change

type Stamp = list[int] | None
type Writer = Callable[..., None]


class SourceApplyResult(StrictModel):
    applied: list[str]
    conflicts: list[dict[str, str]]
    rolled_back: bool


@dataclass(frozen=True)
class ApprovedFiles:
    key: str
    changes: Mapping[str, Change]


def _commit_key(key: str, identity: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps([key, identity], sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def completed(journal: Path, key: str) -> SourceApplyResult | None:
    """A completed transaction needs neither a checkout nor a second source write."""
    if not journal.exists():
        return None
    saved = json.loads(journal.read_bytes())
    if not isinstance(saved, dict):
        raise _refuse()
    if saved.get("state") != "complete" or "commit_key" not in saved:
        return None  # Older journals verify the full identity in deliver().
    identity = saved.get("identity")
    if not isinstance(identity, dict) or saved["commit_key"] != _commit_key(key, identity):
        raise _refuse()
    return SourceApplyResult(applied=list(identity["files"]), conflicts=[], rolled_back=False)


class _Changed(OSError):
    """The target no longer matches the version we are authorized to replace."""


class _Preserved(_Changed):
    def __init__(self, path: Path):
        super().__init__(f"Concurrent edits. Also inspect the preserved sibling {path.name}.")


def _return_edit(retired: Path, target: Path, *, owned: bool) -> Never:
    # Never promote an unidentified sibling or replace a competing save.
    if owned:
        try:
            rename_exclusive(retired, target)
        except FileExistsError:
            pass
        else:
            raise _Changed
    raise _Preserved(retired)


def _stamp(path: Path) -> Stamp:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise _Changed("Not a regular file")
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_mode, info.st_ctime_ns]


def _published(stamp: Stamp) -> Stamp:
    # Installing a staged inode can change ctime.
    return stamp[:-1] if stamp else None


def _check(path: Path, expected: Stamp) -> None:
    if _stamp(path) != expected:
        raise _Changed("Source changed during delivery")


def _guard(path: Path, version: Stamp, digest: str | None) -> None:
    # A same-size edit during staging can share every timestamp with the original.
    _check(path, version)
    if version is not None:
        if sha256_file(path) != digest:
            raise _Changed("Source changed during delivery")
        _check(path, version)


def _digest(data: bytes | None) -> str | None:
    return hashlib.sha256(data).hexdigest() if data is not None else None


def _inspect(path: Path) -> tuple[str | None, Stamp]:
    stamp = _stamp(path)
    if stamp is None:
        return None, None
    digest = sha256_file(path)
    _check(path, stamp)
    return digest, stamp


def _refuse() -> EngineError:
    return EngineError(FailureClass.SECURITY, "journal_mismatch", "Apply journal does not match delivery")


def _conflict(rel: str, reason: str) -> dict[str, str]:
    return {"path": rel, "reason": reason}


@dataclass
class _Journal:
    path: Path
    record: dict[str, Any]
    intents: dict[str, Stamp]
    device: int
    # A missing destination may be retried only with its unconsumed rename source.
    creations: dict[str, Stamp] = field(default_factory=dict)
    torn: bool = False

    def durable(self, version: Stamp) -> Stamp:
        # A remounted project volume can have a different device number.
        if version and version[0] == self.device:
            return [self.record["device"], *version[1:]]
        return version

    @property
    def entries(self) -> Path:
        return self.path.with_suffix(".intents")

    def save(self, state: str) -> None:
        row = {**self.record, "state": state}
        write_bytes_atomic(self.path, json.dumps(row, sort_keys=True, separators=(",", ":")).encode())
        self.record = row

    def recover(self) -> None:
        files = self.record["identity"]["files"]
        if "token" not in self.record:
            # A pre-intent journal cannot distinguish a pending creation from
            # an editor's deletion. Terminal receipts need no replay.
            if any(row["action"] != "M" for row in files.values()):
                raise _refuse()
            return
        # The owner lock excludes a concurrent writer. A torn last row
        # precedes its rename or cleanup and can safely be retried.
        with self.entries.open("r+b") as stream:
            for line in iter(stream.readline, b""):
                if not line.endswith(b"\n"):
                    stream.truncate(stream.tell() - len(line))
                    break
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    raise _refuse() from None
                if not isinstance(row, list) or len(row) not in (3, 4):
                    raise _refuse()
                token, rel, version, *method = row
                if token != self.record["token"] or not isinstance(rel, str) or rel not in files:
                    raise _refuse()
                if method and method[0] not in ("rename", "link", "removed"):
                    raise _refuse()
                self.remember(rel, version, *method)

    def remember(self, rel: str, version: Stamp | str, method: str | None = None) -> None:
        action = self.record["identity"]["files"][rel]["action"]
        if version is None:
            if action != "D" or method not in (None, "removed"):
                raise _refuse()
            # A legacy delete *intent* alone cannot prove who removed the file.
            if method == "removed":
                self.intents[rel] = None
            return
        if method == "removed" or method is not None and action == "M":
            raise _refuse()
        restoring = action == "D"
        if restoring and (method is None or rel not in self.intents):
            raise _refuse()
        if isinstance(version, str):
            if version != "retry" or action != "A" and not restoring:
                raise _refuse()
            if method == "rename" and self.creations.get(rel) is not None:
                self.creations.pop(rel)
            elif method is None:
                self.creations[rel] = None  # Legacy retry used ctime alone.
            else:
                raise _refuse()
            if not restoring:
                self.intents.pop(rel, None)
            return
        if not isinstance(version, list) or len(version) != 6 or not all(type(v) is int for v in version):
            raise _refuse()
        if action == "A" or restoring:
            # A link (including legacy intents) may already have been
            # published and removed in a single filesystem clock tick.
            self.creations[rel] = version if method == "rename" else None
        if not restoring:  # Keep the deletion receipt during rollback.
            self.intents[rel] = version

    def append(self, rel: str, version: Stamp | str, method: str | None = None) -> None:
        if self.torn:
            raise OSError("Recovery required after a partial delivery intent")
        row = [self.record["token"], rel, version]
        if method is not None:
            row.append(method)
        data = json.dumps(row, separators=(",", ":")).encode() + b"\n"
        with self.entries.open("ab", buffering=0) as stream:
            start = stream.seek(0, os.SEEK_END)
            try:
                if stream.write(data) != len(data):
                    raise OSError("Incomplete delivery intent")
                os.fsync(stream.fileno())
            except OSError:
                # The same process can append undo records before recovery
                # gets a chance to discard a torn last line.
                self.torn = True
                os.ftruncate(stream.fileno(), start)
                self.torn = False
                raise
        self.remember(rel, version, method)

    def intend(self, rel: str, temporary: Path | None, method: str | None = None) -> None:
        if "token" not in self.record:
            return
        version = self.durable(_stamp(temporary)) if temporary else None
        if method is None and rel in self.intents and self.intents[rel] == version:
            return
        if method == "rename" and version is not None and self.creations.get(rel) == version:
            return  # Windows can retry a sharing violation on this same inode.
        self.append(rel, version, method)

    def original(self, rel: str, version: Stamp) -> bool:
        return "token" not in self.record or self.record["originals"][rel] == self.durable(version)

    def installed(self, rel: str, version: Stamp) -> bool:
        return "token" not in self.record or rel in self.intents and _published(self.intents[rel]) == _published(self.durable(version))

    def sibling(self, rel: str, phase: str) -> str:
        key = self.record["token"] + "/" + phase + "/" + rel
        return ".pipeline-" + hashlib.sha256(key.encode()).hexdigest()[:32]

    def temporary(self, rel: str, target: Path, data: bytes | None, *, undo: bool = False,
                  installing: bool = False) -> str | None:
        if "token" not in self.record or data is None:
            return None
        name = self.sibling(rel, "undo" if undo else "apply")
        # A hard exit can leave the private sibling behind before or after
        # publication. Only reclaim our reserved name and exact staged prefix.
        path = target.with_name(name)
        stamp = _stamp(path)
        current = _stamp(target)
        missing = (installing or undo) and current is None
        if stamp is not None:
            # During link fallback a concurrent save can change both names.
            linked = current is not None and current[:2] == stamp[:2]
            if not linked and (stamp[2] > len(data) or path.read_bytes() != data[:stamp[2]]):
                raise _Preserved(path)
            if missing and self.creations.get(rel) == self.durable(stamp):
                # A second crash after cleanup must still be retryable.
                self.append(rel, "retry", "rename")
            _check(path, stamp)
            path.unlink()
        if missing and rel in self.creations:
            raise _Changed("New file was removed during delivery")
        return name


def _prepare(path: Path, identity: dict[str, Any], policy: PathPolicy, backups: Path,
             manifest: Mapping[str, Mapping[str, Any]], approved: ApprovedFiles | None) -> _Journal | SourceApplyResult:
    conflicts = []
    versions: dict[str, Stamp] = {}
    modes: dict[str, int | None] = {}
    # Back up the exact bytes validated against the manifest. The final
    # guard checks the live file again after staging and intent fsync.
    for rel, row in identity["files"].items():
        target = policy.writable(rel)
        try:
            stamp = versions[rel] = _stamp(target)
            if (stamp is None) != (row["before"] is None):
                raise _Changed
            if stamp is None:
                modes[rel] = None
                continue
            if stamp[2] != manifest[rel].get("size", stamp[2]):
                raise _Changed
            with target.open("rb") as stream:
                data = stream.read(stamp[2] + 1)
            _check(target, stamp)
            if (_digest(data) != row["before"]
                    or approved is not None and not Change.matches(approved.changes[rel].before, data)):
                raise _Changed
            modes[rel] = None if os.name == "nt" else stamp[4] & 0o777
            write_bytes_atomic(backups / rel, data, mode=modes[rel])
        except (_Changed, NotADirectoryError, FileNotFoundError):
            conflicts.append(_conflict(rel, "Source changed since snapshot"))
    if conflicts:
        return SourceApplyResult(applied=[], conflicts=conflicts, rolled_back=False)
    device = policy.root.stat().st_dev
    journal = _Journal(path, {"identity": identity, "token": secrets.token_hex(16), "device": device,
                              "originals": versions, "modes": modes, "done": []}, {}, device)
    write_bytes_atomic(journal.entries, b"")
    journal.save("prepared")
    return journal


@dataclass(frozen=True)
class _Target:
    path: Path
    digest: str
    cached: bytes | None

    def read(self) -> bytes:
        if self.cached is not None:
            return self.cached
        data = self.path.read_bytes()
        if _digest(data) != self.digest:
            raise OSError("Delivery input changed")
        return data


@dataclass
class _Delivery:
    journal: _Journal
    policy: PathPolicy
    targets: dict[str, _Target | None]
    modes: dict[str, int | None]
    backups: Path
    write: Writer
    cancelled: Callable[[], bool] | None
    recovering: bool
    approval_key: str | None

    def stop(self) -> None:
        if self.cancelled and self.cancelled():
            raise RunCancelled

    def retire(self, rel: str, target: Path, digest: str, *, move: bool = False) -> None:
        # The prepared journal reserves this private name. A disappearing
        # target is never a receipt. Keep the original until the receipt syncs.
        retired = target.with_name(self.journal.sibling(rel, "retire"))
        if move:
            try:
                rename_exclusive(target, retired)
            except FileNotFoundError:
                raise _Changed from None
        try:
            stamp = _stamp(retired)
        except _Changed:
            _return_edit(retired, target, owned=move)
        if stamp is None:
            if move:
                raise _Changed
            return
        original = self.journal.record["originals"][rel]
        durable = self.journal.durable(stamp)
        if (_published(durable) != _published(original)
                or sha256_file(retired) != digest):
            _return_edit(retired, target, owned=move or durable is not None and durable[:2] == original[:2])
        if rel not in self.journal.intents:
            self.journal.append(rel, None, "removed")
        _guard(retired, stamp, digest)
        retired.unlink()

    def install(self, rel: str, row: dict[str, Any]) -> None:
        self.stop()
        target = self.policy.writable(rel)
        content = self.targets[rel]
        data = content.read() if content else None
        temporary = self.journal.temporary(rel, target, data, installing=True)
        if self.recovering:
            if data is None:
                self.retire(rel, target, row["before"])
            current, version = _inspect(target)
            if current == row["after"] and self.journal.installed(rel, version):
                return
            if current != row["before"] or data is None and rel in self.journal.intents:
                raise _Changed
        else:
            version = _stamp(target)
        if not self.journal.original(rel, version):
            raise _Changed

        def guard(staged: Path | None, method: str = "rename") -> None:
            if staged is not None:
                self.journal.intend(rel, staged, method if version is None else None)
            self.stop()
            _guard(self.policy.writable(rel), version, row["before"])

        if data is None:
            guard(None)
            self.retire(rel, target, row["before"], move=True)
        else:
            mode = self.modes[rel] if row["action"] == "A" else self.journal.record.get("modes", {}).get(rel)
            self.write(target, data, mode=mode, temporary=temporary, before_replace=guard,
                       exclusive=version is None, before_link=lambda staged: guard(staged, "link"))

    def rollback(self) -> SourceApplyResult:
        record = self.journal.record
        conflicts = list(record.get("conflicts", []))
        pending = False
        for rel, row in reversed(list(record["identity"]["files"].items())):
            try:
                self.restore(rel, row)
            except _Preserved as exc:
                conflicts = [item for item in conflicts if item["path"] != rel]
                conflicts.append(_conflict(rel, str(exc)))
            except (_Changed, EngineError, FileExistsError):
                if not any(item["path"] == rel for item in conflicts):
                    conflicts.append(_conflict(rel, "Source changed during delivery. Preserved the current file."))
            except OSError:
                # Restore the other files even when one is temporarily locked.
                pending = True
        if pending:
            raise OSError("Delivery rollback is incomplete")
        record["conflicts"] = conflicts
        self.journal.save("rolled_back")
        return SourceApplyResult(applied=[], conflicts=conflicts, rolled_back=True)

    def restore(self, rel: str, row: dict[str, Any]) -> None:
        target = self.policy.writable(rel)
        content = self.targets[rel]
        if content is None:
            self.retire(rel, target, row["before"])
        else:
            self.journal.temporary(rel, target, content.read())
        backup = self.backups / rel
        data = backup.read_bytes() if row["before"] is not None else None
        if _digest(data) != row["before"]:
            raise OSError("Backup changed")
        temporary = self.journal.temporary(rel, target, data, undo=True)
        current, version = _inspect(target)
        if current == row["before"]:
            return
        if current != row["after"] or not self.journal.installed(rel, version):
            raise _Changed

        def guard(staged: Path | None, method: str = "rename") -> None:
            if version is None:
                self.journal.intend(rel, staged, method)
            _guard(self.policy.writable(rel), version, row["after"])

        if data is None:
            guard(None)
            target.unlink()
        else:
            mode = self.journal.record.get("modes", {}).get(rel, file_mode(backup))
            self.write(target, data, mode=mode, temporary=temporary, before_replace=guard,
                       exclusive=version is None, before_link=lambda staged: guard(staged, "link"))

    def run(self) -> SourceApplyResult:
        record = self.journal.record
        rows = record["identity"]["files"]
        for rel, row in rows.items():
            backup = self.backups / rel
            if row["before"] is not None and (not backup.is_file() or sha256_file(backup) != row["before"]):
                raise EngineError(FailureClass.INFRASTRUCTURE, "backup_invalid", "Delivery backup is missing or changed")
        if record["state"] == "rolling_back":
            return self.rollback()
        rel = ""
        try:
            for rel in self.targets:
                self.install(rel, rows[rel])
            # An earlier file may have been edited while a later one was being written.
            for rel in self.targets:
                digest, version = _inspect(self.policy.writable(rel))
                if digest != rows[rel]["after"] or not self.journal.installed(rel, version):
                    raise _Changed
            self.stop()
            if self.approval_key:
                record["commit_key"] = _commit_key(self.approval_key, record["identity"])
            self.journal.save("complete")
        except (OSError, EngineError, RunCancelled) as exc:
            if isinstance(exc, RunCancelled):
                record["conflicts"] = []
            elif isinstance(exc, (_Changed, EngineError, FileExistsError)):
                record["conflicts"] = [_conflict(rel, "Source changed during delivery")]
            else:
                record["conflicts"] = [_conflict(rel, "I/O failure during delivery")]
            self.journal.save("rolling_back")
            return self.rollback()
        return SourceApplyResult(applied=list(self.targets), conflicts=[], rolled_back=False)


def deliver(workspace: Path, source: Path, changes: Sequence[tuple[str, str]],
            manifest: Mapping[str, Mapping[str, Any]], backup_dir: Path, journal_path: Path,
            policy: PathPolicy, *, write: Writer, cancelled: Callable[[], bool] | None,
            approved: ApprovedFiles | None = None) -> SourceApplyResult:
    if policy.root != source.resolve():
        raise EngineError(FailureClass.SECURITY, "source_policy_mismatch", "Source policy root differs")
    for destination in (backup_dir, journal_path, journal_path.with_suffix(".intents")):
        if destination.resolve().is_relative_to(policy.root):
            raise EngineError(FailureClass.SECURITY, "source_metadata", "Delivery metadata must be outside source")
    # Retain small changes. For a larger patch, verify each immutable
    # input again at use without keeping the whole patch in RAM.
    cache_left = 4 * 1024 * 1024
    targets: dict[str, _Target | None] = {}
    modes: dict[str, int | None] = {}
    rows: dict[str, dict[str, Any]] = {}
    workspace_policy = PathPolicy(workspace, policy.protected, policy.write_protected)
    for action, rel in changes:
        policy.normalize(rel)
        if action not in ("A", "M", "D") or rel in rows:
            raise EngineError(FailureClass.INVALID_INPUT, "invalid_changes", "Invalid change inventory")
        entry = approved.changes[rel] if approved is not None else None
        if entry and (entry.action != action or entry.path != rel):
            raise _refuse()
        after = None
        if action == "D":
            targets[rel] = None
        else:
            path = workspace_policy.writable(rel)
            payload = path.read_bytes()
            if entry and not Change.matches(entry.blob, payload):
                raise EngineError(FailureClass.SECURITY, "delivery_changed", "Delivery bytes differ from the approved commit")
            after = hashlib.sha256(payload).hexdigest()
            cache_left -= len(payload)
            targets[rel] = _Target(path, after, payload if cache_left >= 0 else None)
            del payload
            # A private Git checkout can widen permissions through umask.
            # New Pipeline files are private by default. Existing files retain
            # the source mode captured in _prepare.
            modes[rel] = (0o700 if entry.mode == "100755" else 0o600) if entry else file_mode(path)
        before = None if action == "A" else manifest.get(rel, {}).get("sha256")
        if action != "A" and not isinstance(before, str):
            return SourceApplyResult(applied=[], conflicts=[_conflict(rel, "Missing snapshot precondition")], rolled_back=False)
        rows[rel] = {"before": before, "after": after, "action": action}
    identity = {"source": str(policy.root), "files": rows}
    saved = None
    if journal_path.exists():
        saved = json.loads(journal_path.read_bytes())
        if not isinstance(saved, dict) or saved.get("identity") != identity:
            raise _refuse()
        match saved.get("state"):
            case "complete":
                # Once committed, the user owns subsequent edits and reverts.
                return SourceApplyResult(applied=list(targets), conflicts=[], rolled_back=False)
            case "rolled_back":
                if cancelled is not None:  # A graph replay must not start a second transaction.
                    return SourceApplyResult(applied=[], conflicts=saved.get("conflicts", []), rolled_back=True)
                saved = None
            case "prepared" | "rolling_back":
                pass
            case _:
                raise _refuse()
    if saved is not None:
        journal = _Journal(journal_path, saved, {}, policy.root.stat().st_dev)
        journal.recover()
    else:
        if cancelled and cancelled():
            raise RunCancelled
        prepared = _prepare(journal_path, identity, policy, backup_dir, manifest, approved)
        if isinstance(prepared, SourceApplyResult):
            return prepared
        journal = prepared
    return _Delivery(journal, policy, targets, modes, backup_dir, write, cancelled, saved is not None,
                     approved.key if approved else None).run()
