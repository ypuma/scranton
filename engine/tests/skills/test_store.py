import json
import threading

import pytest
from pydantic import ValidationError

from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import store
from scranton_pipeline.skills.model import Library, SkillProposal, digest, problems, skill_id

from .conftest import make_skill


def add(skill):
    def apply(library):
        library.skills.append(skill)
        return [{"action": "add", "skill": skill.id}]
    return apply


def test_text_rules_caps_and_references():
    assert problems(Library(skills=[make_skill()])) == []
    bad = [make_skill("a-one", body="Use E-0123456789 first"), make_skill("a-two", status="active", title="x<<<y"),
           make_skill("a-two", status="active", body="tab\there"), make_skill("a-three", status="active", supersedes=["missing"])]
    issues = problems(Library(skills=bad))
    assert any("evidence-shaped" in i and "a-one.body" in i for i in issues)
    assert any("delimiters" in i and "a-two.title" in i for i in issues)
    assert any("control" in i for i in issues)
    assert "Duplicate skill id: a-two." in issues
    assert any("missing" in i for i in issues)
    trials = [make_skill(f"trial-{i}", situation=s) for i, s in enumerate(["plan.start", "plan.start", "review.start", "implement.start"])]
    issues = problems(Library(skills=trials))
    assert "Library exceeds 3 trial skills." in issues and "More than one trial skill in situation: plan.start." in issues
    many = [make_skill(f"skill-{i:03d}", status="active") for i in range(65)]
    assert "Library exceeds 64 non-retired skills." in problems(Library(skills=many))
    assert problems(Library(skills=[s.model_copy(update={"status": "retired"}) for s in many])) == []
    for field, value in (("situation", "plan.nowhere"), ("signal", "violation:Bad"), ("id", "Ab"), ("body", "x" * 601)):
        with pytest.raises(ValidationError):
            make_skill(**{field: value}) if field != "id" else make_skill(value)
    assert SkillProposal.model_validate({"action": "none", "extra": 1}).action == "none"


def test_digest_and_id_are_canonical():
    assert digest({"b": 1, "a": [1, "é"]}) == digest({"a": [1, "é"], "b": 1})
    assert digest({"a": 1}) == "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"
    ident = skill_id("Read files BEFORE planning!", {"body": "x"})
    assert ident == skill_id("Read files BEFORE planning!", {"body": "x"}) != skill_id("Read files BEFORE planning!", {"body": "y"})
    assert ident.startswith("read-files-before-planning-") and make_skill(ident).id == ident
    assert make_skill(skill_id("123 ???", 1)).id.startswith("skill-123-")


def test_missing_library_is_empty_and_read_creates_nothing(tmp_path):
    library = tmp_path / "lib"
    assert store.load(library) == Library() and store.load(library).settings.mode == "auto"
    assert not library.exists()
    library.mkdir()
    store.load(library)
    assert list(library.iterdir()) == []
    (library / "library.json").write_text('{"schema": 1, "skills": [{"id": "x"}]}')
    with pytest.raises(EngineError) as error:
        store.load(library)
    assert error.value.code == "invalid_skills"


def test_symlinked_library_rejected(tmp_path):
    real = tmp_path / "real"
    store.mutate(real, add(make_skill()), action="add", by="human")
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    for call in (lambda: store.load(link), lambda: store.mutate(link, add(make_skill("other-skill")), action="add", by="human")):
        with pytest.raises(EngineError) as error:
            call()
        assert error.value.code == "invalid_skills"
    inner = tmp_path / "inner"
    inner.mkdir()
    (inner / "library.json").symlink_to(real / "library.json")
    with pytest.raises(EngineError):
        store.load(inner)


def test_revisions_journal_noop_and_evidence_refresh(tmp_path):
    library = tmp_path / "lib"
    first = store.mutate(library, add(make_skill()), action="add", by="human")
    assert first.revision == 1
    assert json.loads((library / "revisions" / "1.json").read_text()) == json.loads((library / "library.json").read_text())
    rows = store.journal(library)
    assert [(r["revision"], r["action"], r["skill"], r["by"]) for r in rows] == [(1, "add", "read-first-abc123", "human")]
    before = {p.name: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"}
    assert store.mutate(library, lambda lib: None, action="noop", by="human").revision == 1
    assert {p.name: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"} == before

    def refresh(lib):
        lib.skills[0].evidence = {"p_better": 0.5}
    assert store.mutate(library, refresh, action="assess", by="assess").revision == 1
    assert store.load(library).skills[0].evidence == {"p_better": 0.5}
    assert len(store.journal(library)) == 1 and not (library / "revisions" / "2.json").exists()

    def invalid(lib):
        lib.skills.append(make_skill("second-trial"))
    with pytest.raises(EngineError) as error:
        store.mutate(library, invalid, action="add", by="human")
    assert error.value.code == "invalid_skills" and store.load(library).revision == 1


def test_rollback_is_a_new_journaled_revision(tmp_path):
    library = tmp_path / "lib"
    store.mutate(library, add(make_skill()), action="add", by="human")
    store.configure(library, "propose")
    store.disable(library, "read-first-abc123")
    assert store.load(library).revision == 3
    restored = store.rollback(library)
    assert restored.revision == 4 and restored.skills[0].status == "trial" and restored.settings.mode == "propose"
    assert store.rollback(library, to=0).skills == []
    assert store.load(library).revision == 5
    again = store.rollback(library, to=4)
    assert again.revision == 6 and again.skills[0].status == "trial"
    assert [r["action"] for r in store.journal(library)][-3:] == ["rollback", "rollback", "rollback"]
    assert store.journal(library, 1)[0]["to"] == 4
    for target in (6, 99, -1):
        with pytest.raises(EngineError):
            store.rollback(library, to=target)


def test_configure_materialises_a_fresh_library(tmp_path):
    # Node treats library.json as the on-switch: configuring the default mode on a fresh library must write it.
    library = tmp_path / "lib"
    assert store.load(library) == Library() and not library.exists()
    configured = store.configure(library, "auto")
    assert configured.revision == 1 and configured.settings.mode == "auto"
    assert json.loads((library / "library.json").read_text())["settings"] == {"mode": "auto"}
    assert (library / "revisions" / "1.json").is_file()
    assert [(r["revision"], r["action"], r["mode"], r["by"]) for r in store.journal(library)] == [(1, "configure", "auto", "human")]
    before = {p.name: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"}
    assert store.configure(library, "auto").revision == 1
    assert {p.name: p.read_bytes() for p in library.rglob("*") if p.is_file() and p.name != ".lock"} == before
    fresh = tmp_path / "other"
    assert store.configure(fresh, "observe").revision == 1 and store.load(fresh).settings.mode == "observe"


def test_rollback_restarts_the_window_of_skills_whose_status_it_changes(tmp_path):
    library = tmp_path / "lib"
    store.mutate(library, add(make_skill()), action="add", by="human")
    store.mutate(library, add(make_skill("other-advice", status="active", situation="review.start", changed_at=2)),
                 action="add", by="human")
    with (library / "experience.jsonl").open("a") as stream:
        for seq in range(1, 8):
            stream.write(json.dumps({"schema": 1, "run_id": f"run{seq:04d}", "seq": seq}) + "\n")

    def promote(lib):
        return [store.set_status(lib.get("read-first-abc123"), "active", "better", 7)]
    store.mutate(library, promote, action="assess", by="assess")
    with (library / "experience.jsonl").open("a") as stream:
        stream.write(json.dumps({"schema": 1, "run_id": "run0008", "seq": 8}) + "\n")
    rolled = store.rollback(library, 2)
    assert rolled.get("read-first-abc123").status == "trial" and rolled.get("read-first-abc123").changed_at == 8
    assert rolled.get("other-advice").changed_at == 2


def test_revision_snapshots_are_pruned(tmp_path):
    library = tmp_path / "lib"
    store.mutate(library, add(make_skill()), action="add", by="human")
    for index in range(55):
        store.configure(library, "observe" if index % 2 == 0 else "auto")
    names = sorted(int(p.stem) for p in (library / "revisions").glob("*.json"))
    assert len(names) == store.KEEP_REVISIONS and names[-1] == 56 and names[0] == 7
    with pytest.raises(EngineError) as error:
        store.rollback(library, to=3)
    assert error.value.code == "unknown_revision"


def test_human_controls(tmp_path):
    library = tmp_path / "lib"
    proposed = [make_skill("prop-one", status="proposed"), make_skill("prop-two", status="proposed", situation="review.start"),
                make_skill("live-one", status="active", situation="implement.start")]
    for skill in proposed:
        store.mutate(library, add(skill), action="add", by="human")
    assert store.approve(library, "prop-one").get("prop-one").status == "trial"
    assert store.reject(library, "prop-two").get("prop-two").status == "retired"
    assert store.lock(library, "live-one").get("live-one").locked
    revision = store.load(library).revision
    assert store.lock(library, "live-one").revision == revision
    assert not store.unlock(library, "live-one").get("live-one").locked
    disabled = store.disable(library, "live-one").get("live-one")
    assert disabled.status == "retired" and disabled.reason == "human"
    assert store.configure(library, "off").settings.mode == "off"
    rows = [r for r in store.journal(library) if r["action"] != "add"]
    assert [r["action"] for r in rows] == ["approve", "reject", "lock", "unlock", "disable", "configure"]
    assert all(r["by"] == "human" for r in rows)
    for call, code in ((lambda: store.approve(library, "prop-one"), "invalid_transition"),
                       (lambda: store.reject(library, "nope-skill"), "unknown_skill"),
                       (lambda: store.disable(library, "live-one"), "invalid_transition")):
        with pytest.raises(EngineError) as error:
            call()
        assert error.value.code == code


def test_journal_text_is_redacted(tmp_path):
    library = tmp_path / "lib"
    secret = "sk-" + "a" * 40

    def apply(lib):
        lib.skills.append(make_skill())
        return [{"action": "add", "skill": lib.skills[0].id, "reason": f"token {secret}"}]
    store.mutate(library, apply, action="add", by="human")
    assert secret not in (library / "journal.jsonl").read_text()


def test_concurrent_mutations_are_serialized(tmp_path):
    library = tmp_path / "lib"
    errors = []

    def worker(prefix):
        try:
            for index in range(10):
                store.mutate(library, add(make_skill(f"{prefix}-{index:02d}", status="active")), action="add", by="human")
        except Exception as exc:  # noqa: BLE001 - surfaced by the assertion below
            errors.append(exc)
    threads = [threading.Thread(target=worker, args=(name,)) for name in ("left", "right")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    final = store.load(library)
    assert final.revision == 20 and len({s.id for s in final.skills}) == 20
    assert sorted(r["revision"] for r in store.journal(library)) == list(range(1, 21))


def test_only_the_newest_retired_skills_are_kept(tmp_path):
    from .conftest import make_record, seed
    from .test_assess import write_records
    library = tmp_path / "lib"
    keep = store.KEEP_RETIRED
    old = [make_skill(f"old-skill-{i:03d}", status="retired", changed_at=i + 1, body=f"Old advice {i}.") for i in range(keep)]
    locked = make_skill("locked-skill", status="retired", changed_at=0, locked=True, body="Locked advice.")
    # A live merge names the oldest retired skill, which is dropped all the same.
    merge = make_skill("live-merge", status="active", situation="review.start", supersedes=["old-skill-000"], body="Merged.")
    trials = [make_skill(f"trial-{i}", situation=s, body=f"Trial {i}.") for i, s in enumerate(("plan.start", "plan.context"))]
    seed(library, *old, locked, merge, *trials)
    assert store.load(library).revision == 1
    # Status changes are stamped with the experience sequence: these retirements are the newest.
    write_records(library, [make_record(f"run{i:05d}", seq=i) for i in range(1, keep + 10)])
    for trial in trials:
        store.disable(library, trial.id)
    current = store.load(library)
    retired = [s for s in current.skills if s.status == "retired" and not s.locked]
    assert len(retired) == keep and {"old-skill-000", "old-skill-001"}.isdisjoint(s.id for s in current.skills)
    assert current.get("locked-skill") is not None and current.get("trial-0").status == "retired"
    assert current.get("live-merge").supersedes == [] and problems(current) == []
    # The journal and the older snapshot still have them, and the next change keeps working.
    assert store.snapshot(library, 1).get("old-skill-000") is not None
    assert any(r.get("skill") == "trial-1" for r in store.journal(library))
    assert store.configure(library, "observe").settings.mode == "observe"
