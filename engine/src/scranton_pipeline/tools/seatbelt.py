"""macOS command owner. The installed Node adapter owns the Seatbelt policy."""
import json
import logging
import os
import socket
import tempfile
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ..errors import EngineError, FailureClass
from .fs import remove_tree, write_bytes_atomic
from .process import CHECK_ENV, ProcResult, StopSignal, run_process, scrubbed_env

if TYPE_CHECKING:
    from .native_sandbox import NativeSandbox

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
# Run in a new session. The monitor inherits just a control pipe. A crash
# closes it, so even quiet payloads are killed without a persisted PID.
# The payload replaces the leader. No argument is evaluated as shell text.
WATCH = ('exec 3<&0; (IFS= read -r line <&3; kill -KILL -- "-$$") >/dev/null 2>&1 & '
         'exec 3<&-; exec "$@" </dev/null')
UNAVAILABLE = "macOS isolation failed its command, filesystem or loopback check. Check the Scranton installation or use Docker."


def failed(message: str) -> EngineError:
    return EngineError(FailureClass.INFRASTRUCTURE, "sandbox_failed", message)


@dataclass(frozen=True)
class Profiles:
    check: str
    setup: str | None

    @classmethod
    def parse(cls, raw: dict[str, Any], root: Path, control: Path, strict: bool) -> "Profiles":
        # The adapter is trusted. Check the protocol and its binding to this
        # invocation, without maintaining a second policy renderer in Python.
        def valid(value: Any, network: bool) -> bool:
            if not isinstance(value, str) or "\0" in value or not value.startswith("(version 1)\n(deny default)\n"):
                return False
            lines = value.splitlines()
            return ('(param "SCRANTON_TEMP")' in value
                    and all(f'(subpath {json.dumps(str(p), ensure_ascii=False)})' in value for p in (root, control))
                    and ("(allow network*)" in lines) == network
                    and ("(deny network*)" in lines) != network)

        if (raw.keys() != {"protocol", "check", "setup"} or not valid(raw["check"], False)
                or (raw["setup"] is not None if strict else not valid(raw["setup"], True))):
            raise failed("Invalid macOS isolation profiles. Check the Scranton installation.")
        return cls(raw["check"], raw["setup"])


@contextmanager
def _scratch(control: Path) -> Iterator[str]:
    path = Path(tempfile.mkdtemp(prefix="call-", dir=control))
    try:
        yield str(path)
    finally:
        try:
            remove_tree(path)
        except OSError:
            # The run owner sweeps leftovers at start, resume and finish.
            logging.getLogger(__name__).warning("Could not remove a macOS command directory. Cleanup will retry.")


def run(box: "NativeSandbox", profiles: Profiles, argv: Sequence[str], *, started: float, timeout_s: float,
        network: bool, log_path: Path, stop: StopSignal | None, tail_bytes: int, max_log_bytes: int) -> ProcResult:
    profile = profiles.setup if network else profiles.check
    if profile is None or not os.access(argv[0], os.X_OK):
        raise failed("Cannot launch the executable under the selected macOS sandbox policy.")
    with _scratch(box.control) as temp:
        env = {**scrubbed_env(os.environ, box.cfg.env_passthrough, CHECK_ENV),
               "HOME": temp, "TMPDIR": temp, "TMP": temp, "TEMP": temp,
               "PYTHONPYCACHEPREFIX": f"{temp}/pycache", "GIT_CONFIG_GLOBAL": "/dev/null",
               "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
        # Apple's Git shim cannot reach xcode-select's user state.
        if Path("/Library/Developer/CommandLineTools/usr/bin/git").is_file():
            env.setdefault("DEVELOPER_DIR", "/Library/Developer/CommandLineTools")
        if not any(env.get(key) for key in ("LANG", "LC_CTYPE", "LC_ALL")):
            env["LC_CTYPE"] = "UTF-8"
        launcher = [SANDBOX_EXEC, "-D", f"SCRANTON_TEMP={temp}", "-p", profile]
        command = ["/bin/sh", "-p", "-c", WATCH, "scranton", *launcher, *argv]
        if stop is not None and stop.should_stop():
            return ProcResult(None, False, True, time.monotonic() - started, "", 0, None)
        result = run_process(command, cwd=box.workspace, env=env, timeout_s=timeout_s,
                             log_path=log_path, stop=stop, control_stdin=True,
                             tail_bytes=max(tail_bytes, 2048), max_log_bytes=max_log_bytes)
        # A test can emit launcher-like text and return any exit code. Check
        # suspected infrastructure failures without re-executing the payload.
        if not result.stopped and not result.timed_out and result.exit_code in {64, 65, 71, 126, 127}:
            output = result.output_tail
            if output.startswith("sandbox-exec:") or (argv[0] in output and "Operation not permitted" in output):
                probe = run_process([*launcher, "/bin/test", "-r", argv[0]], cwd=box.workspace, env=env,
                                    timeout_s=3, tail_bytes=0)
                if probe.exit_code != 0 or probe.timed_out:
                    message = ("The executable is installed but inaccessible in the macOS sandbox. Use a readable toolchain or Docker."
                               if probe.exit_code == 1 else "The macOS sandbox could not load its policy or launch the command.")
                    write_bytes_atomic(log_path, message.encode()[:max_log_bytes])
                    raise failed(message)
        tail = result.output_tail.encode()[-tail_bytes:].decode(errors="ignore") if tail_bytes else ""
        return replace(result, output_tail=tail, duration_s=time.monotonic() - started,
                       exit_code=None if result.stopped or result.timed_out else result.exit_code)


def canary(box: "NativeSandbox", fixture: Path) -> bool:
    # Exercise exactly the same allocator, policy, environment and launcher as
    # a real check. Never touch personal files or contact an external service.
    box.allocate()
    outside = fixture / "outside"
    outside.write_bytes(b"private")
    inside = box.workspace / "inside"
    log = fixture / "log"

    def check(argv: list[str], online: bool = False) -> int | None:
        result = box.run(argv, timeout_s=5, log_path=log, network=online, writable_state=online)
        return None if result.stopped or result.timed_out else result.exit_code

    script = ('printf ok > "$1"; printf ok > "$TMPDIR/cache"; '
              'if /bin/cat "$2" >/dev/null 2>&1; then exit 19; fi; '
              'if (echo changed > "$2") 2>/dev/null; then exit 20; fi')
    if (check(["/bin/sh", "-ec", script, "probe", str(inside), str(outside)]) != 0
            or inside.read_bytes() != b"ok" or outside.read_bytes() != b"private"):
        return False

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        argv = ["/usr/bin/nc", "-G", "1", "-z", "127.0.0.1", str(listener.getsockname()[1])]
        host = run_process(argv, cwd=fixture, env=scrubbed_env(os.environ, ()), timeout_s=3, tail_bytes=0)
        if host.exit_code != 0 or host.timed_out or host.stopped:
            return False
        listener.settimeout(0.5)
        listener.accept()[0].close()
        if check(argv) != 1:
            return False
        listener.setblocking(False)
        try:
            listener.accept()[0].close()
            return False
        except BlockingIOError:
            pass
        if box.cfg.windows_mode == "low":
            if check(argv, online=True) != 0:
                return False
            listener.settimeout(0.5)
            listener.accept()[0].close()
    return True
