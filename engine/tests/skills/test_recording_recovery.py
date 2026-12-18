"""Terminal replay can finish local bookkeeping only for eligible interrupted runs."""
import json

import pytest

from scranton_pipeline import observability, runner
from scranton_pipeline.skills import assess, experience, store

from .conftest import make_record, seed


class Crash(BaseException):
    pass


def interrupted(pipeline, patch, cut):
    status = pipeline.start("book0001")
    assert status.status == "awaiting_approval"
    write_status = observability.write_status
    ingest = experience.ingest
    apply = assess.apply
    emit = observability.EventLog.emit

    def publish(path, current):
        write_status(path, current)
        if current.status in {"succeeded", "failed"} and cut == "published":
            raise Crash()

    def append(*args, **kwargs):
        if cut == "pending":
            raise Crash()
        result = ingest(*args, **kwargs)
        if cut == "ingested":
            raise Crash()
        return result

    def assess_once(*args, **kwargs):
        result = apply(*args, **kwargs)
        if cut == "assessed":
            raise Crash()
        return result

    def notify(self, event_type, *args, **kwargs):
        result = emit(self, event_type, *args, **kwargs)
        if event_type == "skills_updated" and cut == "notified":
            raise Crash()
        return result

    patch.setattr(observability, "write_status", publish)
    patch.setattr(experience, "ingest", append)
    patch.setattr(assess, "apply", assess_once)
    patch.setattr(observability.EventLog, "emit", notify)
    with pytest.raises(Crash):
        pipeline.finish(status)


def journal(run, name):
    return [r["data"] for r in observability.iter_rows(run / "events.jsonl") if r["type"] == name]


@pytest.mark.parametrize("conversation", [False, True])
@pytest.mark.parametrize("cut", ["published", "pending", "ingested", "assessed", "notified"])
def test_finish_only_the_recording_interrupted_by_exit(pipeline, monkeypatch, cut, conversation):
    seed(pipeline.library)
    pipeline.raw["conversation"] = conversation
    with monkeypatch.context() as patch:
        interrupted(pipeline, patch, cut)
    run = pipeline.root / "book0001"
    before = json.loads((run / "status.json").read_bytes())
    original = (run / "usage.jsonl").read_bytes()
    assert before["status"] == "succeeded"
    records = store.records(pipeline.library)
    assert runner.status_run(run).status == "succeeded"
    assert store.records(pipeline.library) == records, "status must not learn"
    monkeypatch.setattr(runner, "model_gateway", lambda *a, **k: pytest.fail("unexpected model"))
    for _ in range(2):
        result = runner.resume(run, trust_host=True)
        assert result.status == "succeeded"
        assert json.loads((run / "status.json").read_bytes()) == before
        assert (run / "usage.jsonl").read_bytes() == original
        assert [r["run_id"] for r in store.records(pipeline.library)] == ["book0001"]
        assert len(journal(run, "skills_updated")) == 1
        assert len(journal(run, "run_finished")) == 1
        assert len(journal(run, "run_reply")) == int(conversation)


def test_switched_off_before_recovery_is_a_permanent_skip(pipeline, monkeypatch):
    seed(pipeline.library)
    with monkeypatch.context() as patch:
        interrupted(pipeline, patch, "published")
    run = pipeline.root / "book0001"
    for mode in ["off", "auto"]:
        store.configure(pipeline.library, mode)
        assert runner.resume(run, trust_host=True).status == "succeeded"
        assert not journal(run, "skills_updated")
        assert not store.records(pipeline.library)


@pytest.mark.parametrize("interrupted_run", [True, False])
def test_evicted_evidence_does_not_return_after_resume(pipeline, monkeypatch, interrupted_run):
    seed(pipeline.library)
    monkeypatch.setattr(experience, "KEEP_RECORDS", 2)
    if interrupted_run:
        with monkeypatch.context() as patch:
            interrupted(pipeline, patch, "ingested")
    else:
        assert pipeline.run("book0001").status == "succeeded"
    run = pipeline.root / "book0001"
    for number in [2, 3]:
        assert experience.append(make_record(f"book000{number}"), pipeline.library)
    assert runner.resume(run, trust_host=True).status == "succeeded"
    assert [r["run_id"] for r in store.records(pipeline.library)] == ["book0002", "book0003"]


@pytest.mark.parametrize("cut", ["ingested", "assessed", "notified"])
def test_skill_change_and_its_confirmation_survive_together(pipeline, monkeypatch, cut):
    from .conftest import make_skill
    from .test_assess import arm_records, write_records

    skill = make_skill()
    seed(pipeline.library, skill)
    write_records(pipeline.library, arm_records("treatment", 5, 5, "control", 5, 0))
    with monkeypatch.context() as patch:
        interrupted(pipeline, patch, cut)
    run = pipeline.root / "book0001"
    for _ in range(2):
        result = runner.resume(run, finish_only=True)
        assert result.status == "succeeded"
        assert store.load(pipeline.library).get(skill.id).status == "active"
        promoted = [r for r in store.journal(pipeline.library) if r["action"] == "promote"]
        assert len(promoted) == 1
        assert journal(run, "skills_updated") == [
            {"ingested": True, "promoted": [skill.id], "retired": [], "revision": promoted[0]["revision"]}]


def test_finish_only_never_executes_an_unfinished_checkpoint(pipeline, monkeypatch):
    from scranton_pipeline.errors import EngineError

    status = pipeline.start("book0001")
    assert status.status == "awaiting_approval"
    run = pipeline.root / status.run_id
    before = {name: (run / name).read_bytes() for name in ("status.json", "events.jsonl", "usage.jsonl")}
    monkeypatch.setattr(runner, "model_gateway", lambda *a, **k: pytest.fail("unexpected model"))
    for options, code in (({}, "not_finished"), ({"gate": "plan", "decision": "approve"}, "invalid_finish")):
        with pytest.raises(EngineError) as error:
            runner.resume(run, finish_only=True, **options)
        assert error.value.code == code
    assert before == {name: (run / name).read_bytes() for name in before}
    assert not store.records(pipeline.library)
