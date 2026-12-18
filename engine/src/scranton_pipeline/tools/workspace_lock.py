"""One source writer across Pipeline, Team integration, project Git and undo."""
import hashlib
import os
import sqlite3
import stat
import tempfile
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from ..errors import EngineError, FailureClass, RunCancelled


def _invalid() -> EngineError:
    return EngineError(FailureClass.SECURITY, "workspace_lock_path", "Unsafe workspace lock path")


def _gate(root: Path) -> Path:
    # Must match src/core/workspace-lock.js. Resolve case and path aliases
    # without creating metadata in the user's project.
    info = root.stat()
    identity = str(root).lower() if os.name == "nt" else f"{info.st_dev}:{info.st_ino}"
    key = hashlib.sha256(identity.encode()).hexdigest()[:16]
    directory = Path(tempfile.gettempdir()) / "scranton-locks"
    if directory.resolve().is_relative_to(root):
        raise _invalid()
    directory.mkdir(mode=0o700, exist_ok=True)
    metadata = directory.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or directory.is_junction() or os.name != "nt" and metadata.st_uid != os.getuid():
        raise _invalid()
    file = directory / (key + ".sqlite")
    # Never close a plain descriptor on an existing SQLite lock inode.
    try:
        os.close(os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        pass
    meta = file.lstat()
    if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or meta.st_size != 0
            or os.name != "nt" and meta.st_uid != os.getuid()
            or any(os.path.lexists(str(file) + suffix) for suffix in ("-journal", "-wal", "-shm"))):
        raise _invalid()
    return file


@contextmanager
def workspace_writer(root: Path, cancelled: Callable[[], bool] | None = None) -> Iterator[None]:
    path = _gate(root.resolve())
    deadline = time.monotonic() + 30
    delay = .010
    with closing(sqlite3.connect(path, timeout=0, isolation_level=None)) as connection:
        while True:
            if cancelled and cancelled():
                raise RunCancelled
            try:
                connection.execute("PRAGMA journal_mode=MEMORY")
                connection.execute("BEGIN IMMEDIATE")
                break
            except sqlite3.OperationalError as exc:
                if getattr(exc, "sqlite_errorcode", None) not in {sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_BUSY}:
                    raise
                if time.monotonic() >= deadline:
                    raise TimeoutError("Workspace is busy in another run") from exc
                time.sleep(delay)
                delay = min(.125, delay * 2)
        yield
