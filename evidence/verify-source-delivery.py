"""Kill real source deliveries and replay them twice in scratch. POSIX only.

Run with PYTHONPATH pointing at an engine src tree. --measure keeps failures
in the JSON result for comparing a pre-change engine with the same oracle.
"""
import argparse
import errno
import hashlib
import inspect
import json
import mmap
import os
import signal
import sys
import tempfile
from collections import Counter
from pathlib import Path

# Mirror the desktop bootstrap without importing packages from the checkout.
if "--bundled" in sys.argv[1:]:
    runtime = Path(sys.executable).resolve().parents[2]
    if not sys.flags.isolated or not sys.flags.dont_write_bytecode or runtime.name != "engine-runtime":
        raise SystemExit("Use the app's Python with -I -B for --bundled")
    site = runtime / "site-packages"
    sys.path[:] = [str(site)] + [p for p in sys.path if p and "site-packages" not in Path(p).parts]

from scranton_pipeline.tools import fs, patches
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
        journal = args["journal_path"]
        reversing = journal.exists() and json.loads(journal.read_bytes())["state"] == "rolling_back"
        link_only = cut.startswith("link-")
        cut = cut.removeprefix("link-")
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
            if cut == "retry":
                entries = journal.with_suffix(".intents")
                if entries.exists() and b'"retry"' in entries.read_bytes():
                    hit("retry")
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
        if hasattr(fs, "rename_exclusive"):
            from scranton_pipeline.tools import delivery

            def unavailable(*args):
                raise OSError(errno.ENOTSUP, "simulate a filesystem without exclusive rename")
            delivery.rename_exclusive = wrap(delivery.rename_exclusive, 0)
            fs.rename_exclusive = unavailable if link_only else wrap(fs.rename_exclusive, 1)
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
        elif action == "delete":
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
    ambiguous = cut in ("link-before-apply-c", "link-before-undo-b")
    expected = AFTER if completed or not rollback and not ambiguous and editor == "none" else BEFORE
    wanted = {name: (data, MODES[name]) for name, data in expected.items()}
    if cut == "link-before-undo-b":
        wanted.pop("b")  # Could also be a deletion after a successful link.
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
        if ambiguous and (not result.rolled_back or not result.conflicts):
            return "unreported ambiguity"
    return "pass"


def freeze_clock(*, freeze_mtime=False):
    """Observe timestamp substitutions in the worker and its replaying parent."""
    from scranton_pipeline.tools import delivery

    original = delivery._stamp
    parent = os.getpid()
    # Workers die by SIGKILL. A regular counter in a forked child would be
    # lost. The parent waits for each child, and the two use separate slots.
    hits = memoryview(mmap.mmap(-1, 16)).cast("Q")

    def same_tick(path):
        version = original(path)
        if version is None:
            return None
        device, inode, size, modified, mode, _ = version
        hits[int(os.getpid() != parent)] += 1
        return [device, inode, size, 0 if freeze_mtime else modified, mode, 0]

    delivery._stamp = same_tick
    return hits


def observed(hits):
    if not all(hits):
        raise SystemExit("Frozen timestamps must be observed in workers and during replay")
    return {"replay": hits[0], "worker": hits[1]}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--measure", action="store_true")
    parser.add_argument("--bundled", action="store_true")
    parser.add_argument("--extended", action="store_true")
    parser.add_argument("--original", action="store_true", help="Limit extended runs to the earlier 184 cases")
    parser.add_argument("--freeze-ctime", action="store_true", help="Force every ctime into the same clock tick")
    options = parser.parse_args()
    if options.bundled or options.freeze_ctime:
        from scranton_pipeline.tools import delivery
    if options.bundled:
        for module in (fs, patches, delivery):
            if not Path(module.__file__).resolve().is_relative_to(site):
                raise SystemExit("Engine import outside the bundle")
    hits = freeze_clock() if options.freeze_ctime else None
    base = Path(".scratch/pipeline")
    base.mkdir(exist_ok=True, parents=True)
    cuts = ["saved-prepared", "sync-a", "sync-c", "sync-d", "saved-complete", "undo-sync-a", "undo-sync-b"]
    for phase, files in [("apply", "abcd"), ("undo", "abc")]:
        cuts += [when + "-" + phase + "-" + name for name in files for when in ["before", "after"]]
    if options.extended:
        cuts += ["saved-rolling_back", "saved-rolled_back"]
        cuts += [before + "/" + after for before, after in [
            ("before-apply-c", "cleanup"), ("before-apply-c", "sync-c"), ("sync-c", "cleanup"),
            ("link-after-apply-c", "cleanup"), ("before-apply-a", "cleanup"), ("before-apply-a", "sync-a"),
            ("before-undo-a", "cleanup"), ("before-undo-b", "cleanup"), ("link-after-undo-b", "cleanup"),
        ]]
        if not options.original:
            cuts += ["after-apply-c/before-apply-d", "after-undo-b/before-undo-a",
                     "before-apply-c/retry", "before-undo-b/retry", "after-apply-b/cleanup",
                     "link-before-apply-c", "link-before-undo-b", "link-after-apply-c", "link-after-undo-b"]
    counts = Counter()
    failures = []
    for cut in cuts:
        # Distinct saves are unambiguous. For same-byte edits explicitly
        # exercise replacing an already installed file or pending creation.
        editors = ["none", *["save-" + name for name in MODES]]
        if options.extended:
            if cut in ("after-apply-a", "after-apply-b", "before-apply-c", "after-apply-c", "saved-complete"):
                editors += ["revert-a", "same-a", "chmod-a"]
            if cut in ("after-apply-c", "link-after-apply-c", "saved-complete"):
                editors += ["revert-c", "same-c", "chmod-c"]
            if not options.original and cut in ("after-undo-b", "link-after-undo-b"):
                editors += ["delete-b", "same-b", "chmod-b"]
            if cut in ("saved-prepared", "sync-c", "before-apply-b"):
                editors += ["same-c"]
        for editor in editors:
            with tempfile.TemporaryDirectory(dir=base) as directory:
                verdict = attempt(Path(directory).resolve(), cut, editor)
            counts[verdict] += 1
            if verdict != "pass":
                failures.append([cut, editor, verdict])
    print(json.dumps({"cuts": len(cuts), "counts": counts, "cases": counts.total(),
                      "frozen_ctime": options.freeze_ctime, "frozen_stamps": observed(hits) if hits is not None else None,
                      "bundled": options.bundled, "failures": failures}))
    extended_cases = 184 if options.original else 238
    if counts.total() != (extended_cases if options.extended else 105):
        raise SystemExit("Incomplete source delivery corpus")
    if not options.measure and failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
