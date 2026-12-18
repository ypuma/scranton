"""Explicit runtime dependencies shared by the fixed graph nodes."""
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from scranton_pipeline.agents.gateway import ModelGateway
from scranton_pipeline.config import DEFAULT_PROTECTED, DEFAULT_WRITE_PROTECTED, EngineConfig
from scranton_pipeline.grounding import GroundingJournal
from scranton_pipeline.observability import EventLog, UsageLedger, iter_rows
from scranton_pipeline.procedure import Graph
from scranton_pipeline.skills.runtime import Pinned
from scranton_pipeline.state import PipelineState, current_step
from scranton_pipeline.tools.allocations import Allocation
from scranton_pipeline.tools.fs import PathPolicy
from scranton_pipeline.tools.git import WorkspaceRepo
from scranton_pipeline.tools.process import StopSignal
from scranton_pipeline.tools.secrets import Redactor


@dataclass
class Dependencies:
    cfg: EngineConfig
    run_dir: Path
    workspace: Path
    gateway: ModelGateway
    ledger: UsageLedger
    events: EventLog
    stop: StopSignal
    redactor: Redactor
    allocation_slot: str | None = field(default=None, kw_only=True)
    recording: Path | None = field(default=None, kw_only=True)
    procedure: Graph | None = field(default=None, kw_only=True)
    skills: Pinned | None = field(default=None, kw_only=True)
    trust_host: bool = False
    checkpointer: Any = None
    git_warning_emitted: bool = False
    native_ready: bool = False
    lane_suffix: str = ""
    git_dir: Path | None = None
    wave_clocks: dict[int, tuple[float, float]] = field(default_factory=dict)

    _journal: GroundingJournal | None = field(default=None, kw_only=True, repr=False)

    def __post_init__(self) -> None:
        # dataclasses.replace shares the run's ID index across lane workspaces.
        if self._journal is None or self._journal.run_dir != self.run_dir:
            self._journal = GroundingJournal(self.run_dir)

    @property
    def allocation(self) -> Allocation | None:
        # Keep a single source of truth for the path. Changing a workspace
        # can never leave its copy or cleanup code bound to the previous one.
        return Allocation(self.run_dir, self.workspace, self.allocation_slot) if self.allocation_slot else None

    @property
    def grounding_log(self) -> GroundingJournal:
        assert self._journal is not None
        return self._journal

    def sandbox_failure(self, exc: Exception, *, code: str, node: str) -> None:
        if self.cfg.sandbox.mode == "scranton" and code in {"sandbox_failed", "output_not_closed"}:
            from scranton_pipeline.tools.native_sandbox import describe_native
            backend = describe_native(self.cfg.sandbox, ready=self.native_ready)["backend"]
            self.events.emit("sandbox_failed", node=node, mode="scranton", backend=backend, code=code, message=str(exc))

    def procedure_event(self, role: str, state: PipelineState, skills: Sequence[str] = ()) -> None:
        from scranton_pipeline.guidance import situation
        active = situation(role, state)
        scope = f"plan:r{state.get('plan_revision', 0)}" if role == "planner" else f"review:{state.get('review_round', 0)}" if role == "reviewer" else scope_id(state)
        self.events.emit("procedure", role=role, scope=scope, situation=active,
                         matched=self.procedure is not None and any(n.id == active for n in self.procedure.nodes))
        if self.skills is not None:
            self.events.emit("skills", role=role, scope=scope, situation=active, shown=list(skills))

    def policy(self) -> PathPolicy:
        return PathPolicy(self.workspace, [*DEFAULT_PROTECTED, *self.cfg.policy.protected_paths],
                          [*DEFAULT_WRITE_PROTECTED, *self.cfg.policy.write_protected_paths])

    def verify_workspace(self, *, require_receipt: bool = False) -> None:
        """Check directory ownership even when cancellation skips backend preflight."""
        if self.allocation is not None:
            self.allocation.verify()
            return
        if self.cfg.sandbox.mode == "scranton":
            from scranton_pipeline.tools.native_sandbox import NativeSandbox
            NativeSandbox(self.cfg.sandbox, self.workspace, self.run_dir).verify_ownership()
        elif self.checkpointer is not None:
            from scranton_pipeline.recovery import verify_workspace
            verify_workspace(self.run_dir, self.workspace, preparing=require_receipt)

    def repo(self) -> WorkspaceRepo:
        if self.allocation is not None:
            self.allocation.verify()
        if (self.workspace / ".git").exists() and not self.git_warning_emitted:
            self.git_warning_emitted = True
            if not any(e.get("type") == "warning" and e.get("data", {}).get("code") == "workspace_git_ignored"
                       for e in iter_rows(self.events.path)):
                self.events.emit("warning", code="workspace_git_ignored", message="Workspace .git entry ignored")
        return WorkspaceRepo(self.workspace, self.git_dir or self.run_dir / "git", timeout_s=self.cfg.limits.git_timeout_s)


def at_commit(workspace: dict[str, Any], head: str, changes: Sequence[tuple[str, str]]) -> dict[str, Any]:
    """Maintain the checkpoint inventory from committed paths only, excluding check products."""
    result = {**workspace, "head_commit": head}
    if any(action in ("A", "D") for action, _ in changes):
        files = set(workspace.get("files", []))
        for action, path in changes:
            if action == "D":
                files.discard(path)
            elif action == "A":
                files.add(path)
        result["files"] = sorted(files)
    return result


def restore_green(state: PipelineState, deps: Dependencies) -> dict[str, Any]:
    deps.verify_workspace(require_receipt=deps.stop.cancel_requested())
    workspace = state["workspace"]
    head, green = workspace["head_commit"], workspace["green_commit"]
    repo = deps.repo()
    repo.reset_hard(green)
    return at_commit(workspace, green, repo.changed_files(head, green) if head != green else [])


def scope_id(state: PipelineState) -> str:
    if state.get("mode") == "integration":
        return f"int:{state['wave']['number']}"
    if state.get("mode") == "revision":
        return f"rev:{state.get('review_round', 0)}"
    step = current_step(state)
    return "step:" + step.id if step else "step:unknown"


def cleanup_provider(deps: Dependencies) -> None:
    import shutil
    root = deps.run_dir / "tmp"
    for path in (*root.joinpath("provider").glob("call-*"), *root.joinpath("delivery").glob("call-*")):
        try:
            if path.is_symlink() or path.is_file():
                path.unlink()
            else:
                shutil.rmtree(path)
        except OSError:
            deps.events.emit("warning", code="cleanup_failed", message="Temporary run files could not be removed")


def planning_key(state: PipelineState, kind: str) -> str:
    return f"plan_{kind}:r{state.get('plan_revision', 0)}"
