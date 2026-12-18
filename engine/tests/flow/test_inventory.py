"""The manifest controls the private Git baseline, including ignored tracked files."""
import os
import subprocess

from scranton_pipeline.config import EngineConfig
from scranton_pipeline.runner import resume, start
from scranton_pipeline.tools.process import scrubbed_env


def test_tracked_ignored_file_reaches_both_gates_and_only_the_approved_bytes_change(case):
    source = case["source"]
    env = scrubbed_env(os.environ, (), {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull})

    def git(*args: str) -> bytes:
        return subprocess.run(["git", *args], cwd=source, env=env, check=True, capture_output=True).stdout

    git("init", "--template=")
    (source / ".gitignore").write_bytes(b"calculator.py\nignored.txt\n")
    (source / ".gitattributes").write_bytes(b"*.py text eol=lf ident\n")
    ignored = source / "ignored.txt"
    ignored.write_bytes(b"private local scratch")
    file = source / "calculator.py"
    original = b"# $Id$\r\ndef add(a, b):\r\n    return a - b\r\n"
    file.write_bytes(original)
    git("add", "-f", "--", "calculator.py")
    index = git("ls-files", "--stage", "-z")
    status = start(source=source, task="Fix addition", cfg=EngineConfig.model_validate(case["cfg"]),
                   run_root=case["root"], run_id="snapshot01", delivery="apply", trust_host=True)
    run = case["root"] / status.run_id
    for gate in ("plan", "delivery"):
        assert status.status == "awaiting_approval", status.failure
        assert status.pending["gate"] == gate
        assert file.read_bytes() == original
        if gate == "delivery":
            assert status.checks and all(c["status"] == "passed" for c in status.checks)
            diff = (run / "delivery/candidate.diff").read_bytes()
            assert b"return a + b" in diff and b"private local scratch" not in diff
        status = resume(run, gate=gate, digest=status.pending["digest"], decision="approve", trust_host=True)
    assert status.status == "succeeded", status.failure
    assert file.read_bytes() == original.replace(b"a - b", b"a + b")
    assert ignored.read_bytes() == b"private local scratch"
    assert git("ls-files", "--stage", "-z") == index
