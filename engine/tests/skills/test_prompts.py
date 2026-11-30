import json
from pathlib import Path

import pytest
from langchain_core.language_models.fake_chat_models import FakeListChatModel
from pydantic import ValidationError

from scranton_pipeline.agents.gateway import ChatModelGateway
from scranton_pipeline.agents.prompts import (
    bounded,
    build_implementer_prompt,
    build_planner_prompt,
    build_reviewer_prompt,
)
from scranton_pipeline.config import EngineConfig, SkillsConfig, config_digest
from scranton_pipeline.demo.fixture import PLAN, config
from scranton_pipeline.models import PlannerTurn
from scranton_pipeline.observability import EventLog, UsageLedger
from scranton_pipeline.procedure import load
from scranton_pipeline.skills.runtime import HEADER, Pinned, PinnedSkill
from scranton_pipeline.tools.secrets import Redactor

BUILDERS = {"planner": build_planner_prompt, "implementer": build_implementer_prompt, "reviewer": build_reviewer_prompt}
SITUATION = {"planner": "plan.repair", "implementer": "implement.repair", "reviewer": "review.repair"}
STATE = {"task": "Fix", "feedback": {"kind": "output_invalid", "message": "repair"}}


def legacy_raw():
    raw = config(Path("/legacy/run"), sandbox="host").model_dump(mode="json", by_alias=True)
    raw["checks"][0]["argv"] = ["python", "-m", "unittest", "-q"]
    return raw


def pinned(*situations, body="Read every file you plan to change."):
    return Pinned(revision=1, mode="auto", arms={f"skill-{i}": "shown" for i in range(len(situations))},
                  skills=[PinnedSkill(id=f"skill-{i}", title=f"Advice {i}", body=body, situation=s, status="active", rank=i)
                          for i, s in enumerate(situations)])


def enabled(cfg, **update):
    return cfg.model_copy(update={"skills": SkillsConfig(enabled=True, library="lib", **update)})


def test_legacy_config_digest_is_unchanged():
    raw = legacy_raw()
    assert config_digest(EngineConfig.model_validate(raw)) == "5730bd7b9d184358d98c9afe6bd15951689158edd946065cbde37238e4b29d41"
    assert "skills" not in EngineConfig.model_validate(raw).model_dump(mode="json", by_alias=True)
    raw.update(procedure={"enabled": True}, conversation=True)
    assert config_digest(EngineConfig.model_validate(raw)) == "800d0a8ff1232e4399c7c058b8e666c2b064c726d3594ca1d7ec4cc8b12ff387"
    assert config_digest(EngineConfig.model_validate({**raw, "skills": {"enabled": False, "library": "x"}})) == "800d0a8ff1232e4399c7c058b8e666c2b064c726d3594ca1d7ec4cc8b12ff387"
    on = EngineConfig.model_validate({**raw, "skills": {"enabled": True, "library": "lib"}})
    assert on.model_dump(mode="json", by_alias=True)["skills"]["library"] == "lib"
    assert config_digest(on) != "800d0a8ff1232e4399c7c058b8e666c2b064c726d3594ca1d7ec4cc8b12ff387"
    assert EngineConfig.model_validate_json(json.dumps(on.model_dump(mode="json", by_alias=True))) == on


def test_skills_config_validation():
    with pytest.raises(ValidationError):
        SkillsConfig(enabled=True)
    for field, value in (("max_bytes", 0), ("trial_fraction", 1), ("holdout_fraction", 0.6), ("library", "")):
        with pytest.raises(ValidationError):
            SkillsConfig(**{"library": "lib", field: value})
    assert SkillsConfig().enabled is False and SkillsConfig().max_bytes == 1500


@pytest.mark.parametrize("role", ["planner", "implementer", "reviewer"])
def test_prompts_byte_identical_without_skills(role, tmp_path):
    cfg = config(tmp_path, sandbox="host")
    builder = BUILDERS[role]
    legacy = builder(STATE, cfg)
    copy = pinned(SITUATION[role])
    for variant in (builder(STATE, cfg, skills=copy), builder(STATE, enabled(cfg), skills=None),
                    builder(STATE, enabled(cfg), skills=pinned("plan.context"))):
        assert (variant.system, variant.user, variant.shown, variant.skills, variant.skills_bytes) == (legacy.system, legacy.user, legacy.shown, [], 0)


@pytest.mark.parametrize("role", ["planner", "implementer", "reviewer"])
def test_skills_block_has_its_own_allowance(role, tmp_path):
    cfg = config(tmp_path, sandbox="host")
    cfg = cfg.model_copy(update={"procedure": cfg.procedure.model_copy(update={"enabled": True})})
    graph = load(None)
    system = bounded(role, {}, [], cfg).system
    cfg = cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": len(system.encode()) + 3000})})
    state = {**STATE, "plan_evidence": [], "bulk": "x"}
    without = BUILDERS[role](state, enabled(cfg), graph=graph)
    prompt = BUILDERS[role](state, enabled(cfg), graph=graph, skills=pinned(SITUATION[role], SITUATION[role]))
    assert prompt.user.startswith(without.user) and prompt.guidance_bytes == without.guidance_bytes > 0
    block = prompt.user[len(without.user):]
    assert block.startswith('\n<<<FILE path="skills">>>\n') and block.endswith("<<<END>>>")
    assert json.loads(block.split("\n")[2])["skills"].startswith(HEADER + "\n- [skill-0] Advice 0: ")
    assert prompt.skills == ["skill-0", "skill-1"] and prompt.skills_bytes == len(block.encode())
    assert len((prompt.system + prompt.user).encode()) <= cfg.limits.max_prompt_bytes + cfg.procedure.max_bytes + cfg.skills.max_bytes
    # The serialized block also respects max_bytes and keeps whole skills only.
    tight = enabled(cfg, max_bytes=len(block.encode()) - 1)
    trimmed = BUILDERS[role](state, tight, graph=graph, skills=pinned(SITUATION[role], SITUATION[role]))
    assert trimmed.skills == ["skill-0"] and trimmed.skills_bytes <= tight.skills.max_bytes and "skill-1" not in trimmed.user
    cited = BUILDERS[role](state, enabled(cfg), skills=pinned(SITUATION[role], body="Cite H-0123456789."))
    assert "H-0123456789" not in cited.user and "[not evidence]" in cited.user


def test_planner_history_does_not_borrow_skill_bytes(tmp_path):
    cfg = enabled(config(tmp_path, sandbox="host"))
    history = {"schema": 1, "truncated": False, "runs": [{"run_id": "old-plan", "status": "failed", "task": "Build visualization",
               "plan": "Read existing tests, then implement visualization", "outcome": "Failed: unread test after attempts"}]}
    task = "continue " + "z" * 20000
    baseline = build_planner_prompt({"task": task}, cfg)
    cap = len((baseline.system + baseline.user).encode()) + 1000
    cfg = cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": cap})})
    state = {"task": task, "cross_run_history": history}
    without = build_planner_prompt(state, cfg)
    prompt = build_planner_prompt(state, cfg, skills=pinned("plan.start", body="b" * 500))
    assert "Build visualization" in without.user and prompt.skills == ["skill-0"] and prompt.skills_bytes > 500
    start = prompt.user.index('\n<<<FILE path="skills">>>')
    assert prompt.user[:start] + prompt.user[start + prompt.skills_bytes:] == without.user
    assert len((prompt.system + prompt.user).encode()) <= cap + prompt.skills_bytes


@pytest.mark.parametrize("skilled", [False, True])
def test_gateway_grants_the_same_allowance(tmp_path, monkeypatch, skilled):
    cfg = config(tmp_path, sandbox="host")
    base = bounded("planner", {"bulk": "x" * 1000}, [], cfg)
    cfg = enabled(cfg.model_copy(update={"limits": cfg.limits.model_copy(update={"max_prompt_bytes": len((base.system + base.user).encode())})}))
    prompt = bounded("planner", {"bulk": "x" * 1000}, [], cfg, skills=(HEADER + "\n- [skill-0] Advice: Read first.", ["skill-0"]) if skilled else ("", []))
    seen = []
    original = FakeListChatModel.invoke
    def capture(self, messages, **kw):
        seen.append(messages)
        return original(self, messages, **kw)
    monkeypatch.setattr(FakeListChatModel, "invoke", capture)
    gateway = ChatModelGateway({"planner": FakeListChatModel(responses=[json.dumps(PLAN)])}, cfg, UsageLedger(tmp_path / "usage.jsonl"),
                               EventLog(tmp_path / "events.jsonl", "gate0001", Redactor()))
    gateway.complete("planner", system=prompt.system, user=prompt.user, schema=PlannerTurn, skills_bytes=prompt.skills_bytes)
    assert seen[0][1].content == prompt.user and str(seen[0][1].content).rstrip().endswith("<<<END>>>")
    assert ("Read first." in seen[0][1].content) is skilled
    seen.clear()
    gateway = ChatModelGateway({"planner": FakeListChatModel(responses=[json.dumps(PLAN)])}, cfg, UsageLedger(tmp_path / "usage2.jsonl"),
                               EventLog(tmp_path / "events.jsonl", "gate0001", Redactor()))
    gateway.complete("planner", system=prompt.system, user=prompt.user, schema=PlannerTurn)
    assert seen[0][1].content == base.user
