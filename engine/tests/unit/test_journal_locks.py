"""Exercise independent journals, lock contention and permanent I/O failures."""
import errno
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools import _locking
from scranton_pipeline.tools._locking import file_lock


def test_unrelated_journals_make_progress_without_waiting_for_a_busy_skill_library(tmp_path):
    usage = tmp_path / "usage.lock"
    entered = threading.Event()

    def write_usage():
        with file_lock(usage):
            entered.set()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with file_lock(tmp_path / "skills" / ".lock"):
            pending = pool.submit(write_usage)
            assert entered.wait(timeout=1), "usage was blocked by a different path"
        pending.result(timeout=2)


def test_same_path_has_one_owner_and_thread_wait_uses_the_same_timeout(tmp_path):
    lock = tmp_path / "usage.lock"

    def contend():
        with file_lock(lock, timeout_s=0.05):
            pytest.fail("overlapping lock owners")

    with ThreadPoolExecutor(max_workers=1) as pool, file_lock(lock):
        with pytest.raises(EngineError) as err:
            pool.submit(contend).result(timeout=2)
        assert err.value.code == "lock_timeout"
    with file_lock(lock, timeout_s=0):
        pass


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX flock error injection")
def test_permanent_file_errors_are_not_retried_as_contention(tmp_path, monkeypatch):
    import fcntl

    def broken(*args):
        raise OSError(errno.EBADF, "bad file descriptor")

    monkeypatch.setattr(fcntl, "flock", broken)
    monkeypatch.setattr(_locking.time, "sleep", lambda _: pytest.fail("permanent failure entered retry loop"))
    with pytest.raises(OSError) as exc, file_lock(tmp_path / "test.lock"):
        pytest.fail("lock not acquired")
    assert exc.value.errno == errno.EBADF


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX flock error injection")
def test_release_error_cannot_reverse_a_saved_edit_or_hide_its_error(tmp_path, monkeypatch):
    import fcntl
    original = fcntl.flock
    path = tmp_path / "test.lock"

    def cannot_unlock(fd, op):
        if op == fcntl.LOCK_UN:
            raise OSError(errno.EIO, "simulated unlock error")
        return original(fd, op)

    with monkeypatch.context() as patch:
        patch.setattr(fcntl, "flock", cannot_unlock)
        with file_lock(path):
            pass
        with pytest.raises(ValueError, match="real cause"), file_lock(path):
            raise ValueError("real cause")
    with file_lock(path):
        pass
