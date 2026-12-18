"""Synchronous, single-owner run lifecycle over durable SQLite checkpoints."""
import importlib
import json
import logging
import os
import re
import sqlite3
import sys
import threading
import time
import uuid
from collections.abc import Iterable, Iterator
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from typing import Any, cast

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.errors import GraphRecursionError

from scranton_pipeline import privacy, recovery
from scranton_pipeline.agents.gateway import ChatModelGateway
from scranton_pipeline.agents.providers import Role, build_chat_model
from scranton_pipeline.config import EngineConfig, ModelConfig, config_digest, load_config
from scranton_pipeline.errors import EXIT_CODES, EngineError, FailureClass
from scranton_pipeline.graph import build_graph
from scranton_pipeline.grounding import append_trace
from scranton_pipeline.guidance import pinned
from scranton_pipeline.history import load_history
from scranton_pipeline.instructions import enabled as instructions_enabled
from scranton_pipeline.limits import recursion_limit
from scranton_pipeline.models import RunStatus
from scranton_pipeline.nodes.common import Dependencies, cleanup_provider
from scranton_pipeline.nodes.workflow import cleanup_sandbox, json_write, sandbox
from scranton_pipeline.observability import EventLog, UsageLedger, read_status, write_status
from scranton_pipeline.procedure import digest as procedure_digest
from scranton_pipeline.procedure import load as load_procedure
from scranton_pipeline.report import complete_reply, finalize_out_of_band, make_status, now
from scranton_pipeline.skills import recording
from scranton_pipeline.skills import runtime as skills_runtime
from scranton_pipeline.skills import store as skills_store
from scranton_pipeline.state import PipelineState
from scranton_pipeline.tools.environment import bridge_aliases
from scranton_pipeline.tools.process import StopSignal
from scranton_pipeline.tools.secrets import Redactor

EXIT = EXIT_CODES
TERMINAL = {"succeeded", "failed", "cancelled", "rejected"}
LOCAL_TAIL = {"approve_delivery", "apply_to_source", "finalize"}


def invalid(code: str, message: str) -> EngineError:
    return EngineError(FailureClass.INVALID_INPUT, code, message)


@contextmanager
def owner(run_dir: Path) -> Iterator[None]:
    stream = (run_dir / "lock").open("a+b")
    try:
        if stream.seek(0, 2) == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        try:
            if sys.platform == "win32":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl: Any = importlib.import_module("fcntl")
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise invalid("run_active", "Run already has an owner") from None
        try:
            yield
        finally:
            stream.seek(0)
            if sys.platform == "win32":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl = importlib.import_module("fcntl")
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
    finally:
        stream.close()


def parent_guard(stop: StopSignal) -> None:
    def watch() -> None:
        for line in sys.stdin:
            if line.strip() == "stop":
                break
        stop.request_suspend()
    threading.Thread(target=watch, daemon=True).start()


def model_gateway(run_dir: Path, cfg: EngineConfig, ledger: UsageLedger, events: EventLog,
                  stop: StopSignal) -> ChatModelGateway:
    roles: tuple[Role, ...] = ("planner", "implementer", "reviewer")
    chat = {r: build_chat_model(getattr(cfg.models, r), os.environ, ledger=ledger, role=r, run_dir=run_dir, stop=stop) for r in roles}
    return ChatModelGateway(chat, cfg, ledger, events)


@contextmanager
def dependencies(run_dir: Path, cfg: EngineConfig, *, trust_host: bool,
                 guarded: bool = False, models: bool = True,
                 starting: dict[str, Any] | None = None) -> Iterator[Dependencies]:
    metadata = starting if starting is not None else json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    recovery.bind_run(run_dir, metadata, starting=starting is not None)
    if starting is not None:
        json_write(run_dir / "run.json", metadata)
    procedure = pinned(run_dir, cfg.procedure.enabled)
    skills = skills_runtime.pinned(run_dir, cfg.skills.enabled)
    redactor = request_redactor(cfg)
    ledger = UsageLedger(run_dir / "usage.jsonl")
    events = EventLog(run_dir / "events.jsonl", run_dir.name, redactor)
    stop = StopSignal(run_dir / "cancel.requested")
    if guarded:
        parent_guard(stop)
    gateway = model_gateway(run_dir, cfg, ledger, events, stop) if models else ChatModelGateway({}, cfg, ledger, events)
    with closing(gateway), \
            closing(sqlite3.connect(run_dir / "checkpoints.sqlite", check_same_thread=False)) as connection:
        saver = SqliteSaver(connection)
        deps = Dependencies(cfg, run_dir, Path(metadata["workspace"]), gateway, ledger, events, stop, redactor,
                            trust_host=trust_host, checkpointer=saver, procedure=procedure, skills=skills)
        if skills is not None and not cfg.skills.force and metadata.get("demo") is False and cfg.skills.library:
            deps.recording = Path(cfg.skills.library)
        if metadata.get("allocations") == 1:
            deps.allocation_slot = "main"
        previous = read_status(run_dir) if cfg.sandbox.mode == "scranton" else None
        deps.native_ready = bool(previous and previous.sandbox.get("isolated"))
        try:
            yield deps
        finally:
            if cfg.sandbox.mode == "scranton":
                cleanup_sandbox(deps)


def request_redactor(cfg: EngineConfig, *, extra: Iterable[str] = ()) -> Redactor:
    secrets = [value for name, value in os.environ.items() if name.startswith("SCRANTON_PIPELINE_KEY_") or (
        re.search("KEY|TOKEN|SECRET|PASSWORD", name, re.IGNORECASE) and len(value) >= 12
        and value.casefold() not in {"true", "false", "none", "null", "yes", "no", "enabled", "disabled", "undefined", "development", "production", "default", "password", "changeme"}
        and not re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", value) and not Path(value).exists())]
    secrets += [os.environ.get(name, "") for group in bridge_aliases(os.environ).values() for name in group]
    secrets += [os.environ.get(model.api_key_env, "") for model in
                (cfg.models.planner, cfg.models.implementer, cfg.models.reviewer, cfg.models.refiner) if model]
    return Redactor([*secrets, *extra])


def validate_trust(cfg: EngineConfig, trust_host: bool) -> None:
    if cfg.sandbox.mode == "host" and not trust_host:
        raise invalid("host_trust_required", "Host sandbox requires --trust-host on every invocation")


def start(*, source: Path, task: str, cfg: EngineConfig, run_root: Path, run_id: str | None = None,
          workspace_root: Path | None = None, delivery: str = "patch", trust_host: bool = False,
          guarded: bool = False, demo: bool = False, demo_scenario: str = "basic",
          history_file: Path | None = None) -> RunStatus:
    cfg = cfg.model_copy(update={"agents_md": instructions_enabled(cfg.agents_md)})
    procedure = load_procedure(Path(cfg.procedure.graph) if cfg.procedure.graph else None) if cfg.procedure.enabled else None
    validate_trust(cfg, trust_host)
    library = None
    if cfg.skills.enabled:
        # The run copy names an absolute library so the after-run hook does not depend on the resume cwd.
        assert cfg.skills.library is not None
        library_dir = Path(cfg.skills.library).absolute()
        cfg = cfg.model_copy(update={"skills": cfg.skills.model_copy(update={"library": str(library_dir)})})
        library = skills_store.load(library_dir)
    redactor = request_redactor(cfg)
    history = load_history(history_file, redactor) if history_file is not None else None
    run_id = run_id or uuid.uuid4().hex[:12]
    if not re.fullmatch("[a-z0-9]{8,32}", run_id):
        raise invalid("invalid_run_id", "run-id must be 8..32 lowercase letters/digits")
    if not task.strip() or len(task.encode()) > 32768 or (not demo and not source.is_dir()):
        raise invalid("invalid_request", "Task must be nonempty (<=32768 bytes), source must be a directory")
    task = redactor.mask_values(task)
    if len(task.encode()) > 32768:
        raise invalid("invalid_request", "Task exceeds 32768 bytes after filtering credentials")
    source = source.resolve()
    run_dir = (run_root / run_id).resolve()
    workspace_path = (workspace_root / run_id) if workspace_root else run_dir / "workspace"
    workspace = workspace_path.resolve()
    if not demo and any(a.is_relative_to(b) or b.is_relative_to(a) for a, b in ((source, run_dir), (source, workspace))):
        raise invalid("overlapping_paths", "Source, run directory and workspace must not overlap")
    if workspace != run_dir / "workspace" and (workspace.is_relative_to(run_dir) or run_dir.is_relative_to(workspace)):
        raise invalid("overlapping_paths", "External workspace overlaps run directory")
    if workspace.exists():
        raise invalid("workspace_exists", "Workspace already exists")
    # Validate model construction before creating a run directory.
    for role in ("planner", "implementer", "reviewer"):
        model = getattr(cfg.models, role)
        if model.provider == "scripted" and not demo:
            try:
                script = json.loads(Path(model.script_path).read_text(encoding="utf-8"))
                if not isinstance(script, (list, dict)):
                    raise invalid("invalid_script", "Script must be an array or a scope map")
            except (OSError, ValueError) as exc:
                raise invalid("invalid_script", "Cannot load scripted model responses") from exc
        elif model.provider == "openai_compatible" and not os.environ.get(model.api_key_env):
            raise invalid("api_key_missing", "Configured API key environment variable is missing")
    try:
        run_dir.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        raise invalid("run_exists", "Run directory already exists") from None
    (run_dir / "artifacts" / "logs").mkdir(parents=True)
    (run_dir / "delivery").mkdir()
    if procedure is not None:
        json_write(run_dir / "artifacts" / "procedure.json", procedure.model_dump(mode="json", by_alias=True))
    skills = skills_runtime.write(run_dir, skills_runtime.pin(library, run_id, cfg.skills)) if library is not None else None
    if demo:
        from scranton_pipeline.demo.fixture import materialize
        materialize(run_dir, demo_scenario)
    json_write(run_dir / "config.json", cfg.model_dump(mode="json", by_alias=True))
    metadata = {"run_id": run_id, "allocations": 1, "task": task, "source_dir": str(source), "delivery_mode": delivery,
        "created_at": now(), "config_digest": config_digest(cfg), "engine_version": "0.1.0", "workspace": str(workspace_path.absolute() if cfg.sandbox.mode == "scranton" else workspace), "demo": demo,
        **({"cross_run_history": history} if history is not None else {}),
        **({"procedure": {"enabled": True, "name": procedure.name, "digest": procedure_digest(procedure)}} if procedure is not None else {}),
        **({"skills": skills} if skills is not None else {})}
    initial = recovery.initial_state(metadata)
    with owner(run_dir), dependencies(run_dir, cfg, trust_host=trust_host, guarded=guarded, starting=metadata) as deps:
        write_status(run_dir, make_status(initial, deps, node="prepare_workspace"))
        sweep_docker(cfg)
        append_trace(run_dir, {"type": "settings", "mode": cfg.grounding.mode, "weights": cfg.grounding.weights.model_dump()})
        cleanup_provider(deps)
        cleanup_sandbox(deps)
        deps.events.emit("run_started")
        status = drive(deps, initial)
        recording.complete(deps, status.status)
        return status


def suspension_detail(exc: Exception, deps: Dependencies) -> dict[str, Any]:
    def local(match: re.Match[str]) -> str:
        value = match.group(0)
        try:
            return Path(value).relative_to(deps.run_dir).as_posix()
        except ValueError:
            return "[external-path]"
    message = re.sub(r"[A-Za-z]:[\\/][^'\"\r\n]*|(?<![\w:])/[^'\"\s]*", local, str(exc))
    frame = ""
    trace = exc.__traceback__
    while trace is not None:
        module = trace.tb_frame.f_globals.get("__name__", "")
        if module.startswith("scranton_pipeline."):
            frame = module + ":" + trace.tb_frame.f_code.co_name
        trace = trace.tb_next
    return {"exception": type(exc).__name__, "exception_message": deps.redactor.redact(message)[:2000],
        "errno": getattr(exc, "errno", None), "winerror": getattr(exc, "winerror", None), "engine_frame": frame}


def sweep_docker(cfg: EngineConfig) -> None:
    if cfg.sandbox.mode == "docker":
        from scranton_pipeline.tools.sandbox import sweep_expired
        sweep_expired()


def wait_at_gate(state: PipelineState, deps: Dependencies, payload: dict[str, Any], *,
                 failure: dict[str, str] | None = None) -> RunStatus:
    node = "approve_plan" if payload["gate"] == "plan" else "approve_delivery"
    status = make_status(state, deps, status="awaiting_approval", node=node, pending=recovery.pending(payload))
    if failure:
        status = status.model_copy(update={"failure": failure})
    deps.events.emit("gate_waiting", gate=payload["gate"], digest=payload["digest"], revision=payload.get("revision", 0))
    write_status(deps.run_dir, status)
    return status


def preflight_failure(state: PipelineState, deps: Dependencies, exc: EngineError, node: str) -> RunStatus:
    failure = exc.to_failure(node)
    deps.events.emit("failure", **failure)
    finalize_out_of_band({**state, "failure": failure, "outcome": "failed"}, deps)
    failed = read_status(deps.run_dir)
    assert failed is not None
    return failed


def drive(deps: Dependencies, value: Any = None, *, execute: bool = True) -> RunStatus:
    graph = build_graph(deps)
    config = {"configurable": {"thread_id": deps.run_dir.name}, "recursion_limit": recursion_limit(deps.cfg.limits),
              "max_concurrency": max(2, deps.cfg.execution.max_parallel_steps)}
    snapshot = graph.get_state(config)
    existing = snapshot.values
    privacy.restore(existing)
    node = (snapshot.next or ("finalize" if "run_id" in existing else "prepare_workspace",))[0]
    if "run_id" in existing:
        entry = existing
        write_status(deps.run_dir, make_status(entry, deps, node=node))
    elif isinstance(value, dict):
        entry = value  # start already published the first status
    else:
        # The input checkpoint can exist before __start__ has populated
        # visible values. Only an actually empty thread needs new input.
        entry = recovery.bootstrap(deps.run_dir)
        if not snapshot.next and deps.checkpointer.get_tuple(config) is None:
            value = entry
        elif node != "__start__":
            raise invalid("missing_checkpoint", "Invalid initial pipeline checkpoint")
        write_status(deps.run_dir, make_status(entry, deps, node="prepare_workspace"))
        deps.events.emit("run_started")
    try:
        if "run_id" in existing and not snapshot.next:
            # Older versions could consume a failed finalizer and end the
            # graph without publishing a terminal status. Never infer success.
            if not (existing.get("failure") or existing.get("outcome") in TERMINAL):
                raise invalid("missing_checkpoint", "No runnable or finished Pipeline checkpoint")
            finalize_out_of_band(existing, deps)
            repaired = read_status(deps.run_dir)
            assert repaired is not None and repaired.status in TERMINAL
            return repaired
        # Checking, rejecting or finishing a run needs no execution backend.
        executing = execute and node not in LOCAL_TAIL and not deps.stop.should_stop()
        if existing.get("workspace") and executing and deps.cfg.sandbox.mode != "scranton":
            try:
                deps.verify_workspace()
            except EngineError as exc:
                return preflight_failure(entry, deps, exc, node)
        if deps.cfg.sandbox.mode == "scranton" and executing:
            deps.native_ready = False
            box = sandbox(deps)
            try:
                box.preflight()
            except EngineError as exc:
                deps.sandbox_failure(exc, code=exc.code, node=node)
                if existing.get("workspace") and exc.failure_class == FailureClass.INFRASTRUCTURE:
                    # No authorization has been consumed and no code ran.
                    # Give an unacknowledged answer back to the operator.
                    if isinstance(value, recovery.Submission) and value.gate.answer is None:
                        return wait_at_gate(entry, deps, value.gate.payload, failure=exc.to_failure(node))
                    raise
                return preflight_failure(entry, deps, exc, node)
            if existing.get("workspace"):
                try:
                    box.verify_ownership()
                except EngineError as exc:
                    deps.sandbox_failure(exc, code=exc.code, node=node)
                    return preflight_failure(entry, deps, exc, node)
            deps.native_ready = True
            desc = box.describe()
            deps.events.emit("sandbox_ready", **{k: desc[k] for k in ("mode", "backend", "windows_mode", "check_network")})
        if isinstance(value, recovery.Submission):
            value = value.command(deps.run_dir)
        result = graph.invoke(value, config, durability="sync")
        if result.get("__interrupt__"):
            return wait_at_gate(graph.get_state(config).values, deps, result["__interrupt__"][0].value)
        finished = read_status(deps.run_dir)
        if finished is None or finished.status not in TERMINAL:
            raise invalid("missing_terminal_status", "Pipeline stopped without a terminal status")
        return finished
    except GraphRecursionError:
        state = graph.get_state(config).values
        state["failure"] = EngineError(FailureClass.LIMIT, "recursion_limit", "Graph recursion backstop reached").to_failure("runner")
        finalize_out_of_band(state, deps)
        finished = read_status(deps.run_dir)
        assert finished is not None
        return finished
    except Exception as exc:  # noqa: BLE001 - lifecycle boundary preserves resumability
        finished = read_status(deps.run_dir)
        if finished and finished.status in TERMINAL:
            # The terminal status committed. A late event/checkpoint error
            # must never downgrade it or let the last node execute again.
            return finished
        current = graph.get_state(config)
        state = current.values if "run_id" in current.values else entry
        detail = suspension_detail(exc, deps)
        deps.events.emit("warning", code="suspended", message=f"Execution suspended ({type(exc).__name__})", **detail)
        logging.getLogger(__name__).warning(json.dumps({"run_id": deps.run_dir.name, "code": "suspended", **detail}))
        status = make_status(cast(PipelineState, state), deps, status="suspended", node=(current.next or (node,))[0])
        write_status(deps.run_dir, status)
        return status


def installed_completion(model: ModelConfig) -> ModelConfig:
    """Bind Scranton helpers to this installation, leaving other commands intact."""
    if model.provider != "command" or len(model.command) < 2:
        return model
    helper = model.command[1].replace("\\", "/").rsplit("/", 1)[-1]
    if helper not in {"pipeline-pi-complete.js", "pipeline-complete.js"}:
        return model
    try:
        current = json.loads(os.environ.get("SCRANTON_PIPELINE_COMPLETION_COMMAND", "null"))
        if (not isinstance(current, list) or len(current) != 2
                or any(not isinstance(arg, str) or not arg or "\0" in arg
                       or not Path(arg).is_absolute() or not Path(arg).is_file() for arg in current)
                or Path(current[1]).name != "pipeline-complete.js"):
            raise ValueError("Invalid completion command")
    except (OSError, ValueError, TypeError):
        raise invalid("completion_command_missing", "Resume requires the current installation's completion command") from None
    command = [*current, *model.command[2:]]
    return model if command == model.command else model.model_copy(update={"command": command})


def resume_completion_config(cfg: EngineConfig) -> tuple[EngineConfig, list[str]]:
    updates = {}
    for role in ("planner", "implementer", "reviewer"):
        model = getattr(cfg.models, role)
        current = installed_completion(model)
        if current is not model:
            updates[role] = current
    if not updates:
        return cfg, []
    return cfg.model_copy(update={"models": cfg.models.model_copy(update=updates)}), list(updates)


def resume(run_dir: Path, *, gate: str | None = None, decision: str | None = None, digest: str | None = None,
           comment: str = "", trust_host: bool = False, guarded: bool = False, cancelling: bool = False, by: str = "human",
           finish_only: bool = False, local_only: bool = False) -> RunStatus:
    if finish_only and (gate or decision or digest or cancelling):
        raise invalid("invalid_finish", "Local completion cannot submit a decision")
    if by not in {"human", "eval"}:
        raise invalid("invalid_decider", "Gate decider must be human or eval")
    run_dir = run_dir.resolve()
    cfg = load_config(run_dir / "config.json")
    metadata = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    pinned(run_dir, cfg.procedure.enabled)
    skills_runtime.pinned(run_dir, cfg.skills.enabled)
    if not finish_only:
        validate_trust(cfg, trust_host or metadata.get("demo", False) or cancelling)
    if config_digest(cfg) != metadata["config_digest"]:
        raise invalid("config_changed", "Copied run configuration changed")
    with owner(run_dir):
        pinned(run_dir, cfg.procedure.enabled)
        skills_runtime.pinned(run_dir, cfg.skills.enabled)
        saved = read_status(run_dir)
        receipt = run_dir / "delivery" / "final-status.json"
        final = cfg.conversation and receipt.exists()
        if final or saved and saved.status in TERMINAL:
            if gate:
                raise invalid("not_waiting", "Run is already finalizing" if final else "Run is already terminal")
            if final:
                status = RunStatus.model_validate_json(receipt.read_bytes())
                if (status.run_id != run_dir.name or status.status not in TERMINAL
                        or saved and saved.status in TERMINAL and saved.status != status.status):
                    raise invalid("invalid_finish", "Final result disagrees with the saved run")
            else:
                assert saved is not None
                status = saved
            with dependencies(run_dir, cfg, trust_host=False, models=False) as deps:
                cleanup_provider(deps)
                if cfg.conversation:
                    if status.reply is None:
                        snapshot = build_graph(deps).get_state({"configurable": {"thread_id": run_dir.name}})
                        privacy.restore(snapshot.values)
                        status = make_status(snapshot.values, deps, status=status.status, node="finalize")
                    status = complete_reply(status, deps)
                    if status != saved:
                        write_status(run_dir, status)
                else:
                    deps.events.emit("run_finished", status=status.status)
                recording.complete(deps, status.status)
            return status
        if finish_only:
            raise invalid("not_finished", "No terminal result to complete")
        status = saved or startup_status(run_dir, cfg)
        value: Any = None
        if not cancelling:
            if status.pending:
                if gate != status.pending["gate"] or digest != status.pending["digest"] or decision not in {"approve", "reject"}:
                    raise invalid("stale_digest", "Decision must match the pending gate and digest")
            elif gate or decision or digest:
                raise invalid("not_waiting", "Run is not waiting at a gate")
        # Inspect the actual interrupt before binding any credentials. A local
        # decision, including one recovered from its receipt, needs no provider.
        with dependencies(run_dir, cfg, trust_host=trust_host or metadata.get("demo", False),
                          guarded=guarded, models=False) as deps, ExitStack() as resources:
            if not cancelling:
                current_gate = recovery.open_gate(deps.checkpointer, run_dir)
                if status.pending:
                    if current_gate is None or current_gate.answer is not None:
                        raise invalid("stale_digest", "Decision disagrees with checkpoint gate")
                    current_gate.verify(gate, digest)
                    value = recovery.Submission(current_gate, {"decision": decision, "digest": digest, "comment": deps.redactor.mask_values(comment), "by": by})
                elif current_gate is not None:
                    if current_gate.answer is None:
                        snapshot = build_graph(deps).get_state({"configurable": {"thread_id": run_dir.name}})
                        return wait_at_gate(snapshot.values, deps, current_gate.payload)
                    answer = current_gate.answer
                    gate, decision = current_gate.payload["gate"], answer["decision"]
                    if decision == "approve":
                        current_gate.verify(gate, answer["digest"])
                    value = recovery.Submission(current_gate, answer)
            local = cancelling or decision == "reject" or gate == "delivery"
            if not local and value is None:
                # A crash can also follow the checkpoint that consumed the answer.
                snapshot = build_graph(deps).get_state({"configurable": {"thread_id": run_dir.name}})
                local = bool(snapshot.values.get("run_id")) and set(snapshot.next) <= LOCAL_TAIL
            rebound_roles: list[str] = []
            if not local:
                # Missing environment keys do not disable a bridge. It can
                # resolve a local credential independently of this process.
                if local_only:
                    raise invalid("model_unavailable", "This checkpoint needs a model. Restore the original account and resume.")
                # The saved config digest was checked before rebinding installation paths.
                deps.cfg, rebound_roles = resume_completion_config(cfg)
                deps.gateway = resources.enter_context(closing(model_gateway(
                    run_dir, deps.cfg, deps.ledger, deps.events, deps.stop)))
            cleanup_provider(deps)
            sweep_docker(cfg)
            cleanup_sandbox(deps)
            if rebound_roles:
                deps.events.emit("warning", code="completion_command_rebound",
                                 message="Completion helper rebound to the current installation; saved config preserved",
                                 roles=rebound_roles)
            deps.events.emit("run_resumed", gate=gate if not cancelling else None,
                             decision=decision if not cancelling else None,
                             has_feedback=bool(comment) if status.pending and not cancelling else False)
            status = drive(deps, value, execute=not local)
            recording.complete(deps, status.status)
            return status


def startup_status(run_dir: Path, cfg: EngineConfig) -> RunStatus:
    """Recover a launch interrupted just after publishing run.json."""
    if not (run_dir / "checkpoints.sqlite").is_file():
        raise invalid("missing_status", "Run status missing")
    metadata = json.loads((run_dir / "run.json").read_bytes())
    if config_digest(cfg) != metadata["config_digest"]:
        raise invalid("config_changed", "Copied run configuration changed")
    initial = recovery.bootstrap(run_dir)
    with dependencies(run_dir, cfg, trust_host=False, models=False) as deps:
        if deps.checkpointer.get_tuple({"configurable": {"thread_id": run_dir.name}}) is not None:
            raise invalid("missing_status", "Run status missing after execution started")
        status = make_status(initial, deps, status="suspended", node="prepare_workspace")
        write_status(run_dir, status)
        return status


def interrupted_status(run_dir: Path, latest: RunStatus) -> RunStatus:
    # Normalize only after taking ownership away from a dead process. An
    # interrupt can coexist with a saved answer. Such a gate is closed.
    fields: dict[str, Any] = {"status": "suspended", "pending": None, "resumable": True, "pid": None, "updated_at": now()}
    database = run_dir / "checkpoints.sqlite"
    if database.is_file() and not (run_dir / "cancel.requested").exists():
        with closing(sqlite3.connect(database)) as conn:
            gate = recovery.open_gate(SqliteSaver(conn), run_dir)
        if gate and gate.answer is None:
            pending = recovery.pending(gate.payload)
            plan = pending["gate"] == "plan"
            fields.update(status="awaiting_approval", pending=pending, failure=None,
                          phase="approve_plan" if plan else "deliver", node="approve_plan" if plan else "approve_delivery")
            events = EventLog(run_dir / "events.jsonl", run_dir.name, Redactor())
            events.emit("gate_waiting", gate=pending["gate"], digest=pending["digest"], revision=pending.get("revision", 0))
    status = latest.model_copy(update=fields)
    write_status(run_dir, status)
    return read_status(run_dir) or status


def status_run(run_dir: Path) -> RunStatus:
    status = read_status(run_dir)
    if status is None and not (run_dir / "run.json").is_file():
        raise invalid("missing_run", "Run status does not exist")
    if status is None or status.status == "running":
        try:
            with owner(run_dir):
                # The previous owner may have published a gate or final status before unlocking.
                latest = read_status(run_dir)
                if latest is None:
                    return startup_status(run_dir, load_config(run_dir / "config.json"))
                if latest.status != "running":
                    return latest
                return interrupted_status(run_dir, latest)
        except EngineError as exc:
            if exc.code != "run_active" or status is None:
                raise
            return read_status(run_dir) or status
    return status


def cancel(run_dir: Path, *, guarded: bool = False) -> RunStatus:
    status = status_run(run_dir)
    if status.status in TERMINAL:
        return status
    (run_dir / "cancel.requested").touch()
    # The owner may already have passed its last stop check and be closing at a gate.
    for delay in (0.0, 0.02, 0.05, 0.1):
        if delay:
            time.sleep(delay)
        try:
            return resume(run_dir, cancelling=True, guarded=guarded)
        except EngineError as exc:
            if exc.code != "run_active":
                raise
            status = status_run(run_dir)
            if status.status in TERMINAL or status.status == "running":
                break
    return status
