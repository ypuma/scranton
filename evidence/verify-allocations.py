#!/usr/bin/env python3
"""Interrupt real private workspace allocation and removal on a POSIX host.

Run with the engine test Python, PYTHONPATH=engine/src and, for --native,
the same sandbox binding used by the Pipeline demo. No models are involved.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from scranton_pipeline.config import SandboxConfig
from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools import allocations
from scranton_pipeline.tools.fs import SANDBOX_MARKER
from scranton_pipeline.tools.native_sandbox import NativeSandbox


def fixture(directory, slot, kind):
    run = directory / "runs" / "sample123"
    name = run.name + ("" if slot == "main" else "-" + slot)
    root = allocations.Allocation(run, directory / "workspaces" / name, slot)
    box = NativeSandbox(SandboxConfig(windows_mode="strict"), root.workspace, run) if kind == "native" else None
    return root, box


def interrupt(directory, slot, kind, cut):
    root, box = fixture(directory, slot, kind)
    publish, rename, delete, unlink = allocations.write_bytes_atomic, Path.rename, allocations.remove_tree, Path.unlink

    def stop(name):
        if cut == name:
            os.kill(os.getpid(), signal.SIGKILL)

    def publication(path, data):
        assert path == root.receipt
        stop("unpublished")
        publish(path, data)
        stop("published")

    def move(path, target):
        if cut == "swap":
            rename(path, directory / "moved")
            path.mkdir()
            (path / "private").write_text("unchanged")
        result = rename(path, target)
        stop("claimed")
        return result

    def remove(path):
        stop("before-remove")
        (path / SANDBOX_MARKER).unlink()
        stop("after-marker")
        delete(path)
        stop("after-remove")

    def drop(path, *args, **kwargs):
        if path == root.proof:
            stop("before-proof")
        result = unlink(path, *args, **kwargs)
        if path == root.proof:
            stop("after-proof")
        if path == root.receipt:
            stop("after-receipt")
        return result

    with patch.object(allocations, "write_bytes_atomic", publication):
        root.allocate(box)
    (root.workspace / "mine").write_text("temporary")
    stop("populated")
    with patch.object(Path, "rename", move), patch.object(allocations, "remove_tree", remove), patch.object(Path, "unlink", drop):
        try:
            root.remove()
        except EngineError as exc:
            assert exc.code == "workspace_changed"
            stop("swap")
    raise AssertionError(f"Missed interruption {cut}")


def verify(directory, slot, kind, cut, replace):
    root, box = fixture(directory, slot, kind)
    if replace:
        if root.workspace.exists():
            root.workspace.rename(directory / "saved")
        root.workspace.mkdir()
        (root.workspace / "private").write_text("unchanged")
    if replace or cut in {"unpublished", "swap"}:
        if not replace and cut == "unpublished":
            (root.workspace / "private").write_text("unchanged")
        for _ in range(2):
            try:
                root.remove()
            except EngineError as exc:
                assert exc.code == "workspace_changed"
            else:
                raise AssertionError("unowned root was accepted")
            assert (root.workspace / "private").read_text() == "unchanged"
        return "kept"
    root.remove()
    root.remove()
    assert root.available() and not list(root.workspace.parent.glob(".scranton-removed-*"))
    root.allocate(box)
    root.verify()
    if box:
        box.verify_ownership()
    root.remove()
    assert root.available() and not any(root.workspace.parent.iterdir())
    return "recovered"


def main():
    scratch = Path(".scratch/pipeline").resolve()
    scratch.mkdir(parents=True, exist_ok=True)
    total = Counter()
    for kind in (["host", "native"] if "--native" in sys.argv else ["host"]):
        cuts = ["unpublished", "published", "populated", "claimed", "before-remove", "after-marker",
                "after-remove", "after-receipt", "swap"]
        if kind == "native" and sys.platform == "darwin":
            cuts.extend(["before-proof", "after-proof"])
        for slot in ("main", "l2-1", "probe"):
            for cut in cuts:
                for replace in ([False] if cut == "swap" else [False, True]):
                    with tempfile.TemporaryDirectory(dir=scratch) as root:
                        cmd = [sys.executable, __file__, "--child", root, slot, kind, cut]
                        result = subprocess.run(cmd, timeout=60, check=False)
                        assert result.returncode == -signal.SIGKILL, (kind, slot, cut, result.returncode)
                        total[kind, verify(Path(root), slot, kind, cut, replace)] += 1
    print(json.dumps({"cases": sum(total.values()), **{".".join(k): v for k, v in total.items()}}))


if __name__ == "__main__":
    if "--child" in sys.argv:
        interrupt(Path(sys.argv[2]), *sys.argv[3:])
    else:
        main()
