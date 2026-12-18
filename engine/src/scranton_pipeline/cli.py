"""Machine-readable CLI. stdout is reserved for one result JSON line (except graph)."""
import argparse
import importlib.metadata
import json
import platform
import sys
from pathlib import Path
from typing import Any

from scranton_pipeline.config import Limits, load_config
from scranton_pipeline.errors import EXIT_CODES, EngineError, FailureClass
from scranton_pipeline.observability import configure_logging


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> Any:
        raise EngineError(FailureClass.INVALID_INPUT, "usage", message)


def parser() -> argparse.ArgumentParser:
    root = Parser(prog="scranton_pipeline")
    sub = root.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run")
    run.add_argument("--source", type=Path, required=True)
    task = run.add_mutually_exclusive_group(required=True)
    task.add_argument("--task")
    task.add_argument("--task-file", type=Path)
    run.add_argument("--config", type=Path, required=True)
    run.add_argument("--history-file", type=Path)
    for name, command in (("run", run), ("demo", sub.add_parser("demo"))):
        command.add_argument("--run-root", type=Path, required=True)
        command.add_argument("--workspace-root", type=Path)
        command.add_argument("--run-id")
        command.add_argument("--delivery", choices=("patch", "apply"), default="patch")
        command.add_argument("--parent-guard", action="store_true")
        command.add_argument("--conversation", action="store_true", default=None)
        if name == "demo":
            command.add_argument("--sandbox", choices=("scranton", "docker", "host"), default="scranton")
            command.add_argument("--image")
            command.add_argument("--windows-mode", choices=("low", "strict"))
            command.add_argument("--scenario", choices=("basic", "replan", "parallel", "evidence", "answer"), default="basic")
            command.add_argument("--grounding", choices=("enforce", "observe"), default="enforce")
            command.add_argument("--guidance", choices=("true", "false"), default="false")
    sandbox = sub.add_parser("sandbox")
    actions = sandbox.add_subparsers(dest="sandbox_action", required=True)
    for action in ("check", "build"):
        subcommand = actions.add_parser(action)
        subcommand.add_argument("--image")
        if action == "check":
            subcommand.add_argument("--mode", choices=("scranton", "docker"), default="docker")
            subcommand.add_argument("--windows-mode", choices=("low", "strict"))
    run.add_argument("--trust-host", action="store_true")
    res = sub.add_parser("resume")
    res.add_argument("--run-dir", type=Path, required=True)
    res.add_argument("--gate", choices=("plan", "delivery"))
    res.add_argument("--decision", choices=("approve", "reject"))
    res.add_argument("--digest")
    res.add_argument("--comment", default="")
    res.add_argument("--trust-host", action="store_true")
    res.add_argument("--parent-guard", action="store_true")
    res.add_argument("--local-only", action="store_true", help=argparse.SUPPRESS)
    res.add_argument("--finish-only", action="store_true", help=argparse.SUPPRESS)
    for name in ("status", "cancel", "score"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--run-dir", type=Path, required=True)
        if name == "cancel":
            cmd.add_argument("--parent-guard", action="store_true")
    detect = sub.add_parser("detect")
    detect.add_argument("--source", type=Path, required=True)
    graph = sub.add_parser("graph")
    graph.add_argument("--format", choices=("mermaid",), default="mermaid")
    for name in ("eval", "evolve"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--pack", required=True)
        cmd.add_argument("--config", type=Path)
        cmd.add_argument("--graph", required=name == "evolve")
        cmd.add_argument("--models", choices=("scripted", "config"), default="scripted")
        cmd.add_argument("--real-calls", action="store_true")
        cmd.add_argument("--trust-host", action="store_true")
        cmd.add_argument("--out", type=Path, required=name == "evolve", default=Path("eval-output"))
        if name == "eval":
            cmd.add_argument("--tasks")
            cmd.add_argument("--split", choices=("train", "val", "all"), default="all")
        else:
            cmd.add_argument("--rounds", type=int, default=3)
            cmd.add_argument("--max-seconds", type=float, default=3600)
    skills = sub.add_parser("skills")
    learning = skills.add_subparsers(dest="skills_action", required=True)
    for action in ("status", "learn", "journal", "rollback", "approve", "reject", "disable", "lock", "unlock", "configure"):
        cmd = learning.add_parser(action)
        cmd.add_argument("--library", type=Path, required=True)
        if action not in {"learn", "journal", "status"}:
            cmd.add_argument("--expected-revision", type=int)
        if action == "learn":
            cmd.add_argument("--run-dir", type=Path, action="append", default=[])
            cmd.add_argument("--config", type=Path)
            cmd.add_argument("--learner", choices=("refiner", "planner", "implementer", "reviewer"))
            cmd.add_argument("--learner-script", type=Path)
            cmd.add_argument("--real-calls", action="store_true")
            cmd.add_argument("--gate", default="core")
            cmd.add_argument("--gate-models", choices=("scripted", "config"), default="scripted")
            cmd.add_argument("--trust-host", action="store_true")
            cmd.add_argument("--max-seconds", type=float, default=3600)
            cmd.add_argument("--parent-guard", action="store_true")
        elif action == "journal":
            cmd.add_argument("--limit", type=int)
        elif action == "rollback":
            cmd.add_argument("--to", type=int)
        elif action == "configure":
            cmd.add_argument("--mode", choices=("off", "observe", "propose", "auto"), required=True)
        elif action != "status":
            cmd.add_argument("--id", required=True)
    sub.add_parser("version")
    return root


def skills_command(args: argparse.Namespace) -> dict[str, Any]:
    from scranton_pipeline.skills import assess, history, store
    from scranton_pipeline.skills.model import Library
    library_dir: Path = args.library
    action = args.skills_action
    if action == "learn":
        from scranton_pipeline.skills.learn import run_learning
        return run_learning(library_dir, run_dirs=args.run_dir, cfg=load_config(args.config) if args.config else None,
                            learner=args.learner, script=args.learner_script, real_calls=args.real_calls, pack=args.gate,
                            gate_models=args.gate_models, trust_host=args.trust_host, max_seconds=args.max_seconds,
                            guarded=args.parent_guard)
    if action == "journal":
        if args.limit is not None and args.limit < 1:
            raise EngineError(FailureClass.INVALID_INPUT, "usage", "--limit must be positive")
        return {"schema": 1, "journal": store.journal(library_dir, args.limit)}
    library: Library
    expected = getattr(args, "expected_revision", None)
    if expected is not None and expected < 0:
        raise EngineError(FailureClass.INVALID_INPUT, "usage", "--expected-revision must be non-negative")
    if action == "status":
        library = store.load(library_dir)
    elif action == "rollback":
        library = store.rollback(library_dir, args.to, expected_revision=expected)
    elif action == "configure":
        library = store.configure(library_dir, args.mode, expected_revision=expected)
    else:
        library = getattr(store, action)(library_dir, args.id, expected_revision=expected)
    try:
        records = store.records(library_dir) if library_dir.exists() else []
        report: dict[str, Any] = {"experience": len(records),
                                  "gaps": assess.gaps(library, records, rejected=store.rejections(library_dir))}
    except Exception:  # A refresh failure cannot undo an operator decision
        if action == "status":
            raise
        report = {"experience": None, "gaps": None,
                  "warning": "Decision saved. The skill evidence could not be refreshed."}
    if action != "status" and history.pending_revision(library_dir, library.revision):
        report["warning"] = (report.get("warning", "") + " Decision saved. Skill history sync is pending.").strip()
    return {"schema": 1, "revision": library.revision, "mode": library.settings.mode,
            "counts": {k: sum(s.status == k for s in library.skills) for k in ("proposed", "trial", "active", "retired")},
            **report,
            "skills": [s.model_dump(mode="json", include={"id", "status", "situation", "measured_in", "signal", "title", "body", "goal", "locked", "supersedes", "reason", "evidence"})
                       for s in library.skills]}


def graph_text() -> str:
    # Compilation does not execute nodes or access dependencies other than configuration.
    from types import SimpleNamespace

    from scranton_pipeline.demo.fixture import config
    from scranton_pipeline.graph import build_graph
    return str(build_graph(SimpleNamespace(cfg=config(Path.cwd()), checkpointer=None)).get_graph(xray=True).draw_mermaid())  # type: ignore[arg-type]


def main(argv: list[str] | None = None) -> int:
    configure_logging()
    try:
        args = parser().parse_args(argv)
        command = args.command
        # The desktop uses version to check the full runtime. Keep that probe
        # honest without starting LangGraph for library and detection requests.
        if command in {"version", "run", "resume", "status", "cancel", "demo"}:
            from scranton_pipeline.runner import cancel, resume, start, status_run
        result: Any
        if command in {"eval", "evolve"}:
            from scranton_pipeline.evals.evaluate import (
                base_config,
                evaluate,
                graph_option,
                summary,
            )
            from scranton_pipeline.evals.pack import load_pack
            pack = load_pack(args.pack)
            cfg = base_config(pack, args.config, args.models, args.real_calls, refiner=command == "evolve")
            graph = graph_option(args.graph)
            if command == "eval":
                result = evaluate(pack, args.out, cfg=cfg, graph=graph, tasks=args.tasks, split=args.split,
                                  models=args.models, trust_host=args.trust_host)
                print(json.dumps(summary(result)))
                return 0 if all(t["expect_met"] for t in result["tasks"]) else 4
            from scranton_pipeline.evals.evolve import run_evolution
            assert graph is not None
            result = run_evolution(pack, graph, args.out, cfg=cfg, models=args.models, rounds=args.rounds,
                                   max_seconds=args.max_seconds, trust_host=args.trust_host)
            print(json.dumps(result))
            return 0
        if command == "skills":
            result = skills_command(args)
            print(json.dumps(result))
            # A cycle stopped by its parent guard is unfinished, like a suspended run.
            return EXIT_CODES["suspended"] if result.get("skipped") == "stopped" else 0
        if command == "sandbox":
            from scranton_pipeline.tools.sandbox import build_image, check_image, sweep_expired
            if args.sandbox_action == "build":
                result = build_image(args.image)
            elif args.mode == "scranton":
                if args.image is not None:
                    raise EngineError(FailureClass.INVALID_INPUT, "usage", "--image requires Docker mode")
                from scranton_pipeline.tools.native_sandbox import check_native
                result = check_native(args.windows_mode)
            else:
                if args.windows_mode is not None:
                    raise EngineError(FailureClass.INVALID_INPUT, "usage", "--windows-mode requires Scranton sandbox mode")
                sweep_expired()
                result = check_image(args.image)
            print(json.dumps(result))
            return 5 if args.sandbox_action == "build" and not result["built"] else 0
        if command == "score":
            from scranton_pipeline.grounding import recompute_summary
            if not (args.run_dir / "run.json").is_file():
                raise ValueError("Not a run directory")
            result = recompute_summary(args.run_dir)
        elif command == "version":
            result = {"version": "0.1.0", "python": platform.python_version(), "langgraph": importlib.metadata.version("langgraph")}
        elif command == "graph":
            print(graph_text())
            return 0
        elif command == "detect":
            from scranton_pipeline.config import DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED
            from scranton_pipeline.tools.fs import PathPolicy
            from scranton_pipeline.tools.git import list_source_files
            from scranton_pipeline.tools.repo_index import build_index, detect_checks, detect_setup
            files, git = list_source_files(args.source, timeout_s=30)
            policy = PathPolicy(args.source, DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED)
            files = [p for p in files if not policy.is_protected(p) and not policy.resolve(p).is_symlink()]
            index = build_index(args.source, files, limits=Limits())
            result = {"git": git, "languages": index.languages, "checks": detect_checks(index), "setup": detect_setup(index)}
        elif command == "demo":
            if args.windows_mode is not None and args.sandbox != "scranton":
                raise EngineError(FailureClass.INVALID_INPUT, "usage", "--windows-mode requires Scranton sandbox mode")
            from scranton_pipeline.demo.fixture import run_demo
            result = run_demo(args.run_root, run_id=args.run_id, workspace_root=args.workspace_root,
                              delivery=args.delivery, guarded=args.parent_guard, sandbox=args.sandbox, image=args.image, windows_mode=args.windows_mode or "low", scenario=args.scenario, grounding=args.grounding, guidance=args.guidance == "true", conversation=bool(args.conversation))
        elif command == "run":
            cfg = load_config(args.config)
            if args.conversation:
                cfg = cfg.model_copy(update={"conversation": True})
            if args.task_file:
                with args.task_file.open("rb") as stream:
                    task = stream.read(32769).decode("utf-8")
            else:
                task = args.task
            result = start(source=args.source, task=task, cfg=cfg, run_root=args.run_root, run_id=args.run_id,
                           workspace_root=args.workspace_root, delivery=args.delivery,
                           trust_host=args.trust_host, guarded=args.parent_guard, history_file=args.history_file)
        elif command == "resume":
            result = resume(args.run_dir, gate=args.gate, decision=args.decision, digest=args.digest,
                            comment=args.comment, trust_host=args.trust_host, guarded=args.parent_guard,
                            finish_only=args.finish_only, local_only=args.local_only)
        elif command == "cancel":
            result = cancel(args.run_dir, guarded=args.parent_guard)
        else:
            result = status_run(args.run_dir)
        if hasattr(result, "model_dump"):
            from scranton_pipeline.public_records import public_status
            print(json.dumps(public_status(result)))
            return EXIT_CODES[result.status]
        print(json.dumps(result))
        return 0
    except (EngineError, OSError, ValueError) as exc:
        error = exc if isinstance(exc, EngineError) else EngineError(FailureClass.INVALID_INPUT, "invalid_input", "Invalid input or inaccessible run files")
        print(json.dumps({"status": "error", "failure": error.to_failure("cli")}))
        return 2
    except Exception as exc:  # noqa: BLE001 - lifecycle boundary preserves resumability
        print(f"Internal CLI error: {type(exc).__name__}", file=sys.stderr)
        print(json.dumps({"status": "error", "failure": {"failure_class": "infrastructure", "code": "internal_error", "message": "Unexpected CLI failure", "node": "cli"}}))
        return 5
