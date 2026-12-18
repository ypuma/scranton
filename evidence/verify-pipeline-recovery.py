#!/usr/bin/env python3
"""Crash real Pipeline demos around their human approvals, without live models.

Run with the engine environment and PYTHONPATH=engine/src on a POSIX host.
Only the child patches hooks. The parent reopens the durable run normally.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from pathlib import Path

from scranton_pipeline import observability, runner
from scranton_pipeline.demo import fixture


def decide(run: Path, status, decision: str):
    return runner.resume(run, gate=status.pending["gate"], digest=status.pending["digest"],
                         decision=decision, trust_host=True, comment="intent " + decision)


def crash(run: Path, stage: str, cut: str, choice: str, *, native: bool):
    write, emit = runner.write_status, runner.EventLog.emit
    put, writes, replace = runner.SqliteSaver.put, runner.SqliteSaver.put_writes, os.replace
    active = "start"
    resumed = threading.Event()

    def hit(point):
        if active == stage and point == cut:
            os.kill(os.getpid(), signal.SIGKILL)

    def publish(path, status):
        if status.status == "running":
            hit("before-running")
        write(path, status)
        hit(status.status)

    def event(self, event_type, **data):
        if event_type == "gate_decided" and active == stage and cut in ("gate_decided", "resume-committed"):
            # SqliteSaver schedules writes on other threads. Stop before the
            # approving node returns so the next checkpoint cannot win the race.
            assert resumed.wait(10)
        value = emit(self, event_type, **data)
        hit(event_type)
        return value

    def checkpoint(self, config, saved, meta, *args, **kwargs):
        result = put(self, config, saved, meta, *args, **kwargs)
        step = meta.get("step")
        if step in (-1, 0):
            hit("input" if step == -1 else "initial")
        if f"{active}_approval" in saved["channel_values"]:
            hit("approved")
        return result

    def pending(self, config, changes, *args, **kwargs):
        result = writes(self, config, changes, *args, **kwargs)
        for channel, _ in changes:
            if channel == "__interrupt__":
                hit("interrupt")
            if channel == "__resume__":
                hit("resume-committed")
                resumed.set()
        return result

    def install(src, dst, *args, **kwargs):
        result = replace(src, dst, *args, **kwargs)
        if Path(dst) == run / "run.json":
            hit("run-file")
        if Path(dst) == run / "workspace" / "calculator.py":
            hit("copy")
        if Path(dst) == run / "demo-source" / "calculator.py":
            hit("file")
        if Path(dst) == run / "delivery" / "apply-journal.json":
            hit(json.loads(Path(dst).read_bytes())["state"])
        if Path(dst) == run / "delivery" / "final-status.json":
            hit("reply-receipt")
        if Path(dst) == run / "status.json" and json.loads(Path(dst).read_bytes())["status"] in runner.TERMINAL:
            hit("terminal")
        return result

    if cut == "decision-receipt":
        from scranton_pipeline.recovery import Gate
        save = Gate.record

        def record(self, directory, answer):
            save(self, directory, answer)
            hit("decision-receipt")

        Gate.record = record
    runner.write_status, runner.EventLog.emit = publish, event
    runner.SqliteSaver.put, runner.SqliteSaver.put_writes, os.replace = checkpoint, pending, install
    cfg = fixture.config(run, sandbox="scranton" if native else "host", windows_mode="strict")
    cfg = cfg.model_copy(update={"conversation": stage == "chat"})
    status = runner.start(source=run / "demo-source", task="Fix addition", cfg=cfg, run_root=run.parent,
                          run_id=run.name, delivery="apply", demo=True, trust_host=True)
    for active in ("plan", "delivery"):
        assert status.pending["gate"] == active
        if stage == "chat" and active == "delivery":
            active = "chat"
        resumed.clear()
        status = decide(run, status, choice if stage == active else "approve")
    raise AssertionError((stage, cut, choice, status.status))


def matrix(extended):
    if extended:
        for point in ("run-file", "copy"):
            for action in ("resume", "cancel"):
                yield "start", point, "approve", action
        for stage in ("plan", "delivery"):
            for choice in ("approve", "reject"):
                yield stage, "decision-receipt", choice, "resume"
            yield stage, "decision-receipt", "approve", "cancel"
    for point in ("run_started", "running", "input", "initial"):
        for action in ("resume", "cancel"):
            yield "start", point, "approve", action
    for stage in ("start", "plan"):
        for point in ("interrupt", "gate_waiting", "awaiting_approval"):
            yield stage, point, "approve", "resume"
    for stage in ("plan", "delivery"):
        for point in ("run_resumed", "running", "resume-committed", "gate_decided", "approved"):
            for choice in ("approve", "reject"):
                yield stage, point, choice, "resume"
        for point in ("resume-committed", "approved"):
            yield stage, point, "approve", "cancel"
    for point in ("prepared", "file", "complete"):
        for action in ("resume", "cancel"):
            yield "delivery", point, "approve", action
    for point in ("complete", "terminal"):
        yield "delivery", point, "approve", "edit"
    for stage in ("delivery", "chat"):
        for point in ("terminal", "run_finished"):
            yield stage, point, "approve", "resume"
    for point in ("reply-receipt", "run_reply"):
        yield "chat", point, "approve", "resume"


def detached_cases():
    for point in ("decision-receipt", "approved", "prepared", "file", "complete"):
        for action in ("resume", "cancel"):
            yield "delivery", point, "approve", action
    for point in ("prepared", "file", "complete"):
        yield "delivery", point, "approve", "changed"
    for action in ("reject", "approve"):
        yield "delivery", "gate_decided", action, "resume"


def verify(run, stage, point, choice, action, *, extended, detached, native):
    flags = ["--native"] if native else []
    proc = subprocess.run([sys.executable, __file__, "--child", str(run), stage, point, choice, *flags],
                          timeout=60, capture_output=True, text=True)
    if proc.returncode != -signal.SIGKILL:
        raise RuntimeError("missed hook: " + proc.stderr[-250:])
    target = run / "demo-source" / "calculator.py"
    if detached:
        (run / "workspace").rename(run / "moved")
        (run / "artifacts/source_manifest.json").unlink()
        (run / "git/index.lock").write_text("stale index")
        if point == "complete":
            (run / "git/objects").rename(run / "moved-objects")
    if action == "edit":
        target.write_text("# user edited after delivery\n")
    if action == "changed":
        (run / "delivery/candidate.diff").write_text("artifact changed")
    status = runner.status_run(run)
    cancel = action == "cancel" and point != "complete"
    uncommitted = stage == "start" or point in {"run_resumed", "running"}
    gate = "plan" if stage == "start" else "delivery"
    if not uncommitted and point in {"interrupt", "gate_waiting", "awaiting_approval"}:
        uncommitted = True
    if point in {"run_resumed", "running"} and stage == "plan":
        gate = "plan"
    if extended and point in {"run_resumed", "running", "interrupt", "gate_waiting", "awaiting_approval"} and gate in {"plan", "delivery"}:
        if stage != "start" or point != "running":
            assert status.pending and status.pending["gate"] == gate, "status should already show the gate"
    if extended and point in {"decision-receipt", "resume-committed", "gate_decided"}:
        assert not status.pending and status.status == "suspended", "saved answer offered again"
    if action == "cancel":
        status = runner.cancel(run)
    elif not status.pending:
        status = runner.resume(run, trust_host=True)
    if uncommitted and not cancel:
        assert status.pending and status.pending["gate"] == gate, ("missing gate", gate, status.status)
        assert "a - b" in target.read_text()
        status = decide(run, status, choice)
    if status.pending and not cancel:
        assert status.pending["gate"] == "delivery" and stage != "delivery" and choice == "approve", "decision lost"
        status = decide(run, status, "approve")
    expected = "cancelled" if cancel else "rejected" if stage == "plan" and choice == "reject" else "succeeded"
    if action == "changed" and point != "complete":
        expected = "failed"
        assert status.failure and status.failure["code"] == "delivery_changed", status.failure
    assert status.status == expected, (status.status, expected, status.failure)
    assert runner.resume(run, trust_host=True).status == expected
    assert runner.resume(run, trust_host=True).status == expected
    applied = expected == "succeeded" and choice == "approve"
    assert bool((status.delivery or {}).get("applied")) == applied
    expected_text = "# user edited after delivery\n" if action == "edit" else "def add(a, b):\n    return a " + ("+" if applied else "-") + " b\n"
    assert target.read_text() == expected_text, "source"
    if detached:
        assert not (run / "workspace").exists()
        assert (run / "git/index.lock").read_text() == "stale index"
        assert not list((run / "tmp" / "delivery").glob("call-*"))
    rows = list(observability.iter_rows(run / "events.jsonl"))
    counts = Counter(row["type"] for row in rows)
    decisions = [(r["data"]["gate"], r["data"]["decision"]) for r in rows if r["type"] == "gate_decided"]
    assert counts["run_started"] == 1
    assert counts["run_finished"] == 1 and counts["run_reply"] == int(stage == "chat"), "terminal events"
    if not cancel:
        assert decisions == ([("plan", "reject")] if expected == "rejected" else [("plan", "approve"), ("delivery", choice)]), decisions
        assert status.usage["calls"] == (2 if expected == "rejected" else 4), "model replay"
        assert counts["gate_waiting"] == len(decisions), ("gate_waiting", counts["gate_waiting"])
    else:
        assert status.usage["calls"] == {"start": 0, "plan": 2, "delivery": 4}[stage]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--child", nargs=4)
    parser.add_argument("--measure", action="store_true", help="Record a failing comparison without failing the process")
    parser.add_argument("--match", default="")
    parser.add_argument("--extended", action="store_true", help="Include the receipt write and immediate gate recovery")
    parser.add_argument("--detached", action="store_true", help="Move away the worktree and remove the public manifest")
    parser.add_argument("--native", action="store_true", help="Use the configured native runner under strict isolation")
    args = parser.parse_args()
    if args.child:
        crash(Path(args.child[0]), *args.child[1:], native=args.native)
    suite = detached_cases() if args.detached else matrix(args.extended)
    cases = [case for case in suite if args.match in "/".join(case)]
    failed = []
    for case in cases:
        with tempfile.TemporaryDirectory(prefix="gate-recovery-") as tmp:
            try:
                verify(Path(tmp).resolve() / "gates0001", *case, extended=args.extended,
                       detached=args.detached, native=args.native)
            except Exception as exc:
                failed.append([*case, type(exc).__name__, str(exc)[:300]])
                print(failed[-1], file=sys.stderr, flush=True)
    print(json.dumps({"cases": len(cases), "passed": len(cases) - len(failed), "failures": failed}))
    return 0 if cases and (not failed or args.measure) else 1


if __name__ == "__main__":
    sys.exit(main())
