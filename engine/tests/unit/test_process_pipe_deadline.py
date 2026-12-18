"""A retained stdout writer must not turn bounded cleanup into an infinite wait."""
import os
import threading
from types import SimpleNamespace

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools import process


@pytest.mark.parametrize("mode", ["parent_exit", "timeout", "cancel"])
def test_retained_stdout_writer_has_bounded_cleanup(tmp_path, monkeypatch, mode):
    read_fd, write_fd = os.pipe()
    output = os.fdopen(read_fd, "rb")
    stopped = process.StopSignal(tmp_path / "cancel")
    if mode == "cancel":
        stopped.cancel_file.touch()
    root = SimpleNamespace(pid=123456789, stdout=output, returncode=None)
    root.poll = lambda: 0 if mode == "parent_exit" else root.returncode
    root.wait = lambda timeout: setattr(root, "returncode", 0)
    root.kill = lambda: setattr(root, "returncode", -9)
    monkeypatch.setattr(process.subprocess, "Popen", lambda *args, **kwargs: root)
    monkeypatch.setattr(process, "_Job", lambda: SimpleNamespace(assign_resume=lambda proc: None, close=lambda: None))
    monkeypatch.setattr(process.os, "killpg", lambda *args: None, raising=False)
    failures = []
    finished = threading.Event()

    def invoke():
        try:
            process.run_process(["fixture"], cwd=tmp_path, env={}, timeout_s=0.01, stop=stopped)
        except EngineError as exc:
            failures.append(exc)
        finally:
            finished.set()

    worker = threading.Thread(target=invoke, daemon=True)
    worker.start()
    try:
        assert finished.wait(12), "stdout.close() waited on the blocked reader after its join deadline"
        assert len(failures) == 1
        assert isinstance(failures[0], EngineError)
        assert failures[0].code == "output_not_closed"
    finally:
        # Release only our own pipe, including when testing the old deadlocking implementation.
        os.close(write_fd)
        worker.join(3)
    assert not worker.is_alive()
    assert output.closed


@pytest.mark.parametrize("source", [
    "import os,time; os.close(1); os.close(2); time.sleep(60)",
    "import os\nwhile True: os.write(1, b'x' * 4096)",
])
def test_real_check_deadline_with_closed_or_busy_stdout(tmp_path, source):
    import sys

    from scranton_pipeline.config import CheckConfig, SandboxConfig
    from scranton_pipeline.tools.checks import run_checks
    from scranton_pipeline.tools.sandbox import build_sandbox

    sandbox = build_sandbox(SandboxConfig(mode="host"), workspace=tmp_path,
                            run_id="abcdefgh", trust_host=True)
    results = run_checks([CheckConfig(id="fixture", argv=[sys.executable, "-c", source], timeout_s=0.3)],
                         sandbox=sandbox, log_dir=tmp_path / "logs", label="baseline", stop=None,
                         tail_bytes=64, max_log_bytes=128)
    assert len(results) == 1
    assert results[0].status == "timed_out"
    assert results[0].duration_s < 4
    assert len(results[0].output_tail.encode()) <= 64
    assert (tmp_path / "logs" / "baseline-fixture.log").stat().st_size <= 128


@pytest.mark.parametrize("mode", ["only data", "only warnings", "after stdout", "invalid utf8", "after stderr"])
def test_separate_machine_output_pumps_each_pipe_without_merging(tmp_path, mode, monkeypatch):
    import sys

    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    secrets.Redactor(["private-diagnostic"])
    code = {
        "only data": "os.write(1, b'file\\x00' * 100000)",
        "only warnings": "os.write(2, b'x' * 1000000); os.write(2, b'private-diagnostic end')",
        "after stdout": "os.write(1,b'123\\x00'); os.close(1); os.write(2, b'w' * 1000000)",
        "invalid utf8": "os.write(1,b'bad\\xff\\x00bad\\xfe\\x00')",
        "after stderr": "os.write(2,b'alert\\n' * 100000); os.close(2); os.write(1, b'{}')",
    }[mode]
    result = process.run_process([sys.executable, "-c", "import os; " + code], cwd=tmp_path,
                                 env=process.scrubbed_env(os.environ, []), timeout_s=5, tail_bytes=500000,
                                 redact_output=False, separate_stderr=True)
    assert result.exit_code == 0 and not result.timed_out
    assert len(result.stderr_tail.encode()) <= 8192
    assert result.invalid_utf8 == (mode == "invalid utf8")
    if mode == "only data":
        assert result.output_bytes == 500000 and result.output_tail == "file\0" * 100000
        assert not result.stderr_tail
    if mode == "only warnings":
        assert result.stderr_tail.endswith("[REDACTED] end")
        assert result.output_bytes == 0 and not result.output_tail
    if mode == "after stdout":
        assert result.output_tail == "123\0" and result.stderr_tail.endswith("ww")
    if mode == "after stderr":
        assert result.output_tail == "{}" and result.stderr_tail.endswith("alert\n")


@pytest.mark.parametrize("closed_fd", [1, 2, None])
def test_machine_output_deadline_holds_with_one_or_two_busy_pipes(tmp_path, closed_fd):
    import sys

    program = "import os\n"
    if closed_fd:
        program += f"os.close({closed_fd})\n"
    program += "while True:\n"
    for fd in (1, 2):
        if fd != closed_fd:
            program += f" os.write({fd}, b'x' * 65536)\n"
    result = process.run_process([sys.executable, "-c", program], cwd=tmp_path, env=process.scrubbed_env(os.environ, []),
                                 timeout_s=0.25, tail_bytes=512, redact_output=False, separate_stderr=True)
    assert result.timed_out and result.duration_s < 4
    assert len(result.output_tail) <= 512 and len(result.stderr_tail) <= 8192


def test_regular_checks_keep_ordered_diagnostics(tmp_path):
    import sys

    program = "import os; os.write(1, b'one\\n'); os.write(2, b'two\\n'); os.write(1, b'three\\n')"
    result = process.run_process([sys.executable, "-c", program], cwd=tmp_path, env=process.scrubbed_env(os.environ, []), timeout_s=5)
    assert result.output_tail == "one\ntwo\nthree\n"
