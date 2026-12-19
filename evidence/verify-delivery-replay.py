"""Exercise two successive process deaths in an apply or rollback. POSIX only.

Uses the same files and fault points as verify-source-delivery.py. This also
checks the identity of editor saves and compares both recovery receipts.
"""
import argparse
import collections
import hashlib
import json
import os
import runpy
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

harness = Path(__file__).with_name("verify-source-delivery.py")
fixture = SimpleNamespace(**runpy.run_path(str(harness)))
before, after, modes = fixture.BEFORE, fixture.AFTER, fixture.MODES
prefix = [
    "saved-prepared", "sync-a", "before-apply-a", "after-apply-a",
    "before-apply-b", "after-apply-b", "sync-c", "before-apply-c", "after-apply-c"
]
finish = ["sync-d", "before-apply-d", "after-apply-d", "saved-complete"]
rollback = [
    "saved-rolling_back", "before-undo-c", "after-undo-c", "undo-sync-b", "before-undo-b",
    "after-undo-b", "undo-sync-a", "before-undo-a", "after-undo-a", "saved-rolled_back"
]
restarts = {}
for sync, stage in (("sync-a", "before-apply-a"), ("sync-c", "before-apply-c"),
                    ("sync-d", "before-apply-d"), ("undo-sync-b", "before-undo-b"),
                    ("undo-sync-a", "before-undo-a")):
    restarts[sync] = restarts[stage] = sync


def pairs(reversing):
    events = prefix + (rollback if reversing else finish)
    for i, first in enumerate(events[:-1]):
        start = i + 1
        if first in restarts:
            start = events.index(restarts[first])
        elif first in ("before-apply-b", "before-undo-c"):
            start = i
        if first in ("before-apply-c", "before-undo-b"):
            yield first, "retry"
        if first in restarts or first == "after-apply-b":
            yield first, "cleanup"
        for second in events[start:]:
            yield first, second


def trial(root, reversing, first, second, action, name, injection):
    args = fixture.prepare(root)
    source = args["source"]
    for cut in (first, second):
        fixture.interrupt(args, cut, reversing)
    target = source / name if name else None
    if action == "delete":
        assert target.is_file()
        target.unlink()
    elif action == "replace":
        assert target.is_file()
        edit = source / "user-save"
        edit.write_bytes(target.read_bytes())
        edit.chmod(target.stat().st_mode & 0o777)
        os.replace(edit, target)
    elif action == "edit":
        target.write_bytes(b"X" * (target.stat().st_size if target.exists() else 5))
        target.chmod(modes[name])
    elif action != "none":
        raise ValueError(action)
    installed = second == "saved-complete" or (not reversing and action == "none")
    expected = {key: (value, modes[key]) for key, value in (after if installed else before).items()}
    edited = None
    if action == "delete":
        expected.pop(name, None)
    if action in ("edit", "replace"):
        expected[name] = (target.read_bytes(), target.stat().st_mode & 0o777)
        edited = target.stat().st_ino

    # The first two deaths may both precede the injected failure. Keep
    # simulating a failed final write on the first recovery for rollback runs.
    module = fixture.patches
    normal = module.write_bytes_atomic

    def fail_last(path, data, **kwargs):
        if path == source / "d":
            injection["resumed"] += 1
            raise OSError("injected final write failure after restart")
        return normal(path, data, **kwargs)

    previous = None
    for i in range(2):
        if i == 0 and reversing:
            module.write_bytes_atomic = fail_last
        try:
            result = module.apply_to_source(**args, **fixture.REPLAY)
        finally:
            module.write_bytes_atomic = normal
        now = fixture.read(source)
        if now != expected:
            return f"tree mismatch pass {i + 1}", sorted(k for k in set(now) | set(expected) if now.get(k) != expected.get(k))
        if edited is not None and target.stat().st_ino != edited:
            return "editor inode replaced", [name]
        if bool(result.applied) != installed or bool(result.rolled_back) == installed:
            return "wrong transaction outcome", [row["path"] for row in result.conflicts]
        if previous is not None and previous != result:
            return "replay outcome differs", []
        previous = result
    return "passed", []


def inventory(base, reversing, first, second):
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        args = fixture.prepare(Path(tmp).resolve())
        for cut in (first, second):
            fixture.interrupt(args, cut, reversing)
        return sorted(k for k in fixture.read(args["source"]) if k in modes)


def inputs(bundled):
    from scranton_pipeline.tools import delivery

    root = fixture.site if bundled else Path("engine/src")
    files = [harness, Path(__file__)]
    for module in (delivery, fixture.fs, fixture.patches):
        path = Path(module.__file__).resolve()
        expected = root / "scranton_pipeline" / "tools" / (module.__name__.split(".")[-1] + ".py")
        if path != expected.resolve(strict=True) or not path.is_relative_to(root.resolve()):
            raise SystemExit("Engine import outside selected runtime")
        files.append(path)
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--bundled", action="store_true")
    options = parser.parse_args()
    if sys.flags.optimize:
        raise SystemExit("Run with Python assertions enabled")
    started = time.monotonic()
    sources = inputs(options.bundled)
    base = Path(".scratch/pipeline")
    base.mkdir(exist_ok=True, parents=True)
    hits = fixture.freeze_clock(freeze_mtime=True)
    counts = collections.Counter()
    injection = collections.Counter()
    by_action = collections.Counter()
    outcomes = collections.Counter()
    failures = []
    for reversing in (False, True):
        plan = list(pairs(reversing))
        assert len(set(plan)) == len(plan)
        for first, second in plan:
            names = inventory(base, reversing, first, second)
            variants = [("none", None)] + [("edit", name) for name in sorted(modes)]
            variants += [(action, name) for name in names for action in ("delete", "replace")]
            for action, name in variants:
                with tempfile.TemporaryDirectory(dir=base) as tmp:
                    status, files = trial(Path(tmp).resolve(), reversing, first, second, action, name, injection)
                outcomes[status] += 1
                by_action[action] += 1
                if status != "passed":
                    failures.append([reversing, first, second, action, name, status, files])
            counts["undo" if reversing else "apply"] += 1
    if sources != inputs(options.bundled):
        raise SystemExit("Source changed during verification")
    print(json.dumps(dict(pairs=counts, cases=outcomes.total(), trials=by_action, results=outcomes,
                          resumed_failures=injection["resumed"], bundled=options.bundled, digest=sources,
                          frozen_stamps=fixture.observed(hits), replays=2, seconds=round(time.monotonic() - started, 3),
                          failures=failures[:12])))
    # Both kills precede the failed write in 49 no-editor rollback cases.
    # Require the injection to fire on replay in every one of them.
    if failures or counts != {"apply": 96, "undo": 196} or injection["resumed"] != 49:
        raise SystemExit(1)
    if by_action != {"none": 292, "edit": 1168, "delete": 784, "replace": 784}:
        raise SystemExit("Incomplete double interruption corpus")


if __name__ == "__main__":
    main()
