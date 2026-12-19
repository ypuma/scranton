import errno
import hashlib
import json
import os

import pytest

from scranton_pipeline.config import DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED, Limits
from scranton_pipeline.errors import EngineError
from scranton_pipeline.models import FileEdit, Replacement
from scranton_pipeline.tools import delivery, fs, patches
from scranton_pipeline.tools.fs import PathPolicy


def policy(root):
    return PathPolicy(root, DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED)


def apply(root, edits, **kwargs):
    return patches.validate_and_apply(edits, workspace=root, policy=policy(root), declared=kwargs.get("declared", [e.path for e in edits]),
                                      scope=kwargs.get("scope", "strict"), undeclared_budget=kwargs.get("budget", 2), limits=Limits())


def test_edit_set_is_all_or_nothing_and_preserves_exact_outside_bytes(tmp_path):
    path = tmp_path / "a.txt"
    path.write_bytes(b"start\r\nneedle\r\nend\n")
    edits = [FileEdit(path="a.txt", action="modify", replacements=[Replacement(search="needle", replace="new\nline")]),
             FileEdit(path="new.json", action="create", content="not JSON")]
    result = apply(tmp_path, edits)
    assert not result.ok
    assert path.read_bytes() == b"start\r\nneedle\r\nend\n"
    assert not (tmp_path / "new.json").exists()
    result = apply(tmp_path, edits[:1])
    assert result.ok
    assert path.read_bytes() == b"start\r\nnew\r\nline\r\nend\n"


@pytest.mark.parametrize("content,search,replace", [("x x", "x", "y"), ("a", "x", "y"), ("a", "a", "a")])
def test_ambiguous_missing_and_noop_replacements_rejected(tmp_path, content, search, replace):
    path = tmp_path / "a"
    path.write_text(content)
    result = apply(tmp_path, [FileEdit(path="a", action="modify", replacements=[Replacement(search=search, replace=replace)])])
    assert not result.ok and path.read_text() == content


@pytest.mark.parametrize("rel", ["../x", ".env", "package-lock.json", ".github/workflows/ci.yml"])
def test_security_edit_raises_before_any_write(tmp_path, rel):
    edits = [FileEdit(path="valid", action="create", content="yes"), FileEdit(path=rel, action="create", content="no")]
    with pytest.raises(EngineError):
        apply(tmp_path, edits)
    assert not (tmp_path / "valid").exists()


def test_scope_manifests_and_invalid_syntax(tmp_path):
    assert not apply(tmp_path, [FileEdit(path="extra", action="create", content="x")], declared=[]).ok
    assert not apply(tmp_path, [FileEdit(path="package.json", action="create", content="{}")], declared=[], scope="plan_plus_flagged").ok
    assert not apply(tmp_path, [FileEdit(path="bad.py", action="create", content="def :")]).ok
    assert apply(tmp_path, [FileEdit(path="extra", action="create", content="x")], declared=[], scope="plan_plus_flagged").undeclared == ["extra"]


def fixture(tmp_path):
    source, workspace = tmp_path / "source", tmp_path / "workspace"
    source.mkdir()
    workspace.mkdir()
    (source / "a").write_bytes(b"old\r\n")
    (source / "b").write_bytes(b"delete")
    (workspace / "a").write_bytes(b"new\r\n")
    (workspace / "c").write_bytes(b"created")
    manifest = {name: {"sha256": hashlib.sha256((source / name).read_bytes()).hexdigest(), "size": (source / name).stat().st_size} for name in ("a", "b")}
    return {"workspace": workspace, "source": source, "changes": [("M", "a"), ("D", "b"), ("A", "c")], "manifest": manifest,
            "backup_dir": tmp_path / "backups", "journal_path": tmp_path / "journal.json", "policy": policy(source)}


def test_source_conflict_writes_nothing(tmp_path):
    args = fixture(tmp_path)
    source = args["source"]
    (source / "a").write_text("user change")
    result = patches.apply_to_source(**args)
    assert result.conflicts and not result.applied
    assert (source / "a").read_text() == "user change"
    assert (source / "b").exists() and not (source / "c").exists()
    assert not args["journal_path"].exists()


def test_source_io_failure_rolls_back_all_bytes(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    original = patches.write_bytes_atomic
    failed = False

    def fail_once(path, data, **kwargs):
        nonlocal failed
        if path == args["source"] / "c" and not failed:
            failed = True
            raise OSError("injected disk fault")
        original(path, data, **kwargs)

    monkeypatch.setattr(patches, "write_bytes_atomic", fail_once)
    result = patches.apply_to_source(**args)
    assert result.rolled_back
    assert (args["source"] / "a").read_bytes() == b"old\r\n"
    assert (args["source"] / "b").read_bytes() == b"delete"
    assert not (args["source"] / "c").exists()
    assert patches.apply_to_source(**args).applied == ["a", "b", "c"]


def test_source_crash_after_write_recovers_idempotently(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    original = patches.write_bytes_atomic
    crashed = False

    def crash_after_write(path, data, **kwargs):
        nonlocal crashed
        original(path, data, **kwargs)
        if path == args["source"] / "a" and not crashed:
            crashed = True
            raise SystemExit("simulated hard crash before journal done entry")

    monkeypatch.setattr(patches, "write_bytes_atomic", crash_after_write)
    with pytest.raises(SystemExit):
        patches.apply_to_source(**args)
    assert (args["source"] / "a").read_bytes() == b"new\r\n"
    assert patches.apply_to_source(**args).applied == ["a", "b", "c"]
    assert patches.apply_to_source(**args).applied == ["a", "b", "c"]
    assert not (args["source"] / "b").exists()
    assert (args["source"] / "c").read_bytes() == b"created"


def test_existing_addition_and_changed_journal_are_refused(tmp_path):
    args = fixture(tmp_path)
    (args["source"] / "c").write_text("unrelated")
    assert patches.apply_to_source(**args).conflicts
    (args["source"] / "c").unlink()
    assert patches.apply_to_source(**args).applied
    args["changes"] = [("M", "a")]
    with pytest.raises(EngineError) as raised:
        patches.apply_to_source(**args)
    assert raised.value.code == "journal_mismatch"


def test_workspace_io_failure_rolls_back_validated_set(tmp_path, monkeypatch):
    (tmp_path / "a").write_bytes(b"original\r\n")
    original = patches.write_bytes_atomic
    failed = False

    def fail_once(path, data, **kwargs):
        nonlocal failed
        if path.name == "b" and not failed:
            failed = True
            raise OSError("injected workspace write failure")
        original(path, data, **kwargs)

    monkeypatch.setattr(patches, "write_bytes_atomic", fail_once)
    with pytest.raises(EngineError) as raised:
        apply(tmp_path, [FileEdit(path="a", action="modify", content="changed"),
                         FileEdit(path="b", action="create", content="new")])
    assert raised.value.code == "edit_io_error"
    assert (tmp_path / "a").read_bytes() == b"original\r\n"
    assert not (tmp_path / "b").exists()

@pytest.mark.parametrize("target", ["a", "b", "c"])
@pytest.mark.parametrize("at", ["before_next", "while_failed", "after_crash"])
def test_failed_apply_never_replaces_an_editors_save(tmp_path, monkeypatch, target, at):
    args = fixture(tmp_path)
    source = args["source"]
    user = source / target
    original = patches.write_bytes_atomic
    fired = False

    def change(path, data, **kwargs):
        nonlocal fired
        if at == "while_failed" and path == source / "c" and not fired:
            fired = True
            user.write_bytes(b"edited")
            raise OSError("disk fault")
        original(path, data, **kwargs)
        if path == source / "a" and not fired and at != "while_failed":
            fired = True
            if at == "after_crash":
                raise SystemExit("stop")
            user.write_bytes(b"edited")

    monkeypatch.setattr(patches, "write_bytes_atomic", change)
    if at == "after_crash":
        with pytest.raises(SystemExit):
            patches.apply_to_source(**args)
        user.write_bytes(b"edited")
    result = patches.apply_to_source(**args)
    assert user.read_bytes() == b"edited"
    assert result.conflicts and not result.applied
    assert any(item["path"] == target for item in result.conflicts)
    if target != "a":
        assert (source / "a").read_bytes() == b"old\r\n"
    if target != "b":
        assert (source / "b").read_bytes() == b"delete"
    if target != "c":
        assert not (source / "c").exists()


@pytest.mark.parametrize("after", ["edit", "revert", "delete"])
def test_completed_apply_is_a_receipt_even_if_the_source_changes(tmp_path, after):
    args = fixture(tmp_path)
    terminal = patches.apply_to_source(**args)
    source = args["source"]
    if after == "edit":
        (source / "a").write_bytes(b"new local content")
    elif after == "revert":
        (source / "a").write_bytes(b"old\r\n")
    else:
        (source / "c").unlink()
    snapshot = {p.name: (p.read_bytes(), p.stat().st_ino) for p in source.iterdir()}
    assert patches.apply_to_source(**args) == terminal
    assert {p.name: (p.read_bytes(), p.stat().st_ino) for p in source.iterdir()} == snapshot


def test_a_crash_during_rollback_must_finish_rollback_on_recovery(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    source = args["source"]
    original = patches.write_bytes_atomic
    failed = False

    def fail(path, data, **kwargs):
        nonlocal failed
        if path == source / "c" and not failed:
            failed = True
            raise OSError("disk fault")
        original(path, data, **kwargs)
        if failed and path.parent == source:
            raise SystemExit("killed after restoring one file")

    monkeypatch.setattr(patches, "write_bytes_atomic", fail)
    with pytest.raises(SystemExit):
        patches.apply_to_source(**args)
    monkeypatch.undo()
    result = patches.apply_to_source(**args)
    assert result.rolled_back and result.conflicts
    assert (source / "a").read_bytes() == b"old\r\n"
    assert (source / "b").read_bytes() == b"delete"
    assert not (source / "c").exists()


@pytest.mark.parametrize("name", ["a", "c"])
def test_a_save_while_the_temporary_file_is_synced_survives(tmp_path, monkeypatch, name):
    args = fixture(tmp_path)
    target = args["source"] / name
    original = patches.write_bytes_atomic

    def interleave(path, data, **kwargs):
        if path == target:
            fsync = os.fsync

            def concurrent_save(fd):
                fsync(fd)
                target.write_bytes(b"saved while syncing")

            with monkeypatch.context() as context:
                context.setattr(os, "fsync", concurrent_save)
                return original(path, data, **kwargs)
        return original(path, data, **kwargs)

    monkeypatch.setattr(patches, "write_bytes_atomic", interleave)
    result = patches.apply_to_source(**args)
    assert target.read_bytes() == b"saved while syncing"
    assert result.conflicts


@pytest.mark.parametrize("target", ["c", "b"])
@pytest.mark.parametrize("legacy", [False, True])
def test_replay_preserves_an_editors_deletion_after_publish(tmp_path, monkeypatch, target, legacy):
    args = fixture(tmp_path)
    source = args["source"]
    path = source / target
    if legacy and target == "c":
        # An unrelated legacy delete has its own ambiguity and would stop
        # replay before this addition is reached.
        args["changes"].remove(("D", "b"))
    journal = args["journal_path"]
    entries = journal.with_suffix(".intents")
    original, stamp = patches.write_bytes_atomic, delivery._stamp

    def same_tick(p):
        version = stamp(p)
        return [*version[:-1], 0] if version else None

    def stop_after_write(p, data, **kwargs):
        if target == "b" and p == source / "c":
            raise OSError("force rollback")
        original(p, data, **kwargs)
        if p == path:
            if legacy and target == "c":
                # Previous POSIX writers could leave the staging link alive.
                os.link(p, p.with_name(kwargs["temporary"]))
            raise SystemExit

    monkeypatch.setattr(delivery, "_stamp", same_tick)
    with monkeypatch.context() as context:
        context.setattr(patches, "write_bytes_atomic", stop_after_write)
        with pytest.raises(SystemExit):
            patches.apply_to_source(**args)
    assert path.read_bytes() == (b"created" if target == "c" else b"delete")
    path.unlink()
    if legacy:
        rows = [json.loads(line) for line in entries.read_bytes().splitlines()]
        entries.write_text("".join(json.dumps(row[:3]) + "\n" for row in rows
                                   if row[1] != "b" or row[2] is None))
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert not path.exists()
        assert result.rolled_back and not result.applied
        assert target in {row["path"] for row in result.conflicts}
        if target == "c":
            assert (source / "b").read_bytes() == b"delete"
        assert (source / "a").read_bytes() == b"old\r\n"
        assert not list(source.glob(".pipeline-*"))


def test_transient_restore_failure_can_still_recover(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    source = args["source"]
    publish = fs.rename_exclusive

    def unavailable(staged, destination):
        if destination == source / "c":
            raise OSError("trigger rollback")
        if destination == source / "b":
            raise PermissionError(errno.EACCES, "temporarily unavailable")
        publish(staged, destination)

    with monkeypatch.context() as context:
        context.setattr(fs, "rename_exclusive", unavailable)
        with pytest.raises(OSError, match="rollback is incomplete"):
            patches.apply_to_source(**args)
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert result.rolled_back and {row["path"] for row in result.conflicts} == {"c"}
        assert (source / "b").read_bytes() == b"delete"
        assert (source / "a").read_bytes() == b"old\r\n"
        assert not list(source.glob(".pipeline-*"))


@pytest.mark.skipif(os.name == "nt", reason="Only POSIX uses a hard-link fallback")
def test_link_fallback_records_ambiguity_before_publication(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    path = args["source"] / "c"
    entries = args["journal_path"].with_suffix(".intents")
    link = os.link
    seen = []

    def unsupported(*_):
        raise OSError(errno.ENOTSUP, "no exclusive rename")

    def late_save(staged, target):
        seen.append(json.loads(entries.read_bytes().splitlines()[-1])[3])
        target.write_bytes(b"editor")
        link(staged, target)

    monkeypatch.setattr(fs, "rename_exclusive", unsupported)
    monkeypatch.setattr(os, "link", lambda staged, p: late_save(staged, p) if p == path else link(staged, p))
    result = patches.apply_to_source(**args)
    assert seen == ["link"]
    assert path.read_bytes() == b"editor"
    assert result.rolled_back and result.conflicts
    assert (args["source"] / "b").read_bytes() == b"delete"
    assert not list(args["source"].glob(".pipeline-*"))


@pytest.mark.parametrize(("undo", "name"), [(False, "a"), (False, "b"), (True, "a"), (True, "c")])
def test_publication_rechecks_bytes_when_file_metadata_repeats(tmp_path, monkeypatch, undo, name):
    args = fixture(tmp_path)
    target = args["source"] / name
    stamp, inspect = delivery._stamp, delivery._inspect
    original, save = delivery._Journal.original, delivery._Journal.save
    rolling_back = False
    edit = None

    def same_tick(path):
        version = stamp(path)
        if version:
            version[3] = version[-1] = 0
        return version

    def editor_save():
        nonlocal edit
        assert edit is None
        edit = b"!" * target.stat().st_size
        target.write_bytes(edit)

    def after_original_check(journal, rel, version):
        result = original(journal, rel, version)
        if not undo and rel == name:
            editor_save()
        return result

    def before_commit(journal, state):
        nonlocal rolling_back
        if undo and state == "complete":
            rolling_back = True
            raise OSError("force rollback")
        save(journal, state)

    def after_inspection(path):
        result = inspect(path)
        if rolling_back and path == target:
            editor_save()
        return result

    monkeypatch.setattr(delivery, "_stamp", same_tick)
    monkeypatch.setattr(delivery._Journal, "original", after_original_check)
    monkeypatch.setattr(delivery._Journal, "save", before_commit)
    monkeypatch.setattr(delivery, "_inspect", after_inspection)
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert edit and target.read_bytes() == edit
        assert result.rolled_back and name in {row["path"] for row in result.conflicts}
        assert not list(args["source"].glob(".pipeline-*"))


def test_rollback_cannot_restore_an_editors_unlink_before_the_final_check(tmp_path, monkeypatch):
    args = fixture(tmp_path)
    source = args["source"]
    original = delivery._Journal.original

    def editor_delete(journal, rel, version):
        result = original(journal, rel, version)
        if rel == "b":
            (source / "b").unlink()
        return result

    monkeypatch.setattr(delivery._Journal, "original", editor_delete)
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert not (source / "b").exists()
        assert result.rolled_back and {row["path"] for row in result.conflicts} == {"b"}
        assert (source / "a").read_bytes() == b"old\r\n"
        assert not (source / "c").exists()


@pytest.mark.parametrize("event", ["save", "second_save", "remove", "open_writer", "directory",
                                    pytest.param("symlink", marks=pytest.mark.skipif(
                                        os.name == "nt", reason="Windows link permissions vary"))])
def test_a_last_instant_edit_is_not_discarded_by_a_delete(tmp_path, monkeypatch, event):
    args = fixture(tmp_path)
    source = args["source"]
    target = source / "b"
    rename = delivery.rename_exclusive
    append = delivery._Journal.append
    stamp = delivery._stamp
    retired = None

    def same_tick(path):
        version = stamp(path)
        if version:
            version[3] = version[-1] = 0
        return version

    def interleave(path, other):
        nonlocal retired
        if path == target:
            retired = other
            if event == "directory":
                target.unlink()
                target.mkdir()
                (target / "new").write_bytes(b"editor")
            elif event == "symlink":
                target.unlink()
                target.symlink_to(args["workspace"] / "c")
            elif event == "remove":
                target.unlink()
            elif event != "open_writer":
                target.write_bytes(b"editor")
        rename(path, other)
        if path == target and event == "second_save":
            target.write_bytes(b"another save")

    def during_sync(journal, rel, *pos, **kwargs):
        append(journal, rel, *pos, **kwargs)
        if event == "open_writer" and rel == "b" and retired is not None:
            retired.write_bytes(b"editor")

    monkeypatch.setattr(delivery, "_stamp", same_tick)
    monkeypatch.setattr(delivery, "rename_exclusive", interleave)
    monkeypatch.setattr(delivery._Journal, "append", during_sync)
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert retired and result.rolled_back and result.conflicts
        if event == "second_save":
            assert target.read_bytes() == b"another save"
            assert retired.read_bytes() == b"editor"
            assert any(retired.name in item["reason"] for item in result.conflicts)
        else:
            assert not retired.exists()
            if event == "directory":
                assert (target / "new").read_bytes() == b"editor"
            elif event == "symlink":
                assert target.is_symlink() and target.readlink() == args["workspace"] / "c"
                assert target.read_bytes() == b"created"
            elif event == "remove":
                assert not target.exists()
            else:
                assert target.read_bytes() == b"editor"
        assert (source / "a").read_bytes() == b"old\r\n"
        assert not (source / "c").exists()


@pytest.mark.parametrize("damage", ["torn", "invalid", "unknown", "missing_token"])
def test_interrupted_delivery_validates_intents_before_writing(tmp_path, monkeypatch, damage):
    args = fixture(tmp_path)
    source = args["source"]
    journal = args["journal_path"]
    entries = journal.with_suffix(".intents")
    original = patches.write_bytes_atomic

    def stop_after_a(path, data, **kwargs):
        original(path, data, **kwargs)
        if path == source / "a":
            raise SystemExit

    with monkeypatch.context() as context:
        context.setattr(patches, "write_bytes_atomic", stop_after_a)
        with pytest.raises(SystemExit):
            patches.apply_to_source(**args)
    if damage == "torn":
        with entries.open("ab") as stream:
            stream.write(b'["unfinished"')
        assert patches.apply_to_source(**args).applied == ["a", "b", "c"]
        assert b"unfinished" not in entries.read_bytes()
        return
    receipt = json.loads(journal.read_bytes())
    if damage == "missing_token":
        receipt.pop("token")
        journal.write_text(json.dumps(receipt))
    else:
        row = [receipt["token"], "b", None, "unknown"]
        with entries.open("ab") as stream:
            stream.write((json.dumps(row).encode() if damage == "unknown" else b"[bad") + b"\n")
    with pytest.raises(EngineError) as error:
        patches.apply_to_source(**args)
    assert error.value.code == "journal_mismatch"
    assert (source / "a").read_bytes() == b"new\r\n"
    assert (source / "b").read_bytes() == b"delete"
    assert not (source / "c").exists()


@pytest.mark.parametrize("damage", ["partial_line", "undo_sync", "truncate_fault"])
def test_failed_intent_write_does_not_corrupt_the_next_undo(tmp_path, monkeypatch, damage):
    args = fixture(tmp_path)
    source = args["source"]
    entries = args["journal_path"].with_suffix(".intents")
    original, sync, truncate = patches.write_bytes_atomic, os.fsync, os.ftruncate
    failed = False

    def repair(fd, size):
        if damage == "truncate_fault" and failed:
            raise OSError("failed to truncate")
        truncate(fd, size)

    def write(path, data, **kwargs):
        if damage == "undo_sync" and path == source / "c":
            raise OSError("force rollback")
        original(path, data, **kwargs)
        if damage == "partial_line" and path == source / "b":
            raise SystemExit("stop after restoring the deletion")

    def fail_sync(fd):
        nonlocal failed
        if not failed and entries.exists() and os.path.samestat(os.fstat(fd), entries.stat()):
            lines = entries.read_bytes().splitlines(keepends=True)
            if lines:
                row = json.loads(lines[-1])
                if damage in ("partial_line", "truncate_fault") and row[1] == "c":
                    truncate(fd, sum(map(len, lines[:-1])) + 2)
                    failed = True
                if damage == "undo_sync" and row[1] == "b" and row[-1] == "rename":
                    failed = True
                if failed:
                    raise OSError("intent write failed")
        sync(fd)

    with monkeypatch.context() as context:
        context.setattr(patches, "write_bytes_atomic", write)
        context.setattr(os, "fsync", fail_sync)
        context.setattr(os, "ftruncate", repair)
        with pytest.raises(SystemExit if damage == "partial_line" else OSError):
            patches.apply_to_source(**args)
    assert failed
    for _ in range(2):
        result = patches.apply_to_source(**args, cancelled=lambda: False)
        assert result.rolled_back and {row["path"] for row in result.conflicts} == {"c"}
        assert (source / "a").read_bytes() == b"old\r\n"
        assert (source / "b").read_bytes() == b"delete"
        assert not (source / "c").exists()
        assert not list(source.glob(".pipeline-*"))
