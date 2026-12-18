"""Shell-free bounded subprocesses with process-tree ownership."""
import ctypes
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..errors import EngineError, FailureClass
from .environment import private_environment_name
from .fs import write_bytes_atomic
from .secrets import Redactor


class StopSignal:
    def __init__(self, cancel_file: Path) -> None:
        self.cancel_file = cancel_file
        self._suspend = threading.Event()

    def request_suspend(self) -> None:
        self._suspend.set()

    def cancel_requested(self) -> bool:
        return self.cancel_file.exists()

    def suspend_requested(self) -> bool:
        return self._suspend.is_set()

    def should_stop(self) -> bool:
        return self.cancel_requested() or self.suspend_requested()


@dataclass(frozen=True)
class ProcResult:
    exit_code: int | None
    timed_out: bool
    stopped: bool
    duration_s: float
    output_tail: str
    output_bytes: int
    log_path: Path | None
    stderr_tail: str = ""
    invalid_utf8: bool = False
    log_truncated: bool = False


class _Job:
    api: Any
    handle: Any

    def __init__(self) -> None:
        if sys.platform != "win32":
            raise OSError("Job Objects exist only on Windows")
        from ctypes import wintypes as w

        class Basic(ctypes.Structure):
            _fields_ = [("per_process", ctypes.c_int64), ("per_job", ctypes.c_int64),
                        ("flags", w.DWORD), ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t),
                        ("active", w.DWORD), ("affinity", ctypes.c_size_t),
                        ("priority", w.DWORD), ("scheduling", w.DWORD)]

        class IO(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]

        class Extended(ctypes.Structure):
            _fields_ = [("basic", Basic), ("io", IO), ("process_mem", ctypes.c_size_t),
                        ("job_mem", ctypes.c_size_t), ("peak_process", ctypes.c_size_t),
                        ("peak_job", ctypes.c_size_t)]

        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
        self.api.CreateJobObjectW.restype = w.HANDLE
        self.api.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
        self.api.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        self.api.CloseHandle.argtypes = [w.HANDLE]
        self.handle = self.api.CreateJobObjectW(None, None)
        info = Extended()
        info.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE, including surviving descendants.
        if not self.handle or not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(info), ctypes.sizeof(info)):
            self.close()
            raise OSError("Cannot create process Job Object")

    def assign_resume(self, proc: subprocess.Popen[bytes]) -> None:
        if sys.platform != "win32":
            raise OSError("Job Objects exist only on Windows")
        handle = proc._handle  # type: ignore[attr-defined, unused-ignore]  # Windows-only field
        if not self.api.AssignProcessToJobObject(self.handle, int(handle)):
            raise OSError("Cannot assign process to Job Object")
        ntdll: Any = ctypes.WinDLL("ntdll")
        ntdll.NtResumeProcess.argtypes = [ctypes.c_void_p]
        ntdll.NtResumeProcess.restype = ctypes.c_long
        if ntdll.NtResumeProcess(int(handle)) < 0:
            raise OSError("Cannot resume owned process")

    def close(self) -> None:
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


def windows_shim(argv: Sequence[str], executable: str) -> tuple[str, str] | None:
    if os.name == "nt" and Path(executable.rstrip(" .")).suffix.lower() in (".bat", ".cmd"):
        if (any(not re.fullmatch(r"[A-Za-z0-9_./:=+,@\\-]+", arg) for arg in argv[1:])
                or any(c in str(executable) for c in '\"&|<>^%!\r\n')):
            raise EngineError(FailureClass.INVALID_INPUT, "unsafe_shim_arguments",
                              "Windows shims require simple arguments without whitespace, quotes or shell metacharacters; use a native executable for complex arguments")
        comspec = str(Path(os.environ.get("SYSTEMROOT", "C:/Windows")) / "System32" / "cmd.exe")
        return comspec, f'""{executable}" {" ".join(argv[1:])}"'
    return None


def _close_group(proc: subprocess.Popen[bytes]) -> None:
    for attempt in range(5):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except PermissionError:
            # A dying group may contain only unreaped children. Retry briefly,
            # without turning a persistent loss of ownership into success.
            proc.poll()
            if attempt < 4:
                time.sleep(0.005)
    raise EngineError(FailureClass.INFRASTRUCTURE, "process_cleanup_failed", "Could not stop the command process group")


def _append_tail(buffer: bytearray, chunk: bytes, limit: int) -> None:
    if len(chunk) >= limit:
        buffer[:] = chunk[-limit:] if limit else b""
    else:
        buffer.extend(chunk)
        if len(buffer) > limit:
            del buffer[:-limit]


def run_process(argv: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout_s: float,
                log_path: Path | None = None, tail_bytes: int = 8192, max_log_bytes: int = 5000000,
                stop: StopSignal | None = None, redact_output: bool = True,
                control_stdin: bool = False, separate_stderr: bool = False) -> ProcResult:
    if not argv or timeout_s <= 0 or tail_bytes < 0 or max_log_bytes < 0:
        raise EngineError(FailureClass.INVALID_INPUT, "invalid_process", "Invalid process bounds")
    name = argv[0].rstrip(" .") if os.name == "nt" else argv[0]
    executable = name if control_stdin else shutil.which(name, path=env.get("PATH")) or name
    command: Sequence[str] | str = list(argv)
    if shim := windows_shim(argv, executable):
        comspec, tail_arg = shim
        command = f'"{comspec}" /d /s /c {tail_arg}'
    started = time.monotonic()
    job = _Job() if sys.platform == "win32" else None
    proc: subprocess.Popen[bytes] | None = None
    margin = Redactor.output_margin() if log_path or redact_output or separate_stderr else 0
    log_limit = max_log_bytes + margin if log_path and max_log_bytes else 0
    tail_limit = tail_bytes + margin if redact_output and tail_bytes else tail_bytes
    tail = bytearray()
    log = bytearray()
    errors = bytearray()
    error_count = 0
    readable: selectors.BaseSelector | None = None
    count = 0
    timed_out = stopped = False
    try:
        try:
            proc = subprocess.Popen(command, cwd=cwd, env=dict(env), shell=False,
                                    stdin=subprocess.PIPE if control_stdin else subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE if separate_stderr else subprocess.STDOUT,
                                    start_new_session=os.name != "nt",
                                    creationflags=0x4 if os.name == "nt" else 0)
            if job:
                job.assign_resume(proc)
        except FileNotFoundError as exc:
            raise EngineError(FailureClass.INFRASTRUCTURE, "executable_not_found", f"Cannot start executable: {argv[0]} ({exc})") from exc
        except OSError as exc:
            raise EngineError(FailureClass.INFRASTRUCTURE, "process_start_failed", f"Cannot start owned process: {argv[0]} ({exc})") from exc
        assert proc.stdout is not None
        # A retained writer must not hold the buffered stream's close lock.
        stdout = proc.stdout.fileno()
        pipes = [stdout]
        if separate_stderr:
            assert proc.stderr is not None
            pipes.append(proc.stderr.fileno())
        if os.name == "posix":
            readable = selectors.DefaultSelector()
        for fd in pipes:
            os.set_blocking(fd, False)
            if readable is not None:
                readable.register(fd, selectors.EVENT_READ)

        def drain() -> bool | None:
            nonlocal count, error_count
            # One bounded read per open pipe before checking the deadline.
            # Forget EOF immediately, including when its peer is still busy.
            progress = False
            for fd in tuple(pipes):
                try:
                    chunk = os.read(fd, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    pipes.remove(fd)
                    if readable is not None:
                        readable.unregister(fd)
                    continue
                progress = True
                if fd == stdout:
                    count += len(chunk)
                    if len(log) < log_limit:
                        log.extend(chunk[:log_limit - len(log)])
                    _append_tail(tail, chunk, tail_limit)
                else:
                    error_count += len(chunk)
                    _append_tail(errors, chunk, 8192 + margin)
            if not pipes:
                return False
            return True if progress else None

        def wait_for_output(drained: bool | None, deadline: float) -> None:
            # Wake on data or EOF. Keep a bound for cancellation and for children
            # that close stdout early or retain the pipe after the parent exits.
            if drained:
                return
            delay = min(0.05, max(0.0, deadline - time.monotonic()))
            if readable is None:
                time.sleep(delay)
            elif drained is None:
                readable.select(delay)
            else:
                try:
                    assert proc is not None
                    proc.wait(timeout=delay)
                except subprocess.TimeoutExpired:
                    pass

        while proc.poll() is None:
            stopped = stop is not None and stop.should_stop()
            timed_out = time.monotonic() - started >= timeout_s
            if stopped or timed_out:
                if control_stdin and proc.stdin is not None:
                    proc.stdin.close()
                    grace_deadline = time.monotonic() + 2
                    while proc.poll() is None and time.monotonic() < grace_deadline:
                        wait_for_output(drain(), grace_deadline)
                break
            wait_for_output(drain(), started + timeout_s)
        # Close ownership even on normal parent exit: a daemon grandchild is not allowed to escape.
        if job:
            job.close()
        elif sys.platform != "win32":
            _close_group(proc)
        proc.wait(timeout=10)
        drain_deadline = time.monotonic() + 10
        while True:
            drained = drain()
            if drained is False:
                break
            if time.monotonic() >= drain_deadline:
                raise EngineError(FailureClass.INFRASTRUCTURE, "output_not_closed", "Process output did not close")
            wait_for_output(drained, drain_deadline)
        redactor = Redactor()
        invalid = False
        try:
            text = tail.decode("utf-8")
        except UnicodeDecodeError:
            invalid = True
            text = tail.decode("utf-8", errors="replace")
        if redact_output:
            text = redactor.redact(text, edge="start" if count > len(tail) else None)
        if redact_output or invalid:
            text = text.encode("utf-8")[-tail_bytes:].decode("utf-8", errors="ignore") if tail_bytes else ""
        stderr = ""
        if errors:
            stderr = redactor.redact(errors.decode("utf-8", errors="replace"), edge="start" if error_count > len(errors) else None)
            stderr = stderr.encode("utf-8")[-8192:].decode("utf-8", errors="ignore")
        log_truncated = False
        if log_path:
            safe = redactor.redact(log.decode("utf-8", errors="replace"), edge="end" if count > len(log) else None).encode("utf-8")
            log_truncated = count > len(log) or len(safe) > max_log_bytes
            write_bytes_atomic(log_path, safe[:max_log_bytes].decode("utf-8", errors="ignore").encode("utf-8"))
        return ProcResult(proc.returncode, timed_out, stopped, time.monotonic() - started,
                          text, count, log_path, stderr, invalid, log_truncated)
    finally:
        if readable is not None:
            readable.close()
        if job:
            job.close()
        if proc is not None:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)
            if control_stdin and proc.stdin is not None:
                proc.stdin.close()
            if proc.stdout:
                proc.stdout.close()
            if separate_stderr and proc.stderr:
                proc.stderr.close()


# A .pyc counts as fresh when the source's mtime (whole seconds) and size match, so a same-size edit in the
# same second as an earlier check would be verified against stale bytecode. Checks never write bytecode.
CHECK_ENV: Mapping[str, str] = {"PYTHONDONTWRITEBYTECODE": "1"}


def scrubbed_env(base: Mapping[str, str], passthrough: Sequence[str], extra: Mapping[str, str] | None = None) -> dict[str, str]:
    allowed = {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR",
               "HOME", "USERPROFILE", "LANG", "LC_ALL", "LOCALAPPDATA", "APPDATA", "PYTHONPYCACHEPREFIX"}
    allowed.update(name.upper() for name in passthrough)
    values = {**base, **(extra or {})}
    return {key: value for key, value in values.items()
            if (key.upper() in allowed or key in (extra or {})) and not private_environment_name(key)}
