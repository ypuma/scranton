import json

from scranton_pipeline.cli import main
from scranton_pipeline.skills import store

from .conftest import make_skill, seed
from .test_experience import call, write_run


def cli(capsys, *args):
    code = main(["skills", *map(str, args)])
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 1, lines
    return code, json.loads(lines[0])


def test_every_skills_action(tmp_path, capsys):
    library = tmp_path / "lib"
    code, status = cli(capsys, "status", "--library", library)
    assert code == 0 and status == {"schema": 1, "revision": 0, "mode": "auto", "counts": {"proposed": 0, "trial": 0, "active": 0, "retired": 0},
                                    "experience": 0, "skills": [], "gaps": []}
    assert not library.exists()
    seed(library, make_skill("held-skill", status="proposed"), make_skill("other-skill", status="proposed", situation="review.start"))
    code, status = cli(capsys, "approve", "--library", library, "--id", "held-skill")
    assert code == 0 and status["counts"]["trial"] == 1 and status["revision"] == 2
    entry = next(s for s in status["skills"] if s["id"] == "held-skill")
    assert set(entry) == {"id", "status", "situation", "signal", "title", "body", "goal", "locked", "supersedes", "reason", "evidence"}
    assert cli(capsys, "reject", "--library", library, "--id", "other-skill")[1]["counts"]["retired"] == 1
    assert next(s for s in cli(capsys, "lock", "--library", library, "--id", "held-skill")[1]["skills"] if s["id"] == "held-skill")["locked"]
    assert not next(s for s in cli(capsys, "unlock", "--library", library, "--id", "held-skill")[1]["skills"] if s["id"] == "held-skill")["locked"]
    assert cli(capsys, "disable", "--library", library, "--id", "held-skill")[1]["counts"]["retired"] == 2
    assert cli(capsys, "configure", "--library", library, "--mode", "observe")[1]["mode"] == "observe"
    code, rolled = cli(capsys, "rollback", "--library", library)
    # A rollback restores skills only; the mode stays what configure set.
    assert code == 0 and rolled["mode"] == "observe" and rolled["revision"] == 8
    code, rolled = cli(capsys, "rollback", "--library", library, "--to", "2")
    assert rolled["counts"] == {"proposed": 1, "trial": 1, "active": 0, "retired": 0}
    code, journal = cli(capsys, "journal", "--library", library, "--limit", "3")
    assert code == 0 and [r["action"] for r in journal["journal"]] == ["configure", "rollback", "rollback"]
    code, error = cli(capsys, "approve", "--library", library, "--id", "missing-skill")
    assert code == 2 and error["failure"]["code"] == "unknown_skill"
    code, error = cli(capsys, "configure", "--library", library, "--mode", "sometimes")
    assert code == 2 and error["failure"]["code"] == "usage"
    assert store.load(library).revision == 9


def test_learn_without_learner_reports_gaps(tmp_path, capsys):
    library = tmp_path / "lib"
    runs = [write_run(tmp_path / f"run{i}", f"learn00{i}", call("planner", "plan.start", "plan:r0", violations=["unseen_target"]))
            for i in range(3)]
    args = [a for run in runs for a in ("--run-dir", run)]
    code, result = cli(capsys, "learn", "--library", library, *args)
    assert code == 0 and result["ingested"] == 3 and result["skipped"] == "no learner model"
    assert result["admitted"] == [] and result["rejected"] == [] and result["promoted"] == [] and result["schema"] == 1
    assert [(g["kind"], g["situation"], g["signal"], g["hits"]) for g in result["gaps"]] == [("create", "plan.start", "violation:unseen_target", 3)]
    code, again = cli(capsys, "learn", "--library", library, *args)
    assert again["ingested"] == 0 and again["gaps"] == result["gaps"]
    assert cli(capsys, "status", "--library", library)[1]["experience"] == 3
    store.configure(library, "observe")
    assert cli(capsys, "learn", "--library", library)[1]["skipped"] == "mode observe"


def test_learn_flags(tmp_path, capsys):
    library = tmp_path / "lib"
    runs = [write_run(tmp_path / f"run{i}", f"flags00{i}", call("planner", "plan.start", "plan:r0", violations=["unseen_target"]))
            for i in range(3)]
    script = tmp_path / "learner.json"
    script.write_text(json.dumps([{"action": "create", "title": "Read before planning", "body": "Request reads of the files you will change.",
                                   "rationale": "Blind plans cite unseen targets."}]))
    real = tmp_path / "real.json"
    real.write_text(json.dumps({"models": {r: {"provider": "openai_compatible", "model": "m"} for r in ("planner", "implementer", "reviewer")}, "allow_no_checks": True}))
    scripted = tmp_path / "scripted.json"
    scripted.write_text(json.dumps({"models": {r: {"provider": "scripted", "model": "m", "script_path": str(script)} for r in ("planner", "implementer", "reviewer")}, "allow_no_checks": True}))
    usage = [
        ("--learner", "planner"),                                   # a configured learner needs --config
        ("--learner", "planner", "--config", real),                 # non-scripted learner without --real-calls
        ("--learner", "refiner", "--config", scripted),             # role not configured
        ("--learner", "planner", "--learner-script", script),       # two learners
        ("--learner-script", script, "--gate-models", "config"),    # config gate models need --config
        ("--learner-script", script, "--max-seconds", "0"),
        ("--learner", "judge"),
    ]
    for args in usage:
        code, error = cli(capsys, "learn", "--library", library, *args)
        assert code == 2 and error["failure"]["code"] == "usage", args
    code, error = cli(capsys, "learn", "--library", library, "--learner-script", script, "--gate", tmp_path / "missing-pack")
    assert code == 2 and error["status"] == "error"
    assert not (library / "library.json").exists() and not (library / "usage.jsonl").exists()
    args = [a for run in runs for a in ("--run-dir", run)]
    # Without a learner the gate is not run, whatever --gate says.
    code, result = cli(capsys, "learn", "--library", library, *args, "--gate", "core", "--trust-host")
    assert code == 0 and result["skipped"] == "no learner model" and "gate" not in result and not (library / "gate").exists()
    code, result = cli(capsys, "learn", "--library", library, "--learner-script", script, "--gate", "none", "--max-seconds", "60")
    assert code == 0 and result["ingested"] == 0 and len(result["admitted"]) == 1 and result["gate"] is None
    skill = store.load(library).get(result["admitted"][0])
    assert (skill.status, skill.situation, skill.signal) == ("trial", "plan.start", "violation:unseen_target")
    code, result = cli(capsys, "learn", "--library", library, "--learner", "planner", "--config", scripted, "--gate", "none")
    assert code == 0 and result["admitted"] == [] and result["skipped"] == "no gap"


def test_learn_on_a_switched_off_library_records_nothing(tmp_path, capsys):
    library = tmp_path / "lib"
    run = write_run(tmp_path / "run", "cliofff1", call("planner", "plan.start", "plan:r0", violations=["unseen_target"]))
    store.configure(library, "off")
    revision = store.load(library).revision
    code, result = cli(capsys, "learn", "--library", library, "--run-dir", run)
    assert code == 0 and result["ingested"] == 0 and result["skipped"] == "mode off" and result["mode"] == "off"
    assert result["promoted"] == result["retired"] == result["gaps"] == []
    assert not (library / "experience.jsonl").exists() and store.load(library).revision == revision
    assert cli(capsys, "status", "--library", library)[1]["experience"] == 0

def test_library_reads_do_not_initialize_the_graph_or_model_client(tmp_path):
    import subprocess
    import sys

    script = """
import sys
from scranton_pipeline.cli import main
for command in [['skills', 'status'], ['skills', 'journal'], ['skills', 'configure', '--mode', 'off']]:
    assert main([*command, '--library', sys.argv[1]]) == 0
for name in ['scranton_pipeline.runner', 'scranton_pipeline.graph', 'scranton_pipeline.agents.gateway',
             'scranton_pipeline.skills.learn', 'langgraph.graph', 'langchain_openai']:
    assert name not in sys.modules, name
"""
    subprocess.run([sys.executable, "-c", script, str(tmp_path / "lib")], check=True, timeout=30)


def test_version_still_validates_the_execution_runtime_in_a_fresh_interpreter():
    import subprocess
    import sys

    script = """
import sys
from scranton_pipeline.cli import main
assert main(['version']) == 0
assert 'scranton_pipeline.runner' in sys.modules
assert 'scranton_pipeline.graph' in sys.modules
"""
    subprocess.run([sys.executable, "-c", script], check=True, timeout=30)
