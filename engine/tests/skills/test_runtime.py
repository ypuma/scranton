import json

import pytest

from scranton_pipeline.config import SkillsConfig
from scranton_pipeline.errors import EngineError
from scranton_pipeline.skills import runtime
from scranton_pipeline.skills.model import Library, Settings
from scranton_pipeline.skills.runtime import HEADER, Pinned, PinnedSkill, assign, pin, render, text

from .conftest import make_skill

CFG = SkillsConfig(enabled=True, library="lib")


def library(*skills, mode="auto"):
    return Library(skills=list(skills), settings=Settings(mode=mode))


def test_arms_are_deterministic_and_fractions_hold():
    lib = library(make_skill("trial-one"), make_skill("active-one", status="active", situation="review.start"),
                  make_skill("proposed-one", status="proposed"), make_skill("retired-one", status="retired"))
    ids = [f"run{i:05d}" for i in range(2000)]
    arms = [assign(lib, run_id, CFG) for run_id in ids]
    assert arms == [assign(lib, run_id, CFG) for run_id in ids]
    assert all(set(a) == {"trial-one", "active-one"} for a in arms)
    treated = sum(a["trial-one"] == "treatment" for a in arms) / len(ids)
    held = sum(a["active-one"] == "holdout" for a in arms) / len(ids)
    assert abs(treated - 0.5) < 0.04 and abs(held - 0.1) < 0.025
    skewed = sum(assign(lib, r, SkillsConfig(enabled=True, library="lib", trial_fraction=0.2, holdout_fraction=0))["trial-one"] == "treatment" for r in ids) / len(ids)
    assert abs(skewed - 0.2) < 0.03
    assert runtime.unit("a", "b", "trial") == int(__import__("hashlib").sha256(b"a:b:trial").hexdigest()[:8], 16) / 2**32


def test_suppression_force_observe_and_off():
    old = make_skill("old-one", status="active")
    new = make_skill("new-one", supersedes=["old-one"])
    lib = library(old, new)
    ids = [f"run{i:05d}" for i in range(200)]
    for run_id in ids:
        arms = assign(lib, run_id, CFG)
        assert (arms["old-one"] == "suppressed") == (arms["new-one"] == "treatment")
    forced = SkillsConfig(enabled=True, library="lib", force=True, holdout_fraction=0.5)
    assert {tuple(sorted(assign(lib, r, forced).items())) for r in ids} == {(("new-one", "treatment"), ("old-one", "suppressed"))}
    assert {tuple(sorted(assign(library(old), r, forced).items())) for r in ids} == {(("old-one", "shown"),)}
    observed = library(old, new, mode="observe")
    assert {tuple(sorted(assign(observed, r, CFG).items())) for r in ids} == {(("new-one", "control"), ("old-one", "holdout"))}
    pinned = pin(observed, "run00001", CFG)
    assert pinned is not None and pinned.skills == [] and pinned.mode == "observe"
    assert pin(library(old, new, mode="off"), "run00001", CFG) is None
    assert runtime.status(None) == {"enabled": False, "revision": None, "mode": None, "shown": 0, "trial": 0}


def test_pinned_copy_orders_and_carries_only_rendered_text():
    lib = library(make_skill("zeta-active", status="active", evidence={"p_better": 0.5}),
                  make_skill("alpha-active", status="active", evidence={"p_better": 0.5}),
                  make_skill("best-active", status="active", evidence={"p_better": 0.99}),
                  make_skill("trial-one"), make_skill("held-out", status="active", situation="review.start"))
    forced = SkillsConfig(enabled=True, library="lib", force=True)
    pinned = pin(lib, "run00001", forced)
    assert [(s.id, s.rank) for s in pinned.skills] == [("best-active", 0), ("alpha-active", 1), ("zeta-active", 2), ("held-out", 3), ("trial-one", 4)]
    plain = pin(lib, "run00001", SkillsConfig(enabled=True, library="lib", trial_fraction=0.01, holdout_fraction=0.5))
    assert {s.id for s in plain.skills} == {k for k, v in plain.arms.items() if v in {"shown", "treatment"}}
    assert runtime.status(plain)["trial"] == 1 and runtime.status(plain)["shown"] == len(plain.skills)
    shown, ids = text(pinned, "plan.start", 1500)
    assert ids == ["best-active", "alpha-active", "zeta-active", "trial-one"] and shown.startswith(HEADER + "\n- [best-active] ")


def test_render_caps_whole_skills_and_neutralises_citations():
    skills = [PinnedSkill(id=f"skill-{i}", title=f"T{i}", body="b" * 40, situation="plan.start", status="active", rank=i) for i in range(3)]
    full, ids = render(skills, 10000)
    assert ids == ["skill-0", "skill-1", "skill-2"] and full.count("\n") == 3
    line = len(f"\n- [skill-0] T0: {'b' * 40}".encode())
    cut, cut_ids = render(skills, len(HEADER.encode()) + 2 * line + line - 1)
    assert cut_ids == ["skill-0", "skill-1"] and len(cut.encode()) == len(HEADER.encode()) + 2 * line
    assert render(skills, len(HEADER.encode()) + line - 1) == ("", [])
    assert render(skills, 10) == ("", []) and render([], 10000) == ("", [])
    # A skill that does not fit stops rendering, even when a later shorter one would.
    mixed = [skills[0].model_copy(update={"body": "x" * 500}), skills[1]]
    assert render(mixed, len(HEADER.encode()) + line + 5)[1] == []
    cited = PinnedSkill(id="cite-one", title="Use H-0123456789", body="see E-abcdef0123", situation="plan.start", status="trial", rank=0)
    rendered, _ = render([cited], 1000)
    assert "[not evidence]" in rendered and "H-0123456789" not in rendered and "E-abcdef0123" not in rendered
    pinned = Pinned(revision=1, mode="auto", arms={"skill-0": "shown"}, skills=skills)
    assert text(pinned, "review.start", 10000) == ("", []) and text(None, "plan.start", 10000) == ("", [])


def test_pinned_identity_verification(tmp_path):
    run = tmp_path / "run"
    (run / "artifacts").mkdir(parents=True)
    copy = pin(library(make_skill(status="active")), "run00001", SkillsConfig(enabled=True, library="lib", force=True))
    identity = runtime.write(run, copy)
    assert identity == {"enabled": True, "revision": 0, "digest": runtime.digest(copy.dump())}
    (run / "run.json").write_text(json.dumps({"skills": identity}))
    assert runtime.pinned(run, True) == copy and runtime.pinned(run, False) is None
    tampered = copy.dump()
    tampered["skills"][0]["body"] = "Different advice"
    (run / "artifacts" / "skills.json").write_text(json.dumps(tampered))
    for broken in (None, "not json"):
        if broken:
            (run / "artifacts" / "skills.json").write_text(broken)
        with pytest.raises(EngineError) as error:
            runtime.pinned(run, True)
        assert error.value.code == "skills_changed"
    (run / "run.json").write_text(json.dumps({"skills": {"enabled": False}}))
    assert runtime.pinned(run, True) is None
    (run / "run.json").write_text(json.dumps({}))
    with pytest.raises(EngineError):
        runtime.pinned(run, True)
