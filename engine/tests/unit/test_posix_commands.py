"""Production process supervision against local shell-free commands."""
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools import native_sandbox as native
from scranton_pipeline.tools import process

pytestmark = pytest.mark.skipif(os.name == "nt", reason="POSIX descriptors and paths")


def test_ready_output_does_not_wait_for_a_poll_interval(tmp_path, monkeypatch):
    sleeps = []

    def pause(seconds):
        sleeps.append(seconds)
        time.sleep(seconds)

    monkeypatch.setattr(process, "time", SimpleNamespace(monotonic=time.monotonic, sleep=pause))
    result = process.run_process([sys.executable, "-c", "import time; time.sleep(.015); print(123)"],
                                 cwd=tmp_path, env=process.scrubbed_env(os.environ, []), timeout_s=5)
    assert result.exit_code == 0
    assert result.output_tail == "123\n"
    assert not sleeps


def test_posix_tool_invocation_preserves_the_name_of_an_external_link(tmp_path, monkeypatch):
    work = tmp_path / "workspace"
    work.mkdir()
    target = tmp_path / "interpreter"
    target.write_text('#!/bin/sh\nprintf "%s" "$0"\n')
    target.chmod(0o700)
    alias = tmp_path / "other-name"
    alias.symlink_to(target)
    monkeypatch.setenv("PATH", str(tmp_path))
    command = native._executable([alias.name, "1"], work)
    assert command == [str(alias), "1"]
    result = process.run_process(command, cwd=work, env={}, timeout_s=5)
    assert Path(result.output_tail).name == alias.name
    alias.unlink()
    alias.symlink_to(work / "from-project")
    (work / "from-project").write_text("untrusted")
    with pytest.raises(EngineError):
        native._executable([alias.name], work)


def test_linux_canary_passes_paths_as_arguments(tmp_path, monkeypatch):
    scratch = tmp_path / 'project folder "ü"'
    seen = []

    def run(argv, **kwargs):
        seen.append(argv)
        return process.ProcResult(1, False, False, 0, "", 0, None)

    monkeypatch.setattr(native, "_bwrap", lambda: "/fake/bwrap")
    monkeypatch.setattr(native, "run_process", run)
    native._probe_linux("low", scratch, {})
    command = seen[0]
    script = command[command.index("-c") + 1]
    assert str(scratch) not in script
    assert str(scratch / "root" / "in") in command
    assert str(scratch / "outside" / "out") in command

@pytest.mark.parametrize("exit_code", [0, 7])
def test_process_group_disappears_during_teardown(tmp_path, monkeypatch, exit_code):
    calls = []

    def teardown(pid, sig):
        calls.append((pid, sig))
        if len(calls) == 1:
            raise PermissionError("group is disappearing")
        raise ProcessLookupError

    monkeypatch.setattr(process.os, "killpg", teardown)
    result = process.run_process([sys.executable, "-c", f"raise SystemExit({exit_code})"],
                                 cwd=tmp_path, env=process.scrubbed_env(os.environ, []), timeout_s=5)
    assert len(calls) == 2 and calls[0] == calls[1]
    assert result.exit_code == exit_code


def test_persistent_group_error_is_reported_as_cleanup_failure(tmp_path, monkeypatch):
    def teardown(pid, sig):
        raise PermissionError
    monkeypatch.setattr(process.os, "killpg", teardown)
    with pytest.raises(EngineError) as failure:
        process.run_process([sys.executable, "-c", "pass"], cwd=tmp_path,
                            env=process.scrubbed_env(os.environ, []), timeout_s=5)
    assert failure.value.code == "process_cleanup_failed"
