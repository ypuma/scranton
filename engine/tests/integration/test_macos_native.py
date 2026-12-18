"""Real macOS checks against the same adapter used by the desktop supervisor."""
import json
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from scranton_pipeline.config import SandboxConfig
from scranton_pipeline.demo.fixture import demo_python
from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools import native_sandbox as native
from scranton_pipeline.tools.native_sandbox import BINDING, NativeSandbox, probe_native
from scranton_pipeline.tools.process import StopSignal

pytestmark = pytest.mark.skipif(sys.platform != "darwin" or not shutil.which("node") or
                                not Path("/usr/bin/sandbox-exec").is_file(), reason="macOS with Node and sandbox-exec")


@pytest.fixture
def paths(tmp_path, monkeypatch):
    folder = tmp_path / 'App "Ü" space'
    private = folder / "credentials"
    private.mkdir(parents=True)
    (private / "sample").write_text("private")
    home = folder / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("SCRANTON_CREDENTIALS_DIR", str(private))
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_TEST", "fixture-key")
    monkeypatch.setenv("NODE_OPTIONS", "never-export")
    node = Path(shutil.which("node")).resolve()
    script = Path(__file__).resolve().parents[3] / "tools" / "pipeline-sandbox.js"
    monkeypatch.setenv(BINDING, json.dumps([str(node), str(script)]))
    return folder


def make_box(base, mode="low"):
    run = base / "projects" / "p1" / "chats" / "c1" / "pipeline" / "runs" / "abcdef01"
    workspace = base / "workspaces" / "abc"
    box = NativeSandbox(SandboxConfig(mode="scranton", windows_mode=mode), workspace, run)
    box.allocate()
    return box


def execute(box, argv, **options):
    return box.run(argv, timeout_s=options.pop("timeout_s", 5), log_path=box.control.parent / "result.log", **options)


@pytest.mark.parametrize("mode", ["low", "strict"])
def test_profile_canary_and_status(paths, mode):
    result = probe_native(mode, paths / "probe")
    assert result == {"protocol": 1, "available": True, "backend": "seatbelt", "windows_mode": mode,
                      "check_network": "none", "setup_network_allowed": mode == "low", "reason": None}
    assert not list((paths / "probe").iterdir())
    box = make_box(paths, mode)
    assert box.describe() == {"mode": "scranton", "backend": "seatbelt", "windows_mode": mode,
                              "isolated": True, "check_network": "none", "setup_network": False, "image": None}


def test_missing_runner_and_malformed_policy_fail_closed(paths, monkeypatch):
    monkeypatch.delenv(BINDING)
    assert "runner_missing" in probe_native("low", paths / "probe")["reason"]
    fake = paths / "runner.py"
    fake.write_text("print('{\"protocol\":1,\"check\":\"bad\",\"setup\":null}')\n")
    monkeypatch.setenv(BINDING, json.dumps([sys.executable, str(fake)]))
    assert not probe_native("strict", paths / "probe")["available"]


def test_private_workspace_temp_and_outside_controls(paths):
    box = make_box(paths)
    sibling = box.workspace.with_name("another")
    sibling.mkdir()
    files = [paths / "credentials" / "sample", paths / "home" / "sample", sibling / "sample",
             box.control.parent / "status.json", box.control / "test-state", paths / "other"]
    for file in files:
        file.write_text("outside")
    result = execute(box, ["/bin/sh", "-ec",
        ('printf "ok" > in; printf "ok" > "$TMPDIR/cache"; test -z "$SCRANTON_PIPELINE_KEY_TEST"; '
        'test -z "$NODE_OPTIONS"; test -z "$SCRANTON_PIPELINE_NATIVE_COMMAND"; '
        'for file; do if /bin/cat "$file" >/dev/null 2>&1; then exit 11; fi; '
        'if (echo changed > "$file") 2>/dev/null; then exit 12; fi; done; '
        'if /bin/ls .. >/dev/null 2>&1; then exit 13; fi; printf "%s" "$TMPDIR"'),
        "check", *map(str, files)])
    assert result.exit_code == 0, result.output_tail
    assert (box.workspace / "in").read_text() == "ok"
    assert not Path(result.output_tail).exists()
    assert all(f.read_text() == "outside" for f in files)
    assert not list(box.control.glob("call-*"))
    assert execute(box, ["/bin/sh", "-c", 'test ! -e "$TMPDIR/cache"']).exit_code == 0
    box.cleanup()
    assert all(f.read_text() == "outside" for f in files)


def test_sandboxed_demo_from_a_private_development_interpreter(paths, monkeypatch):
    clt = Path("/Library/Developer/CommandLineTools/usr/bin/python3")
    if not clt.is_file():
        pytest.skip("Command Line Tools Python not present")
    box = make_box(paths, "strict")
    hidden = paths / "home" / "venv" / "bin" / "python"
    monkeypatch.setattr(sys, "executable", str(hidden))
    assert demo_python("host") == str(hidden)
    assert demo_python("docker") == "python"
    command = demo_python("scranton")
    assert command == str(clt)
    (box.workspace / "test_demo.py").write_text("import unittest\nclass Test(unittest.TestCase):\n    def test_one(self): self.assertEqual(2+3, 5)\n")
    result = execute(box, [command, "-m", "unittest", "-q"])
    assert result.exit_code == 0 and "Ran 1 test" in result.output_tail


def test_sandboxed_demo_keeps_its_bundled_interpreter(paths, monkeypatch):
    bundle = paths / "Scranton.app" / "Contents"
    node = bundle / "MacOS" / "scranton-node"
    python = bundle / "Resources" / "app" / "engine-runtime" / "python" / "bin" / "python3"
    node.parent.mkdir(parents=True)
    node.touch()
    monkeypatch.setenv(BINDING, json.dumps([str(node), json.loads(os.environ[BINDING])[1]]))
    monkeypatch.setattr(sys, "executable", str(python))
    assert demo_python("scranton") == str(python.resolve())


def test_native_executables_and_real_exit_codes(paths):
    box = make_box(paths)
    (box.workspace / "index.js").write_text("console.log('ran node')")
    (box.workspace / "package.json").write_text('{"name":"sample","scripts":{"test":"node index.js"}}')
    node = json.loads(os.environ[BINDING])[0]
    commands = [([node, "index.js"], "ran node"), (["/bin/sh", "-c", "echo shell"], "shell")]
    if Path("/Library/Developer/CommandLineTools/usr/bin/git").is_file():
        commands.append((["/usr/bin/git", "--version"], "git version"))
    if Path("/opt/homebrew/bin/npm").exists():
        commands.append((["/opt/homebrew/bin/npm", "test"], "ran node"))
    python = Path(sys.executable).resolve()
    if python.parts[1] in {"Applications", "opt", "Library", "usr"}:
        commands.append(([str(python), "-c", "import unittest;print('ran python')"], "ran python"))
    for argv, message in commands:
        result = execute(box, argv, timeout_s=12)
        assert result.exit_code == 0, result.output_tail
        assert message in result.output_tail
    for code in (1, 65, 71, 124, 125):
        result = execute(box, ["/bin/sh", "-c", f"exit {code}"])
        assert result.exit_code == code
    bad = paths / "not-executable"
    bad.write_text("not executable")
    with pytest.raises(EngineError) as error:
        execute(box, [str(bad)])
    assert error.value.code == "sandbox_failed"


@pytest.mark.parametrize("mode", ["low", "strict"])
def test_local_socket_checks_and_explicit_setup_network(paths, mode):
    box = make_box(paths, mode)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(0.2)
        argv = ["/usr/bin/nc", "-G", "1", "-z", "127.0.0.1", str(listener.getsockname()[1])]
        assert execute(box, argv).exit_code != 0
        assert execute(box, argv, writable_state=True).exit_code != 0
        with pytest.raises(EngineError, match="network|policy"):
            execute(box, argv, network=True)
        with pytest.raises(TimeoutError):
            listener.accept()
        if mode == "low":
            assert execute(box, argv, network=True, writable_state=True).exit_code == 0
            listener.accept()[0].close()
        else:
            with pytest.raises(EngineError, match="network|policy"):
                execute(box, argv, network=True, writable_state=True)
            with pytest.raises(TimeoutError):
                listener.accept()


@pytest.mark.parametrize("cancel", [True, False])
def test_timeout_or_cancellation_stops_the_process_group(paths, cancel):
    box = make_box(paths)
    stop = StopSignal(paths / "cancel")
    timer = threading.Timer(0.5, stop.request_suspend)
    if cancel:
        timer.start()
    try:
        result = execute(box, ["/bin/sh", "-c", 'echo $$ > parent; /bin/sleep 15 & echo $! > child; wait'],
                         stop=stop, timeout_s=5 if cancel else 0.5)
    finally:
        timer.cancel()
    assert result.stopped is cancel
    assert result.timed_out is not cancel
    assert result.duration_s < 3
    for member in ("child", "parent"):
        pid = int((box.workspace / member).read_text())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    assert not list(box.control.glob("call-*"))


def test_lane_preserves_private_root_identity_and_permissions(paths):
    from scranton_pipeline.nodes.parallel import copy_workspace
    source = paths / "source"
    source.mkdir(mode=0o755)
    source.chmod(0o755)
    (source / "test.py").write_text("ok")
    (source / "lib").mkdir()
    (source / "lib" / "module.py").write_text("ok")
    os.utime(source, (1000000000, 1000000000))
    box = NativeSandbox(SandboxConfig(), paths / "workspaces" / "lane", paths / "run")
    copy_workspace(source, box.workspace, box)
    box.verify_ownership()
    assert stat.S_IMODE(box.workspace.stat().st_mode) == 0o700
    assert execute(box, ["/bin/cat", "lib/module.py", "test.py"]).output_tail == "okok"


def test_swapped_workspace_fails_even_with_a_cached_profile(paths):
    box = make_box(paths)
    assert execute(box, ["/usr/bin/true"]).exit_code == 0
    original = box.workspace.with_name("previous")
    box.workspace.rename(original)
    shutil.copytree(original, box.workspace)
    with pytest.raises(EngineError) as error:
        execute(box, ["/usr/bin/touch", "should-not-exist"])
    assert error.value.code == "sandbox_failed"
    assert not (box.workspace / "should-not-exist").exists()

def test_termination_of_owner_stops_a_quiet_command(paths):
    box = make_box(paths)
    program = """
from pathlib import Path
import sys
from scranton_pipeline.tools.native_sandbox import NativeSandbox
from scranton_pipeline.config import SandboxConfig
work, directory = map(Path, sys.argv[1:])
box = NativeSandbox(SandboxConfig(), work, directory)
box.run(["/bin/sh", "-ec", 'echo $$ > leader; /bin/sleep 15 & echo $! > worker; wait'],
        timeout_s=10,log_path=directory / "crash.log")
"""
    env = {**os.environ, "PYTHONPATH": str(Path(native.__file__).resolve().parents[2])}
    owner = subprocess.Popen([sys.executable, "-c", program, str(box.workspace), str(box.control.parent)], env=env)
    leader = None
    try:
        until = time.monotonic() + 5
        worker = box.workspace / "worker"
        while not worker.exists() or not worker.read_text().strip():
            assert owner.poll() is None and time.monotonic() < until
            time.sleep(.01)
        leader = int((box.workspace / "leader").read_text())
        assert leader != os.getpgrp() and os.getpgid(leader) == leader
        members = (leader, int(worker.read_text()))
        owner.kill()
        owner.wait(timeout=2)
        until = time.monotonic() + 1
        for pid in members:
            while True:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                assert time.monotonic() < until, f"process {pid} outlived its owner"
                time.sleep(.01)
    finally:
        if owner.poll() is None:
            owner.kill()
            owner.wait(timeout=2)
        if leader is not None and leader != os.getpgrp():
            try:
                os.killpg(leader, signal.SIGKILL)
            except ProcessLookupError:
                pass
        box.cleanup()
    assert not list(box.control.glob("call-*"))
    assert execute(box, ["/usr/bin/true"]).exit_code == 0


def test_mac_environment_and_arguments(paths, monkeypatch):
    box = make_box(paths)
    for name in ("LANG", "LC_CTYPE", "LC_ALL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
    phrase = 'Ü ü 😄'
    result = execute(box, ["/bin/sh", "-ec", 'printf "%s" "$1" | /usr/bin/wc -m', "check", phrase])
    assert int(result.output_tail.strip()) == len(phrase)
    value = 'Ü "$HOME" ; $(echo NO) \'quotes\' *\n+'
    assert execute(box, ["/usr/bin/printf", "%s", value]).output_tail == value
    assert execute(box, ["/bin/sh", "-ec", 'if read -r line; then exit 1; fi']).exit_code == 0


def test_node_without_manifest_and_without_parent_reads(paths):
    box = make_box(paths)
    (box.workspace.parent / "package.json").write_text("private invalid manifest")
    (box.workspace / "standalone.js").write_text("console.log('ran node')")
    result = execute(box, [json.loads(os.environ[BINDING])[0], "standalone.js"])
    assert result.exit_code == 0, result.output_tail
    assert result.output_tail == "ran node\n"
    assert execute(box, ["/bin/cat", "../package.json"]).exit_code != 0


def test_keep_valid_payload_errors_and_diagnose_unreadable_tools(paths):
    box = make_box(paths)
    script = paths / "outside.sh"
    script.write_text("#!/bin/sh\necho 'should never run'\n")
    script.chmod(0o700)
    for tail in (2, 2048):
        result = execute(box, ["/bin/sh", "-c", "echo 'sandbox-exec: fixture'; exit 7"], tail_bytes=tail)
        assert result.exit_code == 7
        assert result.output_tail == "sandbox-exec: fixture\n"[-tail:]
        with pytest.raises(EngineError, match="read|access"):
            execute(box, [str(script)], tail_bytes=tail)


def test_backdating_root_keeps_workspace_identity_and_protects_marker(paths):
    box = make_box(paths)
    assert execute(box, ["/usr/bin/touch", "-t", "200001010000", "."]).exit_code == 0
    assert execute(box, ["/usr/bin/true"]).exit_code == 0
    native._mac_profiles.cache_clear()
    assert execute(box, ["/usr/bin/true"]).exit_code == 0
    marker = box.workspace / ".scranton-sandbox-owned"
    assert execute(box, ["/usr/bin/touch", "-t", "200001010000", str(marker)]).exit_code != 0
    assert execute(box, ["/bin/rm", "-f", str(marker)]).exit_code != 0
    assert execute(box, ["/usr/bin/true"]).exit_code == 0
    # A host-side change must fail closed even on a cache hit.
    marker.write_text("same inode")
    with pytest.raises(EngineError):
        execute(box, ["/usr/bin/true"])


def test_read_only_cache_cleanup_stays_local(paths):
    from scranton_pipeline.nodes.parallel import remove_lane
    box = make_box(paths)
    target = paths / "private"
    target.write_text("private")
    target.chmod(0o400)
    for name in ("call-leftover", "lane"):
        folder = box.control / name
        cache = folder / "cache"
        cache.mkdir(parents=True)
        (cache / "dep").write_text("cached")
        (cache / "link").symlink_to(target)
        cache.chmod(0o555)
        try:
            if name == "lane":
                remove_lane(folder)
            else:
                (folder / "record.json").write_text("untrusted")
                box.cleanup()
            assert not folder.exists()
        finally:
            if cache.exists():
                cache.chmod(0o700)
        assert stat.S_IMODE(target.stat().st_mode) == 0o400 and target.read_text() == "private"


@pytest.mark.parametrize("cancel", [True, False])
def test_cold_policy_has_a_separate_cancellable_deadline(paths, monkeypatch, cancel):
    box = make_box(paths)
    wrapper = paths / "delayed.py"
    wrapper.write_text("import json, os, sys, time\ntime.sleep(2 if os.path.exists('slow') else .4)\n"
                       f"cmd = {os.environ[BINDING]}\nos.execv(cmd[0], [*cmd, *sys.argv[1:]])\n")
    monkeypatch.setenv(BINDING, json.dumps([sys.executable, str(wrapper)]))
    stop = StopSignal(paths / "cancel")
    timer = threading.Timer(.15, stop.request_suspend)
    if cancel:
        (box.control / "slow").touch()
        timer.start()
    start = time.monotonic()
    try:
        result = execute(box, ["/usr/bin/touch", "dispatched"], stop=stop, timeout_s=.3)
    finally:
        timer.cancel()
    if cancel:
        assert result.stopped and not result.timed_out
        assert time.monotonic() - start < 1.5
    else:
        assert result.exit_code == 0
    assert (box.workspace / "dispatched").exists() is not cancel

@pytest.mark.parametrize("code", [65, 71])
def test_sandbox_diagnostics_need_independent_confirmation(paths, code):
    box = make_box(paths)
    r = execute(box, ["/bin/sh", "-ec", f"echo 'sandbox-exec: job'; exit {code}"], tail_bytes=1)
    assert r.exit_code == code and r.output_tail == "\n"


def test_invalid_profile_is_infrastructure_and_kept_out_of_log(paths, monkeypatch):
    box = make_box(paths)
    from scranton_pipeline.tools.seatbelt import Profiles
    broken = Profiles("(version 1)(deny default)(PRIVATE_ERROR_SENTINEL)", None)
    monkeypatch.setattr(native, "_mac_profiles", lambda *args, **kwargs: broken)
    with pytest.raises(EngineError, match="policy") as caught:
        execute(box, ["/usr/bin/touch", "never"], tail_bytes=1)
    assert caught.value.code == "sandbox_failed"
    assert not (box.workspace / "never").exists()
    assert "PRIVATE_ERROR_SENTINEL" not in (box.control.parent / "result.log").read_text()


def test_cleanup_failure_does_not_replace_payload_result(paths, monkeypatch):
    from scranton_pipeline.tools import seatbelt
    box = make_box(paths)

    def fail_cleanup(path):
        raise OSError("fake failure")

    with monkeypatch.context() as patch:
        patch.setattr(seatbelt, "remove_tree", fail_cleanup)
        for code in (0, 7):
            assert execute(box, ["/bin/sh", "-c", f"exit {code}"]).exit_code == code
    assert len(list(box.control.glob("call-*"))) == 2
    box.cleanup()
    assert not list(box.control.glob("call-*"))

@pytest.mark.parametrize("use_clone", [True, False])
def test_probe_rebuilds_an_owned_copy_on_every_arm(paths, monkeypatch, use_clone):
    from scranton_pipeline.demo.fixture import config
    from scranton_pipeline.nodes.common import Dependencies
    from scranton_pipeline.nodes.probe import probe
    from scranton_pipeline.observability import EventLog, UsageLedger
    from scranton_pipeline.tools.git import WorkspaceRepo
    from scranton_pipeline.tools.secrets import Redactor

    if not use_clone:
        monkeypatch.setattr("scranton_pipeline.tools.workspace._clone", None)
    box = make_box(paths, "strict")
    source = box.workspace
    run = box.control.parent
    repo = WorkspaceRepo.init(source, run / "git")
    (source / "value").write_text("old")
    base = repo.commit_all("baseline")
    (source / "value").write_text("new")
    (source / "test_value.py").write_text("# changed test")
    head = repo.commit_all("head")
    (source / "generated").write_text("ready")
    command = ["/bin/sh", "-ec",
               ('test -z "$SCRANTON_PIPELINE_KEY_TEST"; test ! -f dirty; touch dirty; '
                'test -r test_value.py; test "$(/bin/cat generated)" = ready; '
                'echo visited; test "$(/bin/cat value)" = new')]
    cfg = config(run, sandbox="scranton", windows_mode="strict")
    cfg = cfg.model_copy(update={"checks": [cfg.checks[0].model_copy(update={"argv": command})]})
    deps = Dependencies(cfg, run, source, None, UsageLedger(run / "usage.jsonl"),
                        EventLog(run / "events.jsonl", "abcdef01", Redactor()),
                        StopSignal(run / "cancel"), Redactor())
    state = {"workspace": {"base_commit": base, "head_commit": head}}
    criterion = {"checks": ["unit"], "state": "met_not_demonstrated"}
    outcome = probe(state, deps, [criterion])
    assert outcome["status"] == "demonstrated", outcome
    assert criterion["by"] == "probe"
    logs = list((run / "artifacts/logs").glob("probe-*-unit.log"))
    assert len(logs) == 4 and all("visited" in log.read_text() for log in logs)
    assert not (source / "dirty").exists()
    assert not list(source.parent.glob("*-probe*"))
    assert not (run / "probe-git").exists()
    box.verify_ownership()

def test_resume_after_a_temporary_backend_outage(paths, monkeypatch):
    from scranton_pipeline import runner
    from scranton_pipeline.demo.fixture import config
    from scranton_pipeline.observability import iter_rows

    run = paths / "runs" / "preflight01"
    cfg = config(run, sandbox="scranton", windows_mode="strict")
    status = runner.start(source=run / "demo-source", cfg=cfg, task="Fix addition", run_root=run.parent,
                          run_id=run.name, workspace_root=paths / "copies", delivery="apply", demo=True)
    assert status.pending["gate"] == "plan"

    def unavailable(self):
        raise native.failure("launch")

    request = {"gate": "plan", "digest": status.pending["digest"], "decision": "approve"}
    with monkeypatch.context() as patch:
        patch.setattr(NativeSandbox, "preflight", unavailable)
        retry = runner.resume(run, **request)
    assert retry.status == "awaiting_approval"
    assert retry.pending == status.pending and retry.failure["code"] == "sandbox_failed"
    assert retry.usage == status.usage
    assert not [r for r in iter_rows(run / "events.jsonl") if r["type"] == "gate_decided"]
    delivery = runner.resume(run, **request)
    assert delivery.pending["gate"] == "delivery" and not delivery.failure
    final = runner.resume(run, gate="delivery", digest=delivery.pending["digest"], decision="approve")
    assert final.status == "succeeded" and final.delivery["applied"]
    rows = list(iter_rows(run / "events.jsonl"))
    assert [r["data"]["gate"] for r in rows if r["type"] == "gate_waiting"] == ["plan", "delivery"]
    assert [r["data"]["gate"] for r in rows if r["type"] == "gate_decided"] == ["plan", "delivery"]
    assert sum(r["type"] == "node_finished" and r["node"] == "prepare_workspace" for r in rows) == 1
