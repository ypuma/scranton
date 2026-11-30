"""Skill-library fixtures; every path lives under the caller-selected pytest basetemp."""
import json
from pathlib import Path
from typing import Any

import pytest

from scranton_pipeline import runner
from scranton_pipeline.config import EngineConfig
from scranton_pipeline.demo.fixture import EDIT, PLAN, REVIEW, config
from scranton_pipeline.skills import store
from scranton_pipeline.skills.model import Skill

REVIEW_OK = {**REVIEW, "criteria": []}
READS = {"kind": "need_context", "context_requests": [{"kind": "read", "path": "calculator.py"}]}


def make_skill(id: str = "read-first-abc123", *, situation: str = "plan.start", signal: str = "violation:unseen_target",
               status: str = "trial", **kw: Any) -> Skill:
    return Skill.model_validate({"id": id, "title": kw.pop("title", "Read before planning"),
                                 "body": kw.pop("body", "Request reads of every file you plan to modify."),
                                 "situation": situation, "signal": signal, "status": status, **kw})


def make_record(run_id: str, *, arms: dict[str, str] | None = None, hit: bool = False, status: str = "succeeded",
                situation: str = "plan.start", signal: str = "violation:unseen_target", seq: int = 0,
                llm_calls: int = 4, details: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {"schema": 1, "run_id": run_id, "seq": seq, "status": status, "arms": arms or {}, "llm_calls": llm_calls,
            "calls": [{"role": "planner", "lane": None, "scope": "plan:r0", "situation": situation,
                       "signals": [signal] if hit else [], "shown": []}],
            "details": details or []}


def seed(directory: Path, *skills: Skill, mode: str = "auto") -> None:
    def apply(library: Any) -> list[dict[str, Any]]:
        library.skills.extend(skills)
        library.settings.mode = mode
        return [{"action": "add", "skill": s.id} for s in skills]
    store.mutate(directory, apply, action="add", by="human")


def sensitive(needle: str, then: Any, otherwise: Any) -> dict[str, Any]:
    return {"__if_prompt_contains__": needle, "then": then, "else": otherwise}


class Pipeline:
    """A small source repository, scripted roles and a skills-enabled configuration."""

    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.source = tmp / "source"
        self.source.mkdir()
        (self.source / "calculator.py").write_text("def add(a, b):\n    return a - b\n")
        (self.source / "other.py").write_text("VALUE = 0\n")
        (self.source / "test_calculator.py").write_text("import unittest\nfrom calculator import add\nclass Check(unittest.TestCase):\n    def test_add(self): self.assertEqual(add(2, 3), 5)\n")
        from scranton_pipeline.tools.git import WorkspaceRepo
        WorkspaceRepo.init(self.source).commit_all("Test fixture")
        self.library = tmp / "library"
        self.root = tmp / "runs"
        self.raw: dict[str, Any] = config(tmp, sandbox="host").model_dump(mode="json", by_alias=True)
        for role in ("planner", "implementer", "reviewer"):
            self.raw["models"][role]["script_path"] = str(tmp / f"{role}.json")
        self.raw["grounding"] = {"mode": "enforce"}
        self.raw["skills"] = {"enabled": True, "library": str(self.library), "holdout_fraction": 0}
        # Grounding is enforced: a blind first plan (unseen_target) needs the repair turn.
        self.script(planner=[PLAN, PLAN], implementer=[EDIT], reviewer=[REVIEW_OK])

    def script(self, **turns: Any) -> None:
        for role, value in turns.items():
            (self.tmp / f"{role}.json").write_text(json.dumps(value))

    def cfg(self, **skills: Any) -> EngineConfig:
        raw = json.loads(json.dumps(self.raw))
        raw["skills"].update(skills)
        return EngineConfig.model_validate(raw)

    def start(self, run_id: str, **skills: Any) -> Any:
        return runner.start(source=self.source, task="Fix addition", cfg=self.cfg(**skills), run_root=self.root,
                            run_id=run_id, trust_host=True)

    def finish(self, status: Any) -> Any:
        for _ in range(4):
            if status.status != "awaiting_approval":
                break
            status = runner.resume(self.root / status.run_id, gate=status.pending["gate"], decision="approve",
                                   digest=status.pending["digest"], trust_host=True)
        return status

    def run(self, run_id: str, **skills: Any) -> Any:
        return self.finish(self.start(run_id, **skills))


@pytest.fixture
def pipeline(tmp_path: Path) -> Pipeline:
    return Pipeline(tmp_path)
