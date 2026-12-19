"""Portable path validation and byte-preserving atomic filesystem operations."""
import ctypes
import errno
import fnmatch
import hashlib
import os
import re
import shutil
import stat
import sys
import tempfile
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from ..errors import EngineError, FailureClass

SANDBOX_MARKER = ".scranton-sandbox-owned"
ALLOCATION_PREFIX = ".scranton-sandbox-allocation-"


def reserved_sandbox_name(name: str) -> bool:
    name = name.casefold()
    return name == SANDBOX_MARKER or name.startswith(ALLOCATION_PREFIX)


def remove_tree(path: Path) -> None:
    """Remove an owned tree, including package caches with immutable modes."""
    if os.name == "nt":
        def writable(fn: Any, name: str, exc: BaseException) -> None:
            if not isinstance(exc, PermissionError):
                raise exc
            os.chmod(name, stat.S_IWRITE | stat.S_IREAD)
            fn(name)

        # Git objects are read-only on Windows.
        shutil.rmtree(path, onexc=writable)
        return
    try:
        shutil.rmtree(path)
    except PermissionError:
        # POSIX unlink needs write and search rights on the parent. Never
        # change linked files or descend through a symlink during recovery.
        def writable_dir(directory: Path) -> None:
            mode = directory.lstat().st_mode
            if stat.S_ISDIR(mode) and mode & stat.S_IRWXU != stat.S_IRWXU:
                os.chmod(directory, mode | stat.S_IRWXU, follow_symlinks=False)

        writable_dir(path)
        for root, children, _ in os.walk(path, followlinks=False):
            for child in children:
                writable_dir(Path(root) / child)
        shutil.rmtree(path)


class PathPolicy:
    def __init__(self, root: Path, protected: Sequence[str], write_protected: Sequence[str]) -> None:
        self.root = root.resolve()
        self.protected = tuple(protected)
        self.write_protected = tuple(write_protected)

    def normalize(self, rel: str) -> str:
        if (not rel or "\0" in rel or "\\" in rel or ":" in rel or rel.startswith("/")
                or any(p in ("", ".", "..") or p.endswith((".", " "))
                       or re.match(r"^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", p, re.IGNORECASE)
                       or any(ord(c) < 32 or c in '<>"|?*' for c in p)
                       for p in rel.split("/"))):
            raise EngineError(FailureClass.SECURITY, "unsafe_path", "Invalid relative path")
        return rel

    def resolve(self, rel: str) -> Path:
        target = (self.root / self.normalize(rel)).resolve()
        if not target.is_relative_to(self.root) or target == self.root:
            raise EngineError(FailureClass.SECURITY, "path_escape", "Path leaves workspace")
        return target

    def _matches(self, rel: str, patterns: Sequence[str]) -> bool:
        rel = self.normalize(rel).casefold()
        for pattern in patterns:
            pat = pattern.casefold()
            # Match directories themselves as well as descendants; **/ includes root files.
            variants = (pat, pat[3:]) if pat.startswith("**/") else (pat, "**/" + pat)
            for variant in variants:
                if fnmatch.fnmatchcase(rel, variant) or (variant.endswith("/**") and rel == variant[:-3]):
                    return True
                if "/" not in variant and any(fnmatch.fnmatchcase(p, variant) for p in rel.split("/")):
                    return True
        return False

    def _restricted(self, rel: str, target: Path, *, writing: bool) -> bool:
        resolved = target.relative_to(self.root).as_posix()
        for path in (rel,) if resolved == rel else (rel, resolved):
            if (any(reserved_sandbox_name(part) for part in path.split("/"))
                    or self._matches(path, self.protected)
                    or writing and self._matches(path, self.write_protected)):
                return True
        return False

    def is_protected(self, rel: str) -> bool:
        return self._restricted(rel, self.resolve(rel), writing=False)

    def is_write_protected(self, rel: str) -> bool:
        return self._restricted(rel, self.resolve(rel), writing=True)

    def writable(self, rel: str) -> Path:
        target = self.resolve(rel)
        if self._restricted(rel, target, writing=True):
            raise EngineError(FailureClass.SECURITY, "protected_write", "Cannot write protected path")
        lexical = self.root / rel
        if any(p.is_symlink() or p.is_junction() for p in [lexical, *lexical.parents]
               if p.is_relative_to(self.root)):
            raise EngineError(FailureClass.SECURITY, "symlink_write", "Cannot write through a link")
        return target


def read_text(path: Path, max_bytes: int) -> tuple[str, bool]:
    with path.open("rb") as stream:
        data = stream.read(max_bytes + 1)
    return _decode(data, max_bytes)


def read_evidence(path: Path, max_bytes: int) -> tuple[str, bool, str]:
    # Hash the very same snapshot. Reopening the path can bind old content to a new file.
    with path.open("rb") as stream:
        data = stream.read(max_bytes + 1)
        text, truncated = _decode(data, max_bytes)
        digest = hashlib.sha256(data)
        if truncated:
            for chunk in iter(lambda: stream.read(65536), b""):
                digest.update(chunk)
    return text, truncated, digest.hexdigest()


def _decode(data: bytes, max_bytes: int) -> tuple[str, bool]:
    truncated = len(data) > max_bytes
    data = data[:max_bytes]
    try:
        if b"\0" in data:
            raise UnicodeError("binary content")
        # An incomplete UTF-8 code point at the byte cap is not a binary file.
        import codecs
        text = codecs.getincrementaldecoder("utf-8")().decode(data, final=not truncated)
    except UnicodeError as exc:
        raise EngineError(FailureClass.IMPLEMENTATION, "not_text", "File is not UTF-8 text") from exc
    return text, truncated


def file_mode(path: Path) -> int | None:
    if os.name == "nt":
        return None
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return None
    return metadata.st_mode & 0o777 if stat.S_ISREG(metadata.st_mode) else None


def rename_exclusive(source: Path, target: Path) -> None:
    """Move a file or directory only if the destination is still free."""
    if os.name == "nt":
        os.rename(source, target)
        return
    libc = ctypes.CDLL(None, use_errno=True)
    src, dst = os.fsencode(source), os.fsencode(target)
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        result = libc.renamex_np(src, dst, 0x04)  # RENAME_EXCL
    elif sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        result = libc.renameat2(-100, src, -100, dst, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        raise OSError(errno.ENOTSUP, "Exclusive rename unavailable", target)
    if result:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), target)


def write_bytes_atomic(path: Path, data: bytes, *, mode: int | None = None,
                       before_replace: Callable[[Path], None] | None = None,
                       exclusive: bool = False, temporary: str | None = None,
                       before_link: Callable[[Path], None] | None = None) -> None:
    """Stage next to the file. Recheck a guarded destination *after* fsync, including Windows retries."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        mode = None
    elif mode is None:
        try:
            existing = path.lstat()
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISREG(existing.st_mode):
                mode = existing.st_mode & 0o777
    if temporary is None:
        fd, name = tempfile.mkstemp(prefix=".pipeline-", dir=path.parent)
    else:
        name = str(path.with_name(temporary))
        fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    staged = Path(name)
    cleanup = True
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            # Apply after writing (which can clear mode bits), only to our private inode.
            if sys.platform != "win32" and mode is not None:
                os.fchmod(stream.fileno(), mode & 0o777)
            os.fsync(stream.fileno())
        first: PermissionError | None = None
        for attempt in range(41):
            cleanup = True
            try:
                if before_replace is not None:
                    before_replace(staged)
                if exclusive:
                    # An interrupted rename consumes the staging name if and only
                    # if publication succeeded. A hard link cannot prove that.
                    try:
                        rename_exclusive(staged, path)
                    except OSError as exc:
                        if os.name == "nt" or exc.errno not in {errno.ENOSYS, errno.ENOTSUP, errno.EINVAL}:
                            # A journaled rollback can retry a transient failure
                            # only while the unpublished sibling still exists.
                            cleanup = temporary is None or isinstance(exc, FileExistsError)
                            raise
                        if before_link is not None:
                            before_link(staged)
                        os.link(staged, path)
                        break
                else:
                    os.replace(name, path)
                cleanup = False
                break
            except PermissionError as exc:
                if first is None:
                    first = exc
                if os.name != "nt" or getattr(exc, "winerror", None) not in {5, 32, 33} or attempt == 40:
                    raise first
                # Windows readers may omit delete-sharing while polling status/artifacts.
                time.sleep(0.05)
    finally:
        if cleanup:
            staged.unlink(missing_ok=True)


def sha256_file(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def detect_newline(data: bytes) -> str:
    crlf = data.count(b"\r\n")
    return "\r\n" if crlf and crlf >= data.count(b"\n") - crlf else "\n"


def is_dependency_manifest(path: Path) -> bool:
    name = path.resolve().name.casefold()
    return (name in {"package.json", "pyproject.toml", "setup.py", "setup.cfg", "pipfile",
                     "cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts",
                     "gemfile", "composer.json"}
            or fnmatch.fnmatchcase(name, "requirements*.txt") or name.endswith(".csproj"))
