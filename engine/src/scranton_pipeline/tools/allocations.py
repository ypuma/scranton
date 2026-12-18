"""Ownership of disposable workspace roots, including auxiliary copies.

Each slot has a private receipt outside any checked-out tree. Caller-chosen
paths, names from a model and external marker files alone never prove ownership.
A random sibling is reserved in the receipt before the very first cleanup, so
a killed removal can finish even after the marker inside the tree disappeared.
"""
import ctypes
import hashlib
import json
import os
import re
import stat
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..errors import EngineError, FailureClass
from .fs import ALLOCATION_PREFIX, SANDBOX_MARKER, remove_tree, write_bytes_atomic
from .native_sandbox import NativeSandbox


def changed() -> EngineError:
    return EngineError(FailureClass.SECURITY, "workspace_changed", "Workspace no longer belongs to this run")


def _exists(path: Path) -> bool:
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False


def _restore_name(detached: Path, original: Path) -> None:
    """Return a swapped directory only if the original name is still free."""
    if os.name == "nt":
        try:
            detached.rename(original)  # Windows refuses existing targets.
        except OSError:
            pass
    elif sys.platform == "darwin":
        libc = ctypes.CDLL(None)
        # RENAME_EXCL. If another writer won, leave both entries untouched.
        libc.renamex_np(os.fsencode(detached), os.fsencode(original), 0x04)
    elif sys.platform.startswith("linux"):
        move = getattr(ctypes.CDLL(None), "renameat2", None)
        if move is not None:
            move(-100, os.fsencode(detached), -100, os.fsencode(original), 1)  # AT_FDCWD, RENAME_NOREPLACE


def _identity(path: Path, *, directory: bool = False) -> dict[str, str]:
    info = path.lstat()
    result = {"dev": str(info.st_dev), "ino": str(info.st_ino)}
    if directory:
        if not stat.S_ISDIR(info.st_mode) or path.is_junction():
            raise changed()
    else:
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4096:
            raise changed()
        result["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


@dataclass(frozen=True)
class Allocation:
    run_dir: Path
    workspace: Path
    slot: str

    def __post_init__(self) -> None:
        if not re.fullmatch(r"main|probe|l[0-9]+-[0-9]+", self.slot):
            raise changed()

    @property
    def receipt(self) -> Path:
        return self.run_dir / "allocations" / (self.slot + ".json")

    @property
    def proof(self) -> Path:
        return self.workspace.with_name(f"{ALLOCATION_PREFIX}{self.workspace.name}.json")

    def _read(self) -> dict[str, Any]:
        try:
            info = self.receipt.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 16384:
                raise changed()
            data: dict[str, Any] = json.loads(self.receipt.read_bytes())
            if (data["schema"] != 1 or data["run"] != self.run_dir.name or data["slot"] != self.slot
                    or data["path"] != str(self.workspace) or not re.fullmatch("[a-f0-9]{32}", data["nonce"])):
                raise changed()
            return data
        except (OSError, KeyError, TypeError, ValueError):
            raise changed() from None

    def available(self) -> bool:
        return not any(_exists(path) for path in (self.workspace, self.proof, self.receipt))

    def allocate(self, box: Any) -> None:
        """Always allocate exclusively. A crash before publication grants no deletion rights."""
        native = isinstance(box, NativeSandbox)
        if not self.available():
            raise changed()
        if native:
            if box.workspace != self.workspace:
                raise changed()
            box.allocate()
        else:
            self.workspace.mkdir(parents=True, mode=0o700)
            with (self.workspace / SANDBOX_MARKER).open("xb") as stream:
                stream.write(os.urandom(16))
        data = {"schema": 1, "run": self.run_dir.name, "slot": self.slot, "path": str(self.workspace),
                "nonce": uuid.uuid4().hex, "root": _identity(self.workspace, directory=True),
                "marker": _identity(self.workspace / SANDBOX_MARKER),
                "proof": _identity(self.proof) if native and _exists(self.proof) else None}
        write_bytes_atomic(self.receipt, json.dumps(data).encode())

    def verify(self) -> dict[str, Any]:
        data = self._read()
        try:
            if (data.get("root") != _identity(self.workspace, directory=True)
                    or data.get("marker") != _identity(self.workspace / SANDBOX_MARKER)
                    or data.get("proof") is not None and data["proof"] != _identity(self.proof)):
                raise changed()
        except OSError:
            raise changed() from None
        return data

    def remove(self) -> None:
        """Claim a verified root before recursive removal. Never follow a changed name."""
        if not _exists(self.receipt):
            if _exists(self.workspace):
                raise changed()
            return
        data = self._read()
        detached = self.workspace.with_name(".scranton-removed-" + data["nonce"])
        if not _exists(detached) and _exists(self.workspace):
            if self.verify() != data:
                raise changed()
            self.workspace.rename(detached)
            try:
                if _identity(detached, directory=True) != data.get("root"):
                    raise changed()
            except (EngineError, OSError):
                _restore_name(detached, self.workspace)
                raise changed() from None
        if _exists(detached):
            if _identity(detached, directory=True) != data.get("root"):
                raise changed()
            remove_tree(detached)
        if _exists(self.workspace):
            raise changed()
        if data.get("proof") is not None and _exists(self.proof):
            if _identity(self.proof) != data["proof"]:
                raise changed()
            self.proof.unlink()
        self.receipt.unlink()
