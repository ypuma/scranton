"""Real bubblewrap boundary checks for the Linux Pipeline sandbox; skipped where it cannot run."""
import os
import shutil
import socket
import sys
from pathlib import Path

import pytest

from scranton_pipeline.config import SandboxConfig
from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools.fs import SANDBOX_MARKER
from scranton_pipeline.tools.native_sandbox import NativeSandbox, bubblewrap_argv, probe_native

pytestmark = pytest.mark.skipif(sys.platform != "linux" or shutil.which("bwrap") is None, reason="needs Linux bubblewrap")


@pytest.fixture
def box(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[NativeSandbox, Path]:
    home = tmp_path / "home"
    (home / ".ssh").mkdir(parents=True)
    (home / ".ssh" / "id_test").write_text("private key")
    (home / ".netrc").write_text("machine example password secret")
    data = tmp_path / "data"
    run_dir = data / "projects" / "p1" / "chats" / "c1" / "pipeline" / "runs" / "r1"
    run_dir.mkdir(parents=True)
    other = data / "projects" / "p2" / "chats" / "c2" / "hive"
    other.mkdir(parents=True)
    (other / "inbox.md").write_text("another chat's task")
    workspaces = data / "pipeline-workspaces"
    workspaces.mkdir()
    (workspaces / "otherrun").mkdir()
    (workspaces / "otherrun" / "file.txt").write_text("another run")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-not-leak")
    sandbox = NativeSandbox(SandboxConfig(mode="scranton"), workspaces / "r1", run_dir)
    sandbox.allocate()
    return sandbox, tmp_path


def sh(sandbox: NativeSandbox, tmp: Path, script: str, *, network: bool = False) -> tuple[int | None, str]:
    log = tmp / "log.txt"
    result = sandbox.run(["sh", "-c", script], timeout_s=30, log_path=log, network=network)
    return result.exit_code, log.read_text(encoding="utf-8", errors="replace") if log.exists() else result.output_tail


def test_probe_reports_bubblewrap_for_both_modes(tmp_path: Path) -> None:
    for mode, setup_network in (("low", True), ("strict", False)):
        result = probe_native(mode, tmp_path / mode)  # type: ignore[arg-type]
        assert result == {"protocol": 1, "available": True, "backend": "bubblewrap", "windows_mode": mode,
                          "check_network": "none", "setup_network_allowed": setup_network, "reason": None}


def test_allocation_is_an_empty_private_directory_with_the_marker(box: tuple[NativeSandbox, Path]) -> None:
    sandbox, _ = box
    assert {p.name for p in sandbox.workspace.iterdir()} == {SANDBOX_MARKER}
    assert (sandbox.workspace.stat().st_mode & 0o777) == 0o700
    sandbox.verify_ownership()


def test_checks_write_only_inside_the_workspace(box: tuple[NativeSandbox, Path]) -> None:
    sandbox, tmp = box
    code, _ = sh(sandbox, tmp, "echo ok > inside.txt")
    assert code == 0 and (sandbox.workspace / "inside.txt").read_text() == "ok\n"
    for target in (tmp / "escaped.txt", Path(os.environ["HOME"]) / "escaped.txt", sandbox.control / "escaped.txt"):
        code, _ = sh(sandbox, tmp, f"echo bad > {target}")
        assert code != 0 and not target.exists(), target


def test_credentials_other_chats_and_other_runs_are_hidden(box: tuple[NativeSandbox, Path]) -> None:
    sandbox, tmp = box
    home, data = Path(os.environ["HOME"]), tmp / "data"
    for secret in (home / ".ssh" / "id_test", home / ".netrc", data / "projects" / "p2" / "chats" / "c2" / "hive" / "inbox.md",
                   data / "pipeline-workspaces" / "otherrun" / "file.txt"):
        code, output = sh(sandbox, tmp, f"cat {secret} 2>/dev/null")
        assert "private key" not in output and "secret" not in output and "another" not in output, secret
    code, output = sh(sandbox, tmp, "env")
    assert code == 0 and "sk-should-not-leak" not in output and "OPENAI_API_KEY" not in output


def test_checks_have_no_network_and_strict_refuses_setup_network(box: tuple[NativeSandbox, Path]) -> None:
    sandbox, tmp = box
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        port = server.getsockname()[1]
        probe = f"import socket; socket.create_connection(('127.0.0.1', {port}), 3)"
        assert sandbox.run([sys.executable, "-c", probe], timeout_s=30, log_path=tmp / "off.txt").exit_code != 0
        assert sandbox.run([sys.executable, "-c", probe], timeout_s=30, log_path=tmp / "on.txt", network=True).exit_code == 0
    strict = NativeSandbox(SandboxConfig(mode="scranton", windows_mode="strict"), sandbox.workspace, sandbox.control.parent)
    with pytest.raises(EngineError):
        strict.run(["true"], timeout_s=10, log_path=tmp / "strict.txt", network=True)


def test_argv_masks_before_binding_the_workspace_back(tmp_path: Path) -> None:
    root = tmp_path / "ws" / "run"
    root.mkdir(parents=True)
    argv = bubblewrap_argv("/usr/bin/bwrap", root=root, argv=["true"], network=False, masked=[root.parent])
    assert argv.index("--unshare-net") < argv.index("--ro-bind")
    assert argv.index(str(root.parent)) < argv.index("--bind")
    assert argv[argv.index("--bind") + 1:argv.index("--bind") + 3] == [str(root), str(root)]
