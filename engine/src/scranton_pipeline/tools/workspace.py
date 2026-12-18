"""Private snapshots shared by parallel work, evaluation and counterfactual checks."""
import ctypes
import errno
import fnmatch
import hashlib
import os
import shutil
import stat
import sys
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..errors import EngineError, FailureClass
from .allocations import Allocation
from .fs import ALLOCATION_PREFIX, remove_tree, reserved_sandbox_name
from .native_sandbox import NativeSandbox

Guard = Callable[[], None]
_clone = None
if sys.platform == "darwin":
    _clone = getattr(ctypes.CDLL(None, use_errno=True), "clonefile", None)
    if _clone:
        _clone.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
        _clone.restype = ctypes.c_int


def matches(path: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatchcase(path, p) or p.startswith("**/") and fnmatch.fnmatchcase(path, p[3:]) for p in patterns)


def remove_lane(path: Path, *, owned: bool = False) -> None:
    if path.exists():
        remove_tree(path)
    if owned:
        path.with_name(f"{ALLOCATION_PREFIX}{path.name}.json").unlink(missing_ok=True)


def _copy_file(src: str, dst: str) -> None:
    # Clone individual regular files on APFS. Never clone a directory or
    # hardlink a test's input to its source. Logical size limits still apply.
    if _clone is not None:
        if _clone(os.fsencode(src), os.fsencode(dst), 0x03) == 0:  # NOFOLLOW | NOOWNERCOPY
            return
        code = ctypes.get_errno()
        if code not in {errno.ENOTSUP, errno.EXDEV, errno.ENOSYS}:
            raise OSError(code, os.strerror(code), src)
    shutil.copy2(src, dst, follow_symlinks=False)


@dataclass
class Snapshot:
    source: Path
    files: list[str]
    directories: list[str]
    size: int
    stamp: bytes

    def copy_into(self, target: Path, box: Any, *, check: Guard | None = None,
                  allocation: Allocation | None = None, workers: int = 1) -> None:
        native = isinstance(box, NativeSandbox)
        if check:
            check()
        if allocation:
            if allocation.workspace != target:
                raise ValueError("Allocation does not match the copy target")
            allocation.allocate(box)
        elif native:
            box.allocate()
        else:
            target.mkdir(parents=True)
        for directory in self.directories:
            if check:
                check()
            (target / directory).mkdir()

        def transfer(names: list[str]) -> None:
            for index, name in enumerate(names):
                if check and index % 16 == 0:
                    check()
                _copy_file(os.path.join(self.source, name), os.path.join(target, name))

        if _clone is not None and workers > 1 and len(self.files) >= 256:
            with ThreadPoolExecutor(max_workers=workers) as executor:
                list(executor.map(transfer, (self.files[i::workers] for i in range(workers))))
        else:
            transfer(self.files)
        if check:
            check()
        for directory in reversed(self.directories):
            if check:
                check()
            shutil.copystat(self.source / directory, target / directory, follow_symlinks=False)
        # Native allocation owns the root mode and birthtime on APFS.
        if not native:
            shutil.copystat(self.source, target, follow_symlinks=False)


def _walk(workspace: Path, check: Guard | None, exclude_state: bool) -> Iterator[tuple[str, os.stat_result, bool]]:
    pending = [""]
    while pending:
        parent = pending.pop()
        with os.scandir(workspace / parent) as directory:
            for index, entry in enumerate(sorted(directory, key=lambda e: e.name)):
                if check and index % 256 == 0:
                    check()
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISLNK(info.st_mode) or entry.is_junction():
                    raise EngineError(FailureClass.SECURITY, "lane_link", "Lane snapshot cannot contain links")
                if reserved_sandbox_name(entry.name) or exclude_state and entry.name.casefold() in {".git", ".pipeline"}:
                    continue
                name = os.path.join(parent, entry.name)
                folder = stat.S_ISDIR(info.st_mode)
                if folder:
                    pending.append(name)
                elif not stat.S_ISREG(info.st_mode):
                    raise EngineError(FailureClass.SECURITY, "lane_special", "Lane snapshot must contain ordinary files")
                yield name, info, folder


def snapshot(workspace: Path, *, check: Guard | None = None, exclude_state: bool = True) -> Snapshot:
    """Capture metadata for drift detection, not a content hash."""
    stamp = hashlib.sha256()
    files: list[str] = []
    directories: list[str] = []
    total = 0
    for name, info, folder in _walk(workspace, check, exclude_state):
        if not folder:
            total += info.st_size
        (directories if folder else files).append(name)
        stamp.update(os.fsencode(name) + b"\0")
        stamp.update(str((info.st_dev, info.st_ino, info.st_mode, info.st_size,
                          info.st_mtime_ns, info.st_ctime_ns)).encode())
    return Snapshot(workspace, files, directories, total, stamp.digest())


def workspace_bytes(workspace: Path) -> int:
    return sum(info.st_size for _, info, folder in _walk(workspace, None, True) if not folder)


def copy_workspace(source: Path, target: Path, box: Any, *, exclude_state: bool = True,
                   max_bytes: int | None = None, allocation: Allocation | None = None,
                   workers: int = 1, check: Guard | None = None) -> None:
    original = snapshot(source, exclude_state=exclude_state, check=check)
    if max_bytes is not None and original.size > max_bytes:
        raise EngineError(FailureClass.LIMIT, "lane_workspace_too_large", "Workspace exceeds lane copy limit")
    original.copy_into(target, box, allocation=allocation, workers=workers, check=check)
