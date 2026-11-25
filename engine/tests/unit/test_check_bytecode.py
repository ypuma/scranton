import os
import sys
from pathlib import Path

from scranton_pipeline.config import SandboxConfig
from scranton_pipeline.tools.sandbox import HostSandbox


def test_same_size_same_second_edit_is_not_verified_against_stale_bytecode(tmp_path: Path, monkeypatch) -> None:
    # A .pyc is "fresh" when source mtime (seconds) and size match, so a check must never leave one behind.
    monkeypatch.delenv("PYTHONDONTWRITEBYTECODE", raising=False)
    monkeypatch.delenv("PYTHONPYCACHEPREFIX", raising=False)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    source = workspace / "calculator.py"
    source.write_text("def add(a, b):\n    return a - b\n", encoding="utf-8")
    (workspace / "check.py").write_text("import calculator\nraise SystemExit(0 if calculator.add(2, 3) == 5 else 1)\n", encoding="utf-8")
    sandbox = HostSandbox(SandboxConfig(mode="host"), workspace)
    argv = [sys.executable, "check.py"]
    assert sandbox.run(argv, timeout_s=30, log_path=tmp_path / "baseline.log").exit_code == 1
    stamp = source.stat().st_mtime_ns
    source.write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    os.utime(source, ns=(stamp, stamp))
    assert sandbox.run(argv, timeout_s=30, log_path=tmp_path / "verify.log").exit_code == 0
    assert not list(workspace.rglob("*.pyc"))
