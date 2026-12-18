"""Upgrade recovery uses the installed bridge, never a saved installation path."""
import json
import sys
from pathlib import Path

import pytest

from scranton_pipeline.config import EngineConfig
from scranton_pipeline.demo.fixture import PLAN
from scranton_pipeline.errors import EngineError
from scranton_pipeline.runner import resume_completion_config

from .conftest import begin, cli, script


@pytest.mark.parametrize("saved_helper", [
    "tools/pipeline-pi-complete.js",
    "Z:\\removed installation\\tools\\pipeline-pi-complete.js",
    "/removed-installation/tools/pipeline-complete.js",
])
@pytest.mark.parametrize("suspended", [False, True])
def test_resume_uses_current_completion_helper(case, monkeypatch, saved_helper, suspended):
    current = case["tmp"] / "current installation" / "pipeline-complete.js"
    current.parent.mkdir()
    answers = {role: json.loads(Path(model["script_path"]).read_text())[0]
               for role, model in case["cfg"]["models"].items()}
    answers_path = case["tmp"] / "answers.json"
    answers_path.write_text(json.dumps(answers))
    current.write_text('''import json, os, sys
from pathlib import Path
assert os.environ.get("FIXTURE_API_KEY") == "fx-ok" and "OTHER_API_KEY" not in os.environ
assert sys.argv[1:3] == ["--provider", "fixture"]
request, response = map(Path, sys.argv[-2:])
r = json.loads(request.read_text())
answers = json.loads(Path(sys.argv[3]).read_text())
response.write_text(json.dumps({"text": json.dumps(answers[r["role"]]), "usage": None}))
''')
    monkeypatch.setenv("SCRANTON_PIPELINE_COMPLETION_COMMAND", json.dumps([sys.executable, str(current)]))
    monkeypatch.setenv("SCRANTON_PIPELINE_BRIDGE_ENV", json.dumps({"fixture": ["FIXTURE_API_KEY"], "other": ["OTHER_API_KEY"]}))
    monkeypatch.setenv("FIXTURE_API_KEY", "fx-ok")
    monkeypatch.setenv("OTHER_API_KEY", "fx-other")
    for role in ("implementer", "reviewer"):
        case["cfg"]["models"][role] = {
            "provider": "command", "model": "fixture",
            "command": ["/removed-installation/node", saved_helper, "--provider", "fixture", str(answers_path)],
        }
    if suspended:
        script(case, "planner", [{"__error__": "transient"}] * 3 + [PLAN])
    code, status = begin(case, delivery="apply")
    assert code == (5 if suspended else 3), status
    run_dir = case["root"] / "test0001"
    saved = {name: (run_dir / name).read_bytes() for name in ("config.json", "run.json")}
    if suspended:
        code, status = cli("resume", "--run-dir", run_dir, "--trust-host")
        assert code == 3, status
    for gate in ("plan", "delivery"):
        assert status["pending"]["gate"] == gate, status
        code, status = cli("resume", "--run-dir", run_dir, "--trust-host", "--gate", gate,
                           "--decision", "approve", "--digest", status["pending"]["digest"])
        assert code == (3 if gate == "plan" else 0), status
    assert status["status"] == "succeeded"
    assert "a + b" in (case["source"] / "calculator.py").read_text()
    for name, data in saved.items():
        assert (run_dir / name).read_bytes() == data
    events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text().splitlines()]
    rebound = [event for event in events if event["data"].get("code") == "completion_command_rebound"]
    assert rebound and rebound[0]["data"]["roles"] == ["implementer", "reviewer"]
    assert not list((run_dir / "tmp/provider").iterdir())


@pytest.mark.parametrize("current", [None, "broken", "[]", '["missing", "pipeline-complete.js"]'])
def test_resume_bridge_missing_current_command_fails_closed(case, monkeypatch, current):
    if current is None:
        monkeypatch.delenv("SCRANTON_PIPELINE_COMPLETION_COMMAND", raising=False)
    else:
        monkeypatch.setenv("SCRANTON_PIPELINE_COMPLETION_COMMAND", current)
    case["cfg"]["models"]["implementer"] = {
        "provider": "command", "model": "fixture",
        "command": [sys.executable, "tools/pipeline-pi-complete.js"],
    }
    with pytest.raises(EngineError) as caught:
        resume_completion_config(EngineConfig.model_validate(case["cfg"]))
    assert caught.value.code == "completion_command_missing"


def test_resume_does_not_rebind_custom_commands(case, monkeypatch):
    monkeypatch.setenv("SCRANTON_PIPELINE_COMPLETION_COMMAND", "broken")
    case["cfg"]["models"]["implementer"] = {
        "provider": "command", "model": "fixture", "command": [sys.executable, "custom.py"],
    }
    cfg = EngineConfig.model_validate(case["cfg"])
    effective, roles = resume_completion_config(cfg)
    assert effective is cfg and roles == []


def test_short_aliases_direct_roles_and_refiner_stay_masked_in_diagnostics(case, monkeypatch):
    from scranton_pipeline.runner import request_redactor
    from scranton_pipeline.tools import secrets

    monkeypatch.setattr(secrets, "_KNOWN", set())
    monkeypatch.setenv("SCRANTON_PIPELINE_BRIDGE_ENV", json.dumps({"fixture": ["FIXTURE_API_KEY"]}))
    monkeypatch.setenv("FIXTURE_API_KEY", "alias8")
    monkeypatch.setenv("REFINER_API_KEY", "ref5")
    monkeypatch.setenv("SCRANTON_PIPELINE_KEY_REVIEWER", "tiny")
    models = case["cfg"]["models"]
    models["refiner"] = {**models["planner"], "api_key_env": "REFINER_API_KEY"}
    cfg = EngineConfig.model_validate(case["cfg"])
    assert request_redactor(cfg).redact("alias8 ref5 tiny") == "[REDACTED] [REDACTED] [REDACTED]"


def test_learning_uses_only_the_current_planner_helper(case, monkeypatch):
    from scranton_pipeline.agents import providers
    from scranton_pipeline.skills import learn

    current = case["tmp"] / "pipeline-complete.js"
    current.write_text("")
    monkeypatch.setenv("SCRANTON_PIPELINE_COMPLETION_COMMAND", json.dumps([sys.executable, str(current)]))
    args = ["--provider", "fixture", "--model", "offline", "--route", "2" * 64]
    case["cfg"]["models"]["planner"] = {
        "provider": "command", "model": "offline",
        "command": ["previous-node", "/removed/tools/pipeline-pi-complete.js", *args],
    }
    cfg = EngineConfig.model_validate(case["cfg"])
    seen = []
    build = providers.build_chat_model

    def trace(model, *a, **kw):
        seen.append((kw["role"], model.command))
        return build(model, *a, **kw)

    monkeypatch.setattr(providers, "build_chat_model", trace)
    result = learn.run_learning(case["tmp"] / "library", cfg=cfg, learner="planner", real_calls=True, pack="none")
    assert result["skipped"] == "no gap"
    assert seen == [("refiner", [sys.executable, str(current), *args])]
    assert cfg.models.planner.command[:2] == ["previous-node", "/removed/tools/pipeline-pi-complete.js"]
