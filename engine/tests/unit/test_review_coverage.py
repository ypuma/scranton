"""Make page coverage, checkpointing and per-prompt grounding observable without a provider."""
import copy
import json
from types import SimpleNamespace

import pytest
from test_grounding import grounded as grounded  # noqa: PLC0414

from scranton_pipeline import routing
from scranton_pipeline.agents.prompts import build_implementer_prompt, build_reviewer_prompt
from scranton_pipeline.errors import EngineError
from scranton_pipeline.graph import instrument
from scranton_pipeline.grounding import diff_hunks
from scranton_pipeline.models import Review
from scranton_pipeline.nodes import grounding, workflow
from scranton_pipeline.observability import _rows


def patch(path, index, payload):
    return (f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
            f"@@ -{index} +{index} @@\n-old\n+{payload}\n")


def packet(kwargs):
    return json.loads(kwargs["user"].split('<<<FILE path="request">>>\n')[1].split("\n<<<END>>>")[0])


def fixture(grounded, monkeypatch, *, room=5100, size=2200, files=5):
    state, deps = grounded
    state["run_id"] = "ground001"
    state["source_dir"] = str(deps.workspace)
    state["delivery_mode"] = "patch"
    state["plan"]["acceptance_criteria"][0]["verified_by"] = "review"
    system = build_reviewer_prompt(state, deps.cfg).system
    deps.cfg = deps.cfg.model_copy(update={"limits": deps.cfg.limits.model_copy(
        update={"max_prompt_bytes": len(system.encode()) + room})})
    rows = [{"path": f"src/file {n}.py", "action": "modify"} for n in range(files)]
    parts = [patch(row["path"], 1, f"line{n}" + "x" * size) for n, row in enumerate(rows)]
    monkeypatch.setattr(workflow, "diff_info", lambda *a: ("".join(parts), rows))
    return state, deps, rows, parts


def respond(hunks, status="unclear", *, verdict="approve", cite=None):
    citations = [cite or hunks[0]["evidence_id"]] if status == "met" else []
    return SimpleNamespace(parsed=Review.model_validate({"verdict": verdict, "summary": verdict,
        "criteria": [{"id": "sum", "status": status, "citations": citations}]}))


def walk(state, deps):
    for _ in range(32):
        update = workflow.review(state, deps)
        state.update(json.loads(json.dumps(update)))
        route, reason = routing.decision(routing.after_review, state)
        if route != "review":
            return route
        assert reason == ("output_invalid" if state.get("feedback") else "review_page")
    pytest.fail("unbounded review")


def test_defect_on_an_omitted_page_cannot_be_approved(grounded, monkeypatch):
    state, deps, rows, _parts = fixture(grounded, monkeypatch)
    seen = []

    def complete(role, **kwargs):
        assert len((kwargs["system"] + kwargs["user"]).encode()) <= deps.cfg.limits.max_prompt_bytes
        hunks = packet(kwargs)["hunks"]
        seen.extend(h["path"] for h in hunks)
        defect = any("line4" in h["content"] for h in hunks)
        return respond(hunks, "not_met" if defect else "unclear", verdict="request_changes" if defect else "approve")

    deps.gateway = SimpleNamespace(complete=complete)
    assert walk(state, deps) == "implement"
    assert seen == [r["path"] for r in rows] and not state.get("review_progress")
    assert state["review"]["coverage"]["pages"] > 1
    assert state["review"]["criteria"][0]["status"] == "not_met"


def test_repair_replays_only_unaccepted_page_and_attests_exact_cited_page(grounded, monkeypatch):
    state, deps, _files, _parts = fixture(grounded, monkeypatch)
    calls = []

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        calls.append([h["evidence_id"] for h in hunks])
        if len(calls) == 1:
            return respond(hunks, "met")
        if len(calls) == 2:
            return respond(hunks, "met", cite=calls[0][0])
        return respond(hunks)

    deps.gateway = SimpleNamespace(complete=complete)
    first = workflow.review(state, deps)
    assert first.get("review_progress") and not first.get("review")
    state.update(json.loads(json.dumps(first)))
    assert walk(state, deps) == "ground"
    assert calls[1] == calls[2] and calls.count(calls[0]) == 1
    assert state["review"]["coverage"]["pages"] == len(calls) - 1
    assert grounding.decide_criteria(state, deps)[0]["state"] == "attested"
    rejected = [row for row in _rows(deps.run_dir / "grounding.jsonl") if not row.get("accepted")]
    assert len(rejected) == 1
    assert "unknown_citation" in {v["kind"] for v in rejected[0]["violations"]}


def test_changed_input_cannot_reuse_old_page_approval(grounded, monkeypatch):
    state, deps, _files, parts = fixture(grounded, monkeypatch)
    seen = []

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        seen.append(hunks[0]["content"])
        return respond(hunks)

    deps.gateway = SimpleNamespace(complete=complete)
    state.update(workflow.review(state, deps))
    parts[0] = parts[0].replace("line0", "new-version")
    state.update(workflow.review(state, deps))
    assert "new-version" in seen[1]


def test_large_hunk_shows_every_changed_line_once_in_order(grounded, monkeypatch):
    state, deps, rows, parts = fixture(grounded, monkeypatch, files=1)
    additions = [f"+a{n:04d} 🙂" + "x" * 70 + "\n" for n in range(180)]
    parts[0] = patch(rows[0]["path"], 1, "header") + "".join(additions)
    received = []

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        received.extend(h["content"] for h in hunks)
        return respond(hunks)

    deps.gateway = SimpleNamespace(complete=complete)
    assert walk(state, deps) == "ground"
    assert len(received) > 1 and "".join(received) == parts[0]


def test_oversize_line_fails_before_spending_a_call(grounded, monkeypatch):
    state, deps, _files, _parts = fixture(grounded, monkeypatch, files=1, size=50000)
    deps.gateway = SimpleNamespace(complete=lambda *a, **k: pytest.fail("no evidence fits"))
    with pytest.raises(EngineError) as err:
        workflow.review(state, deps)
    assert err.value.code == "review_coverage_exceeded"


def test_page_failure_survives_graph_instrumentation_with_no_model_call(grounded, monkeypatch):
    state, deps, _files, _parts = fixture(grounded, monkeypatch, files=1, size=50000)
    deps.gateway = SimpleNamespace(complete=lambda *a, **k: pytest.fail("no evidence fits"))
    update = instrument("review", workflow.review, deps)(state)
    assert update["failure"]["code"] == "review_coverage_exceeded"


def test_one_small_diff_stays_one_call_even_with_verbose_logs(grounded, monkeypatch):
    state, deps, _files, _parts = fixture(grounded, monkeypatch, files=2, size=400)
    state["checks"] = [{"id":f"test{i}", "status":"passed", "output_tail":"x" * 6000} for i in range(10)]
    calls = []

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        calls.append(hunks)
        return respond(hunks)

    deps.gateway = SimpleNamespace(complete=complete)
    before = copy.deepcopy(state["checks"])
    assert walk(state, deps) == "ground" and len(calls) == 1 and len(calls[0]) == 2
    assert state["checks"] == before


def test_header_only_and_ambiguous_path_use_structured_file_names():
    path = "src/a b/c.py"
    source = f"diff --git a/{path} b/{path}\nold mode 100644\nnew mode 100755\n"
    row, = diff_hunks(source, paths=[path])
    assert row["path"] == path and row["content"] == source and row["evidence_id"].startswith("H-")

def test_long_validation_message_retries_only_the_rejected_hunks(grounded, monkeypatch):
    state, deps, _rows, _parts = fixture(grounded, monkeypatch)
    calls = []

    def complete(role, **kwargs):
        data = packet(kwargs)
        hunks = data["hunks"]
        calls.append(hunks)
        if len(calls) == 2:
            raise ValueError("Invalid citation " + "🙂" * 1900)
        if len(calls) == 3:
            assert "Invalid citation" in data["validation_feedback"]["message"]
        return respond(hunks)

    deps.gateway = SimpleNamespace(complete=complete)
    assert walk(state, deps) == "ground"
    assert calls[1] == calls[2] and calls.count(calls[0]) == 1


def test_change_request_survives_long_approvals_and_a_tight_revision_prompt(grounded, monkeypatch):
    state, deps, _rows, _parts = fixture(grounded, monkeypatch)

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        late = any("line4" in h["content"] for h in hunks)
        result = respond(hunks, verdict="request_changes" if late else "approve")
        result.parsed.summary = "Keep the last row" if late else "Early approval " * 1200
        return result

    deps.gateway = SimpleNamespace(complete=complete)
    assert walk(state, deps) == "implement"
    prompt = build_implementer_prompt(state, deps.cfg)
    assert not prompt.incomplete
    assert "Keep the last row" in prompt.user and "Early approval" not in prompt.user
    artifact = json.loads((deps.run_dir / "artifacts" / "review-0.json").read_text())
    assert "Early approval" in json.dumps(artifact)


def test_combined_findings_survive_and_late_blocker_reaches_revision(grounded, monkeypatch):
    state, deps, _rows, _parts = fixture(grounded, monkeypatch)

    def complete(role, **kwargs):
        hunks = packet(kwargs)["hunks"]
        late = any("line4" in h["content"] for h in hunks)
        output = respond(hunks, verdict="request_changes" if late else "approve").parsed.model_dump()
        output["findings"] = [{"severity": "minor", "category": "tests", "path": hunks[0]["path"],
                               "description": f"Remark {index}"} for index in range(32)]
        if late:
            output["findings"].append({"severity": "blocking", "category": "tests",
                                      "path": hunks[0]["path"], "description": "Never skip the last row",
                                      "citations": [hunks[0]["evidence_id"]]})
        return SimpleNamespace(parsed=Review.model_validate(output))

    deps.gateway = SimpleNamespace(complete=complete)
    assert walk(state, deps) == "implement"
    artifact = json.loads((deps.run_dir / "artifacts" / "review-0.json").read_text())
    assert len(artifact["findings"]) == 161
    prompt = build_implementer_prompt(state, deps.cfg)
    assert not prompt.incomplete and "Never skip the last row" in prompt.user
    assert "TRUNCATED" in prompt.user
    assert len((prompt.system + prompt.user).encode()) <= deps.cfg.limits.max_prompt_bytes

def test_git_diff_without_text_cannot_be_approved_by_increasing_the_budget(grounded, monkeypatch):
    state, deps, rows, parts = fixture(grounded, monkeypatch, files=1)
    name = rows[0]["path"]
    parts[0] = f"diff --git a/{name} b/{name}\nBinary files a/{name} and b/{name} differ\n"
    deps.gateway = SimpleNamespace(complete=lambda *a, **k: pytest.fail("no text to review"))
    with pytest.raises(EngineError) as err:
        workflow.review(state, deps)
    assert err.value.code == "review_binary_diff" and ".gitattributes" in err.value.message
