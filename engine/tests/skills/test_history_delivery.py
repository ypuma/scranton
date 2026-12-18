"""A successful skill decision must remain both effective and explainable after a failed append."""
import argparse
import json
import os
from pathlib import Path

import pytest

from scranton_pipeline import cli
from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import store
from scranton_pipeline.skills.learn import _reject


def configure(root, mode="observe", revision=0):
    return cli.skills_command(argparse.Namespace(
        library=root, skills_action="configure", mode=mode, expected_revision=revision,
    ))


def break_append(patch, name):
    original = Path.open

    def denied(self, mode="r", *args, **kwargs):
        if self.name == name and "a" in mode:
            raise OSError("no space left")
        return original(self, mode, *args, **kwargs)

    patch.setattr(Path, "open", denied)


def test_commit_survives_append_failure_and_next_writer_repairs_exactly_once(tmp_path, monkeypatch):
    with monkeypatch.context() as patch:
        break_append(patch, "journal.jsonl")
        result = configure(tmp_path)
        assert result["revision"] == 1
        assert "saved" in result["warning"]
        assert store.load(tmp_path).settings.mode == "observe"
        # Readers must be able to display all decisions without repairing anything on disk.
        assert [r["mode"] for r in store.journal(tmp_path)] == ["observe"]
        assert not (tmp_path / "journal.jsonl").exists()
        with pytest.raises((EngineError, OSError)):
            configure(tmp_path, "auto", revision=1)
        assert store.load(tmp_path).revision == 1
    assert configure(tmp_path, "auto", revision=1)["revision"] == 2
    assert [r["mode"] for r in store.journal(tmp_path)] == ["observe", "auto"]
    assert store.journal(tmp_path) == [json.loads(row) for row in (tmp_path / "journal.jsonl").read_bytes().splitlines()]


@pytest.mark.parametrize("after", [False, True])
def test_failure_at_library_replace_distinguishes_before_and_after_the_commit(tmp_path, monkeypatch, after):
    replace = os.replace

    def interrupt(src, dst):
        if Path(dst).name == "library.json":
            if after:
                replace(src, dst)
            raise OSError("injected replace failure")
        replace(src, dst)

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", interrupt)
        if after:
            assert configure(tmp_path)["revision"] == 1
        else:
            with pytest.raises(OSError):
                configure(tmp_path)
            assert not (tmp_path / "library.json").exists()
    assert [r["mode"] for r in store.journal(tmp_path)] == (["observe"] if after else [])
    configure(tmp_path, "propose", revision=int(after))
    assert [r["mode"] for r in store.journal(tmp_path)] == (["observe", "propose"] if after else ["propose"])


def test_pruning_denied_never_reports_failure_after_a_saved_action(tmp_path, monkeypatch):
    def deny(_):
        raise PermissionError("old snapshot open")
    monkeypatch.setattr(store, "_prune", deny)
    assert configure(tmp_path)["revision"] == 1
    assert store.journal(tmp_path)[0]["mode"] == "observe"


@pytest.mark.parametrize("name", ["rejected.jsonl", "journal.jsonl"])
def test_a_rejection_is_both_a_cooldown_and_a_journal_entry(tmp_path, monkeypatch, name):
    root = tmp_path / "lib"
    store.configure(root, "propose")
    gap = {"kind": "improve", "situation": "plan.start", "signal": "violation:unseen_target"}
    with monkeypatch.context() as patch:
        break_append(patch, name)
        outcome = _reject(root, gap, None, "malformed", ["Bad format"])
        assert [r["action"] for r in store.journal(root)] == ["configure", "reject_proposal"]
        assert store.rejections(root) == [outcome["rejected"]]
    store.configure(root, "observe")
    assert [r["action"] for r in store.journal(root)] == ["configure", "reject_proposal", "configure"]
    assert json.loads((root / "rejected.jsonl").read_bytes()) == outcome["rejected"]

def leave_marker(patch):
    from scranton_pipeline.skills import history
    unlink = Path.unlink

    def denied(self, *args, **kwargs):
        if self.name == history.PENDING:
            raise PermissionError("open by a legacy reader")
        return unlink(self, *args, **kwargs)

    patch.setattr(Path, "unlink", denied)


def test_temporary_sharing_violation_on_marker_cleanup_is_retried(tmp_path, monkeypatch):
    from scranton_pipeline.skills import history
    unlink = Path.unlink
    attempts = 0

    def busy(self, *args, **kwargs):
        nonlocal attempts
        if self.name == history.PENDING and attempts < 2:
            attempts += 1
            exc = PermissionError("sharing violation")
            exc.winerror = 32
            raise exc
        return unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", busy)
    result = configure(tmp_path)
    assert attempts == 2 and "warning" not in result
    assert not (tmp_path / history.PENDING).exists()
    assert len(store.journal(tmp_path)) == 1


def test_a_complete_pending_write_does_not_conflict_with_later_legacy_rows(tmp_path, monkeypatch):
    from scranton_pipeline.observability import _append

    from .conftest import make_skill, seed

    with monkeypatch.context() as patch:
        leave_marker(patch)
        seed(tmp_path, make_skill())
    # A previous release may refresh evidence and append its own note before this writer restarts.
    lib = store.read(tmp_path)
    lib.skills[0].evidence = {"p_better": 0.75}
    store.write_json(tmp_path / "library.json", lib.dump())
    _append(tmp_path / "journal.jsonl", {"action": "note", "revision": 1})
    assert [r["action"] for r in store.journal(tmp_path)] == ["add", "note"]
    assert store.configure(tmp_path, "observe").revision == 2
    assert [r["action"] for r in store.journal(tmp_path)] == ["add", "note", "configure"]
    assert store.read(tmp_path).skills[0].evidence == {"p_better": 0.75}


def test_incomplete_payload_never_swallows_an_outside_edit(tmp_path, monkeypatch):
    with monkeypatch.context() as patch:
        break_append(patch, "journal.jsonl")
        configure(tmp_path)
    log = tmp_path / "journal.jsonl"
    log.write_bytes(b'{"outside":1}\n')
    with pytest.raises(EngineError) as caught:
        store.configure(tmp_path, "propose")
    assert caught.value.code == "skill_history_conflict"
    assert log.read_bytes() == b'{"outside":1}\n'
    assert store.load(tmp_path).revision == 1


def test_cli_warning_belongs_to_the_decision_being_reported(tmp_path, monkeypatch):
    records = store.records

    def next_decision(root):
        with monkeypatch.context() as patch:
            leave_marker(patch)
            store.configure(root, "propose")
        return records(root)

    monkeypatch.setattr(store, "records", next_decision)
    result = configure(tmp_path)
    assert result["revision"] == 1 and store.load(tmp_path).revision == 2
    assert "warning" not in result


def test_latest_history_overlays_a_large_torn_entry_even_at_block_boundaries(tmp_path, monkeypatch):
    from scranton_pipeline.skills import history
    log = tmp_path / "journal.jsonl"
    log.write_bytes(b'{"revision":0}\n{old damage')
    from scranton_pipeline.tools.secrets import Redactor
    secret = "fixture-" + "x" * 50
    Redactor([secret])  # Exact known values are masked even inside another word.
    # Deliberately equal rows. A set of serialized rows would lose one.
    row = {"action": "add", "detail": "q" * 40000 + secret}
    with monkeypatch.context() as patch:
        break_append(patch, log.name)
        store.mutate(tmp_path, lambda _: [row, row], action="assess", by="human")
    planned = (tmp_path / history.PENDING).read_bytes()
    assert secret.encode() not in planned
    complete = store.journal(tmp_path)
    assert len(complete) == 3 and complete[1] == complete[2]
    append = json.loads(planned)["journal"]["payload"].encode()
    for cut in (1, 16383, 16384, 16385, 39999, 50001, len(append) - 1, len(append)):
        log.write_bytes(b'{"revision":0}\n{old damage' + append[:cut])
        for limit in (None, 1, 2, 3):
            assert store.journal(tmp_path, limit) == (complete[-limit:] if limit else complete)
        assert (tmp_path / history.PENDING).read_bytes() == planned
    with store.locked(tmp_path):
        pass
    assert store.journal(tmp_path) == complete
    assert secret.encode() not in log.read_bytes()

def test_history_is_pinned_before_parsing_even_while_another_writer_progresses(tmp_path, monkeypatch):
    from scranton_pipeline.skills import history

    configure(tmp_path)
    lines = history._lines
    seen = []

    def advance(*args):
        seen.append(store.load(tmp_path).revision)
        store.configure(tmp_path, "auto" if len(seen) % 2 else "observe")
        yield from lines(*args)

    monkeypatch.setattr(history, "_lines", advance)
    assert [r["mode"] for r in store.journal(tmp_path, 20)] == ["observe"]
    assert seen == [1]
    assert store.load(tmp_path).revision == 2


def test_history_limit_matches_legacy_records_with_mixed_lengths_and_damaged_lines(tmp_path):
    import random

    from scranton_pipeline.observability import _rows

    rng = random.Random(123)
    path = tmp_path / "journal.jsonl"
    with path.open("wb") as stream:
        for i in range(312):
            if rng.randrange(5) == 1:
                stream.write(b"\n[1]\n{bad line}\n\xff\n")
            row = {"revision": i, "text": "é" * rng.choice([1, 7, 150, 701, 25003])}
            raw = json.dumps(row, ensure_ascii=False).encode()
            stream.write(raw + (b"\n" if i < 311 else b""))
    rows = _rows(path)
    for count in (1, 2, 20, 200, 300, 312, 400):
        assert store.journal(tmp_path, count) == rows[-count:]
    assert store.journal(tmp_path) == rows


def test_an_unrelated_journal_cannot_be_followed_during_repairs(tmp_path):
    external = tmp_path / "outside"
    external.write_bytes(b"untouched")
    root = tmp_path / "library"
    root.mkdir()
    try:
        (root / "journal.jsonl").symlink_to(external)
    except OSError:
        pytest.skip("symlink permission unavailable")
    with pytest.raises(EngineError):
        configure(root)
    assert external.read_bytes() == b"untouched"
    assert not (root / "library.json").exists()
