"""Decisions must apply to the library the operator actually reviewed."""
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import assess, experience, learn, store

from .conftest import make_record, make_skill, seed
from .test_assess import write_records
from .test_cli import cli
from .test_learn import failing_runs, open_gap, proposal, rejected_rows
from .test_review_fixes import records


@pytest.mark.parametrize("mode", ["off", "observe"])
@pytest.mark.parametrize("passed", [False, True])
def test_mode_switch_during_gate_does_not_turn_into_a_rejection(tmp_path, mode, passed):
    library = tmp_path / "lib"
    failing_runs(library)

    def switch(current, candidate):
        store.configure(library, mode)
        return passed, ["example"]

    outcome = learn.admit(library, open_gap(library), proposal(), switch)
    assert outcome == {"skipped": f"mode {mode}"}
    assert rejected_rows(library) == []
    assert [row["action"] for row in store.journal(library)] == ["configure"]
    assert store.load(library).revision == 1 and not store.load(library).skills


def test_a_gate_finishing_in_propose_mode_still_needs_approval(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)

    def switch(current, candidate):
        store.configure(library, "propose")
        return True, []

    outcome = learn.admit(library, open_gap(library), proposal(), switch)
    assert outcome["status"] == "proposed"
    assert store.load(library).get(outcome["admitted"]).status == "proposed"


def test_invalid_proposal_after_turning_off_is_no_evidence_against_a_skill(tmp_path):
    library = tmp_path / "lib"
    failing_runs(library)

    def switch(prompt):
        store.configure(library, "off")
        raise learn.LearnerInvalid("invalid")

    result = learn.learn(library, propose=switch)
    assert result["skipped"] == "mode off" and result["rejected"] == []
    assert rejected_rows(library) == []


@pytest.mark.parametrize("mode", ["off", "observe"])
def test_mode_guards_assessment_in_the_critical_section(tmp_path, mode):
    library = tmp_path / "lib"
    seed(library, make_skill())
    write_records(library, records(["treatment", "control"] * 5, mode="auto", hit=lambda i: i % 2 == 1))
    switched = store.configure(library, mode)
    result = assess.apply(library)
    assert result == {"promoted": [], "retired": [], "revision": switched.revision}
    assert store.load(library).skills[0].status == "trial"
    if mode == "off":
        assert store.load(library) == switched
    store.configure(library, "auto")
    assert assess.apply(library)["promoted"] == [switched.skills[0].id]


def test_ingestion_rechecks_off_after_extracting_an_outcome(tmp_path, monkeypatch):
    library = tmp_path / "lib"

    def finish_extraction(run_dir):
        store.configure(library, "off")
        return make_record("example01", seq=1)

    monkeypatch.setattr(experience, "extract", finish_extraction)
    assert not experience.ingest(tmp_path / "run", library)
    assert not (library / "experience.jsonl").exists()


@pytest.mark.parametrize(("action", "options"), [
    ("configure", ["--mode", "off"]), ("rollback", []), ("rollback", ["--to", "0"]),
    *[(a, ["--id", "example-id"]) for a in ["approve", "reject", "disable", "lock", "unlock"]],
])
def test_stale_commands_do_not_even_apply_a_noop(tmp_path, capsys, action, options):
    library = tmp_path / "lib"
    seed(library, make_skill("example-id", status="proposed"))
    store.configure(library, "off")
    snapshot = {p: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"}
    code, response = cli(capsys, action, "--library", library, *options, "--expected-revision", "1")
    assert code == 2 and response["failure"]["code"] == "stale_revision"
    assert {p: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"} == snapshot
    code, response = cli(capsys, "configure", "--library", library, "--mode", "auto", "--expected-revision", "2")
    assert code == 0 and response["revision"] == 3


def test_two_writers_using_one_reviewed_revision_cannot_both_win(tmp_path):
    library = tmp_path / "lib"
    rendezvous = threading.Barrier(2, timeout=5)

    def update(mode):
        rendezvous.wait()
        try:
            return store.configure(library, mode, expected_revision=0).settings.mode
        except EngineError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcome = list(pool.map(update, ["observe", "propose"]))
    assert sorted(outcome) == sorted(["stale_revision", store.load(library).settings.mode])
    assert len(store.journal(library)) == store.load(library).revision == 1

def test_a_failed_evidence_refresh_cannot_turn_a_committed_approval_into_a_reported_failure(tmp_path, capsys, monkeypatch):
    library = tmp_path / "lib"
    seed(library, make_skill("example-id", status="proposed"))

    def broken(*args, **kwargs):
        raise OSError("private evidence path")

    monkeypatch.setattr(assess, "gaps", broken)
    code, response = cli(capsys, "approve", "--library", library, "--id", "example-id", "--expected-revision", "1")
    assert store.load(library).revision == 2
    assert code == 0 and response["revision"] == 2
    assert response["skills"][0]["status"] == "trial"
    assert "saved" in response["warning"].lower()
    assert "private" not in str(response)
    assert cli(capsys, "status", "--library", library)[0] != 0
