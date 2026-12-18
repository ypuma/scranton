"""Use separate CLI processes. Remembered keys must never be the shared state."""
import json
from copy import deepcopy

import pytest

from scranton_pipeline.demo.fixture import PLAN, REVIEW

from .conftest import begin, decision, script


def outputs(run):
    records = []
    for path in ["status.json", "delivery/reply.json", "delivery/report.json"]:
        if (run / path).exists():
            records.append(json.loads((run / path).read_bytes()))
    records.extend(map(json.loads, (run / "events.jsonl").read_text().splitlines()))
    return json.dumps(records, ensure_ascii=False) + (run / "delivery/report.md").read_text()


@pytest.mark.parametrize("placeholder", ['overlap-key-1234567', 'kêy"🪴slash\\end'])
def test_fresh_process_rotation_and_signout(case, monkeypatch, placeholder):
    first, second = placeholder, "signed-in-second-flag"
    case["cfg"]["conversation"] = True
    plan, review = deepcopy(PLAN), deepcopy(REVIEW)
    plan["plan"]["summary"] = "Fix " + first
    plan["plan"]["steps"][0]["title"] = "Addition " + first
    review["summary"] += " " + second
    script(case, "planner", [plan])
    script(case, "reviewer", [review])
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_PLANNER", first)
    code, status = begin(case, delivery="apply")
    assert code == 3 and status["pending"]["gate"] == "plan"
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_PLANNER", second)
    code, after = decision(case, status)
    assert code == 3 and after["pending"]["gate"] == "delivery"
    run = case["root"] / "test0001"
    before_signout = outputs(run)
    monkeypatch.delenv("SCRANTON_PIPELINE_KEY_PLANNER")
    code, final = decision(case, after)
    assert code == 0 and final["delivery"]["applied"]
    done = outputs(run)
    for result in [done, before_signout]:
        for value in (first, second):
            assert value not in result and json.dumps(value, ensure_ascii=False)[1:-1] not in result
    assert "Addition [REDACTED]" in done and "verified [REDACTED]" in done


def test_torn_reference_refuses_a_replacement(case, monkeypatch):
    from scranton_pipeline import privacy
    from scranton_pipeline.errors import EngineError
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    key = 'mixed\tvalue"🫚'
    secrets.Redactor([key, "value", "unused"])
    field = {"review": {"summary": "prefix " + key + " suffix"}}
    refs = privacy.capture({}, field)
    saved = json.dumps(refs)
    assert "mixed" not in saved and "unused" not in saved
    assert len(refs["mask_refs"]["review"]["ranges"]) == 2
    monkeypatch.setattr(secrets, "_KNOWN", set())
    with pytest.raises(EngineError) as caught:
        privacy.restore({"review": {"summary": "moved"}, **refs})
    assert caught.value.code == "invalid_mask_refs"
    assert not secrets.Redactor.literals()
    privacy.restore({**field, **refs})
    assert secrets.Redactor().redact(field["review"]["summary"]) == "prefix [REDACTED] suffix"
    # This is a filter, not an account. It cannot change a different request.
    assert secrets.Redactor().mask_values(key) == key


@pytest.mark.parametrize("cut", ["marker", "artifact"])
def test_new_record_is_never_visible_before_its_marker(tmp_path, monkeypatch, cut):
    import hashlib

    from scranton_pipeline import privacy
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    key = "temporary-phrase"
    secrets.Redactor([key])
    blob = (" " * 1048570 + key).encode()
    file = tmp_path / "candidate.diff"
    marker = tmp_path / "candidate.diff.masks"
    old = b"visible"
    privacy.write_artifact(file, old)
    assert not marker.exists()
    with monkeypatch.context() as patch:
        write = privacy.write_bytes_atomic

        def stop(path, data):
            write(path, data)
            if path == (file if cut == "artifact" else marker):
                raise OSError("Stopped between writes")

        patch.setattr(privacy, "write_bytes_atomic", stop)
        with pytest.raises(OSError):
            privacy.write_artifact(file, blob)
    raw = json.loads(marker.read_bytes())
    assert key not in marker.read_text()
    assert raw == {"sha256": hashlib.sha256(blob).hexdigest(), "ranges": [[1048570, len(key)]]}
    assert file.read_bytes() == (blob if cut == "artifact" else old)
    privacy.write_artifact(file, old)
    assert json.loads(marker.read_text()) == {"sha256": hashlib.sha256(old).hexdigest(), "ranges": []}


def test_partial_patch_keeps_masks_after_signed_out_cancellation(case, monkeypatch):
    from scranton_pipeline.demo.fixture import EDIT

    from .conftest import cli

    phrase = "placeholder-remote-value-09"
    edit = deepcopy(EDIT)
    edit["edits"][0]["replacements"][0]["replace"] += "  # " + phrase
    script(case, "implementer", [edit])
    code, status = begin(case, delivery="apply")
    assert code == 3
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_PLANNER", phrase)
    code, after = decision(case, status)
    assert code == 3 and after["pending"]["gate"] == "delivery"
    run = case["root"] / "test0001"
    directory = run / "delivery"
    masks = json.loads((directory / "candidate.diff.masks").read_bytes())
    assert len(masks["ranges"]) == 1
    monkeypatch.delenv("SCRANTON_PIPELINE_KEY_PLANNER")
    _, final = cli("cancel", "--run-dir", run)
    assert final["status"] == "cancelled"
    patch = (directory / "partial.diff").read_bytes()
    assert phrase.encode() in patch and patch == (directory / "candidate.diff").read_bytes()
    assert json.loads((directory / "partial.diff.masks").read_bytes()) == masks
    assert phrase not in outputs(run)


def test_same_content_replayed_after_a_key_change_preserves_both_masks(tmp_path, monkeypatch):
    from scranton_pipeline import privacy
    from scranton_pipeline.tools import secrets

    path = tmp_path / "candidate.diff"
    data = b"+first-placeholder old then +another-placeholder"
    for value in ("another-placeholder", "first-placeholder", "clean"):
        monkeypatch.setattr(secrets, "_KNOWN", set())
        secrets.Redactor([value])
        privacy.write_artifact(path, data)
    refs = json.loads((tmp_path / "candidate.diff.masks").read_bytes())
    assert [data[i:i + length] for i, length in refs["ranges"]] == [b"first-placeholder", b"another-placeholder"]
