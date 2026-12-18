"""Kill real source deliveries and replay them twice in scratch. POSIX only.

Run with PYTHONPATH pointing at an engine src tree. --measure keeps failures
in the JSON result for comparing a pre-change engine with the same oracle.
"""
import argparse
import hashlib
import inspect
import json
import os
import signal
import tempfile
from collections import Counter
from pathlib import Path

from scranton_pipeline.tools import patches
from scranton_pipeline.tools.fs import PathPolicy

BEFORE = {"a": b"old\r\n", "b": b"remove", "d": b"previous"}
AFTER = {"a": b"fixed\r\n", "c": b"created", "d": b"last"}
MODES = {"a": 0o751, "b": 0o640, "c": 0o750, "d": 0o644}
REPLAY = {"cancelled": lambda: False} if "cancelled" in inspect.signature(patches.apply_to_source).parameters else {}


def prepare(root):
    source, workspace = root / "source", root / "workspace"
    for folder, versions in ((source, BEFORE), (workspace, AFTER)):
        folder.mkdir()
        for name, data in versions.items():
            (folder / name).write_bytes(data)
            (folder / name).chmod(MODES[name])
    return {"workspace": workspace, "source": source, "changes": [("M", "a"), ("D", "b"), ("A", "c"), ("M", "d")],
            "manifest": {name: {"sha256": hashlib.sha256(data).hexdigest()} for name, data in BEFORE.items()},
            "backup_dir": root / "backups", "journal_path": root / "journal.json", "policy": PathPolicy(source, (), ())}


def interrupt(args, cut, rollback):
    # No worker threads, providers or other processes. Run the same stock
    # filesystem code until the selected transition and skip Python finally.
    pid = os.fork()
    if pid:
        _, status = os.waitpid(pid, 0)
        if not os.WIFSIGNALED(status) or os.WTERMSIG(status) != signal.SIGKILL:
            raise RuntimeError(f"unreached fault boundary {cut}, status {status}")
        return
    try:
        source = args["source"]
        publish, link, unlink, sync = os.replace, os.link, os.unlink, os.fsync
        write = patches.write_bytes_atomic
        reversing = False
        active = None

        def hit(label):
            if cut == label:
                os.kill(os.getpid(), signal.SIGKILL)

        def wrap_write(path, data, **kwargs):
            nonlocal reversing, active
            if path.parent == source:
                if rollback and path.name == "d" and not reversing:
                    reversing = True
                    raise OSError("injected failure on last edit")
                active = path.name
            try:
                return write(path, data, **kwargs)
            finally:
                active = None

        def wrapped_sync(fd):
            sync(fd)
            if active:
                hit(("undo-sync-" if reversing else "sync-") + active)

        def wrap(fn, path_index):
            def call(*pos, **kwargs):
                target = Path(pos[path_index])
                if target.parent == source and target.name in MODES:
                    phase = "undo-" if reversing else "apply-"
                    hit("before-" + phase + target.name)
                    out = fn(*pos, **kwargs)
                    hit("after-" + phase + target.name)
                    return out
                out = fn(*pos, **kwargs)
                if target.parent == source and target.name.startswith(".pipeline-") and fn == unlink:
                    hit("cleanup")
                if target == args["journal_path"]:
                    hit("saved-" + json.loads(target.read_bytes())["state"])
                return out
            return call

        os.replace, os.link, os.unlink = wrap(publish, 1), wrap(link, 1), wrap(unlink, 0)
        patches.write_bytes_atomic = wrap_write
        os.fsync = wrapped_sync
        patches.apply_to_source(**args)
    except BaseException:
        os._exit(3)
    os._exit(4)


def read(source):
    return {p.name: (p.read_bytes(), p.stat().st_mode & 0o777) for p in source.iterdir()}


def attempt(root, cut, editor):
    args = prepare(root)
    source = args["source"]
    rollback = "undo" in cut or cut == "saved-rolled_back" or cut == "saved-rolling_back"
    for phase in cut.split("/"):
        interrupt(args, phase, rollback)
    observed = read(source)
    if editor != "none":
        action, file = editor.split("-")
        path = source / file
        if action == "save":
            path.write_bytes(b"editor")
            path.chmod(0o600)
        elif action == "revert":
            if file in BEFORE:
                path.write_bytes(BEFORE[file])
            else:
                path.unlink()
        elif action == "same":
            saved = path.with_suffix(".editor")
            saved.write_bytes(observed[file][0] if file in observed else AFTER[file])
            saved.chmod(MODES[file])
            os.replace(saved, path)
        elif action == "chmod":
            path.chmod(0o700)
        else:
            raise ValueError(action)
    current = read(source)
    completed = cut == "saved-complete"
    expected = AFTER if completed or not rollback and editor == "none" else BEFORE
    wanted = {name: (data, MODES[name]) for name, data in expected.items()}
    if editor != "none":
        if file in current:
            wanted[file] = current[file]
        else:
            wanted.pop(file, None)
    for _ in range(2):
        result = patches.apply_to_source(**args, **REPLAY)
        got = read(source)
        if got != wanted:
            if editor != "none" and got.get(file) != wanted.get(file):
                return "editor overwritten"
            if any(name.startswith(".pipeline-") for name in got):
                return "temp left in source"
            return "partial or incorrect result"
        if bool(result.applied) != (expected is AFTER):
            return "wrong outcome"
    return "pass"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--measure", action="store_true")
    parser.add_argument("--extended", action="store_true")
    options = parser.parse_args()
    base = Path(".scratch/pipeline")
    base.mkdir(exist_ok=True, parents=True)
    cuts = ["saved-prepared", "sync-a", "sync-c", "sync-d", "saved-complete", "undo-sync-a", "undo-sync-b"]
    for phase, files in [("apply", "abcd"), ("undo", "abc")]:
        cuts += [when + "-" + phase + "-" + name for name in files for when in ["before", "after"]]
    if options.extended:
        cuts += ["saved-rolling_back", "saved-rolled_back"]
        cuts += [before + "/" + after for before, after in [
            ("before-apply-c", "cleanup"), ("before-apply-c", "sync-c"), ("sync-c", "cleanup"),
            ("after-apply-c", "cleanup"), ("before-apply-a", "cleanup"), ("before-apply-a", "sync-a"),
            ("before-undo-a", "cleanup"), ("before-undo-b", "cleanup"), ("after-undo-b", "cleanup"),
        ]]
    counts = Counter()
    failures = []
    for cut in cuts:
        # Distinct saves are unambiguous. For same-byte edits explicitly
        # exercise replacing an already installed file or pending creation.
        editors = ["none", *["save-" + name for name in MODES]]
        if options.extended:
            if cut in ("after-apply-a", "after-apply-b", "before-apply-c", "after-apply-c", "saved-complete"):
                editors += ["revert-a", "same-a", "chmod-a"]
            if cut in ("after-apply-c", "saved-complete"):
                editors += ["revert-c", "same-c", "chmod-c"]
            if cut in ("saved-prepared", "sync-c", "before-apply-b"):
                editors += ["same-c"]
        for editor in editors:
            with tempfile.TemporaryDirectory(dir=base) as directory:
                verdict = attempt(Path(directory).resolve(), cut, editor)
            counts[verdict] += 1
            if verdict != "pass":
                failures.append([cut, editor, verdict])
    print(json.dumps({"cuts": len(cuts), "counts": counts, "cases": counts.total(), "failures": failures}))
    if counts.total() != (184 if options.extended else 105):
        raise SystemExit("Incomplete source delivery corpus")
    if not options.measure and failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
