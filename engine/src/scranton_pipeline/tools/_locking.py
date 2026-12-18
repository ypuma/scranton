"""Per-file thread coordination and a cross-process file lock for journals."""
import errno
import os
import sys
import threading
import time
from _thread import LockType
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from weakref import WeakValueDictionary

from ..errors import EngineError, FailureClass

_REGISTRY = threading.Lock()
_LOCKS: WeakValueDictionary[str, LockType] = WeakValueDictionary()


def _local(path: Path) -> LockType:
    # Keep one gate while there are owners or waiters, without retaining every
    # run ever seen. OS locking remains authoritative across path aliases.
    key = os.path.normcase(os.path.abspath(path))
    with _REGISTRY:
        gate = _LOCKS.get(key)
        if gate is None:
            gate = _LOCKS[key] = threading.Lock()
        return gate


def _timeout() -> EngineError:
    return EngineError(FailureClass.INFRASTRUCTURE, "lock_timeout", "Journal lock timed out")


@contextmanager
def file_lock(path: Path, *, timeout_s: float = 15) -> Iterator[None]:
    deadline = time.monotonic() + timeout_s
    gate = _local(path)
    if not gate.acquire(timeout=max(0.0, deadline - time.monotonic())):
        raise _timeout()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a+b") as stream:
            if path.stat().st_size == 0:
                stream.write(b"\0")
                stream.flush()
            while True:
                try:
                    stream.seek(0)
                    if sys.platform == "win32":
                        import msvcrt
                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError as exc:
                    if exc.errno not in {errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK, errno.EDEADLK}:
                        raise
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise _timeout() from exc
                    time.sleep(min(0.05, remaining))
            try:
                yield
            finally:
                # Closing the descriptor also releases the lock. A secondary
                # unlock error must not mask a saved edit or its actual error.
                with suppress(OSError):
                    stream.seek(0)
                    if sys.platform == "win32":
                        import msvcrt
                        msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
    finally:
        gate.release()
