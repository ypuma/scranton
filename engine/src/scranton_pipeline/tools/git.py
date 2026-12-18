"""Isolated local Git operations; never calls network commands."""
import hashlib
import logging
import os
import shutil
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from ..errors import EngineError, FailureClass
from .fs import PathPolicy, reserved_sandbox_name
from .process import run_process, scrubbed_env

DEFAULT_IGNORED_DIRS = frozenset({".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache",
                                ".ruff_cache", ".pytest_cache", "dist", "build", "target", ".scratch"})


SANDBOX_EXCLUDES = tuple(f":(exclude,icase,glob)**/{name}{suffix}"
                         for name in (".scranton-sandbox-owned", ".scranton-sandbox-allocation-*")
                         for suffix in ("", "/**"))


def git_available() -> bool:
    return shutil.which("git") is not None


def _git(root: Path, args: Sequence[str], timeout_s: float = 30, *,
         absent: tuple[int, ...] = (), git_dir: Path | None = None, index: Path | None = None) -> str:
    env = scrubbed_env(os.environ, (), {"GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull, "GIT_ATTR_NOSYSTEM": "1"})
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    hooks = (git_dir.parent / (git_dir.name + "-hooks")) if git_dir else Path(os.devnull)
    prefix = ["--git-dir=" + str(git_dir), "--work-tree=" + str(root)] if git_dir else []
    if git_dir:
        prefix += ["-c", "core.excludesFile=" + os.devnull, "-c", "core.attributesFile=" + os.devnull]
    result = run_process(["git", *prefix, "-c", "core.hooksPath=" + str(hooks),
                          "-c", "core.autocrlf=false", "-c", "core.longpaths=true",
                          "-c", "core.fsmonitor=false", "-c", "credential.helper=",
                          "-c", "user.name=Scranton Pipeline", "-c", "user.email=pipeline@localhost", *args],
                         cwd=root, env=env, timeout_s=timeout_s, tail_bytes=8000000,
                         redact_output=False, separate_stderr=True)
    if result.timed_out or result.stopped or (result.exit_code != 0 and result.exit_code not in absent):
        raise EngineError(FailureClass.INFRASTRUCTURE, "git_failed", "Local Git operation failed", detail=result.stderr_tail)
    if result.exit_code != 0:
        return ""
    if result.output_bytes > 8000000:
        raise EngineError(FailureClass.LIMIT, "git_output_exceeded", "Git output exceeds limit")
    if result.invalid_utf8:
        raise EngineError(FailureClass.INVALID_INPUT, "git_encoding", "Git output contains invalid UTF-8")
    if result.stderr_tail and args[0] == "ls-files":
        logging.getLogger(__name__).warning("Git reported a warning while listing source files. Some files may be unavailable.")
    return result.output_tail


def _repository_marker(source: Path) -> bool:
    for folder in (source, *source.parents):
        try:
            (folder / ".git").lstat()
            return True
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise EngineError(FailureClass.INFRASTRUCTURE, "git_probe_failed", "Cannot inspect Git metadata") from exc
    return False


def list_source_files(source: Path, *, timeout_s: float) -> tuple[list[str], bool]:
    # Only a plain directory, or a project ignored by an enclosing repository,
    # may use a walk. A broken Git probe must never silently change membership.
    marker = _repository_marker(source.resolve())
    if git_available():
        inside = _git(source, ["rev-parse", "--is-inside-work-tree"], timeout_s, absent=() if marker else (128,)).strip()
        if inside == "false":
            raise EngineError(FailureClass.INVALID_INPUT, "git_metadata", "Choose a working tree outside Git metadata")
        if inside == "true" and not _git(source, ["check-ignore", "."], timeout_s, absent=(1,)).strip():
            raw = _git(source, ["ls-files", "-co", "--exclude-standard", "-z"], timeout_s)
            return sorted({p for p in raw.split("\0") if p}), True
    elif marker:
        raise EngineError(FailureClass.INFRASTRUCTURE, "git_missing", "Git is required to list repository files")
    files: list[str] = []
    for root, dirs, names in os.walk(source, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in DEFAULT_IGNORED_DIRS
                         and not (Path(root) / d).is_symlink() and not (Path(root) / d).is_junction())
        files.extend((Path(root) / name).relative_to(source).as_posix() for name in sorted(names))
    return sorted(files), False


@dataclass(frozen=True)
class Change:
    path: str
    action: str
    before: str
    blob: str
    mode: str

    @staticmethod
    def matches(name: str, data: bytes) -> bool:
        # Git's object name includes the length and type. Support repositories
        # using either of Git's object formats.
        hasher = hashlib.new("sha1" if len(name) == 40 else "sha256", usedforsecurity=False)
        hasher.update(f"blob {len(data)}\0".encode("ascii"))
        hasher.update(data)
        return hasher.hexdigest() == name


class WorkspaceRepo:
    def __init__(self, workspace: Path, git_dir: Path | None = None, *, timeout_s: float = 30) -> None:
        self.workspace = workspace.resolve()
        self.git_dir = (git_dir or workspace.parent / (workspace.name + ".git")).resolve()
        if self.git_dir.is_relative_to(self.workspace):
            raise ValueError("Git metadata must be outside workspace")
        self.timeout_s = timeout_s

    @classmethod
    def init(cls, workspace: Path, git_dir: Path | None = None, *, timeout_s: float = 30) -> "WorkspaceRepo":
        workspace.mkdir(parents=True, exist_ok=True)
        repo = cls(workspace, git_dir, timeout_s=timeout_s)
        repo.git_dir.parent.mkdir(parents=True, exist_ok=True)
        (repo.git_dir.parent / (repo.git_dir.name + "-hooks")).mkdir(exist_ok=True)
        repo._run(["init", "--template=", "--initial-branch=main"])
        info = repo.git_dir / "info"
        info.mkdir(parents=True, exist_ok=True)
        with (info / "exclude").open("a", encoding="utf-8", newline="\n") as stream:
            stream.write("\n/.[pP][iI][pP][eE][lL][iI][nN][eE]/\n")
        # Recovery restores the bytes we copied or verified, even if a source
        # .gitattributes requests a checkout conversion. Keep diff policy intact.
        (info / "attributes").write_text("* -text -ident -filter -working-tree-encoding\n", encoding="utf-8")
        return repo

    def _run(self, args: Sequence[str]) -> str:
        return _git(self.workspace, args, self.timeout_s, git_dir=self.git_dir)

    def commit_all(self, message: str) -> str:
        self._run(["add", "-A", "--", ".", *SANDBOX_EXCLUDES])
        self._run(["-c", "commit.gpgsign=false", "commit", "--no-verify", "--allow-empty", "-m", message])
        return self.head()

    def commit_snapshot(self, paths: Sequence[str]) -> str:
        # A previous interrupted preparation can leave a populated index.
        if (self.git_dir / "index").exists():
            self._run(["read-tree", "--empty"])
        self.add_paths(paths, force=True)
        return self.commit_paths([], "Pipeline snapshot")

    def commit_paths(self, paths: Sequence[str], message: str) -> str:
        policy = PathPolicy(self.workspace, (), ())
        safe = [policy.normalize(p) for p in paths]
        if safe:
            self.add_paths(safe)
        self._run(["-c", "commit.gpgsign=false", "commit", "--no-verify", "--allow-empty", "-m", message])
        return self.head()

    def add_paths(self, paths: Sequence[str], *, force: bool = False) -> None:
        paths = [p for p in paths if not any(reserved_sandbox_name(part) for part in p.split("/"))]
        if not paths:
            return
        with tempfile.NamedTemporaryFile(dir=self.git_dir, delete=False) as stream:
            path = Path(stream.name)
            stream.write(b"".join(p.encode("utf-8") + b"\0" for p in paths))
        try:
            self._run(["--literal-pathspecs", "add", "-A", *(["--force"] if force else []),
                       "--pathspec-from-file=" + str(path), "--pathspec-file-nul"])
        finally:
            path.unlink(missing_ok=True)

    def head(self) -> str:
        return self._run(["rev-parse", "HEAD"]).strip()

    def reset_hard(self, commit: str) -> None:
        self._run(["reset", "--hard", commit])
        self._run(["clean", "-fd", "-e", ".[sS][cC][rR][aA][nN][tT][oO][nN]-[sS][aA][nN][dD][bB][oO][xX]-[oO][wW][nN][eE][dD]"])

    def restore_into(self, copy: Path, commit: str, paths: Sequence[str], scratch: Path) -> None:
        """Restore only the requested files in a disposable copy, leaving this repo's index alone."""
        if not paths:
            return
        spec = scratch / "paths"
        spec.write_bytes(b"".join(p.encode("utf-8") + b"\0" for p in paths))
        _git(copy, ["--literal-pathspecs", "restore", "--source=" + commit, "--worktree",
                    "--pathspec-from-file=" + str(spec), "--pathspec-file-nul"],
             self.timeout_s, git_dir=self.git_dir, index=scratch / "index")

    def restore_tracked(self) -> list[str]:
        changed = [p for p in self._run(["diff", "HEAD", "--name-only", "-z"]).split("\0") if p]
        if changed:
            self._run(["restore", "--source=HEAD", "--staged", "--worktree", "--", "."])
        return changed

    def diff(self, base: str, head: str) -> str:
        # Pipeline edits are strictly UTF-8 text. An inherited -diff rule
        # must not hide an entire edit behind "Binary files differ".
        patch = self._run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                           "--text", "--full-index", base, head, "--"])
        if "\0" in patch:
            raise EngineError(FailureClass.SECURITY, "binary_change", "Only textual edits can be reviewed and delivered")
        return patch

    def changes(self, base: str, head: str) -> list[Change]:
        """One ordered inventory, with full blob names from the private commit."""
        raw = self._run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                         "--no-abbrev", "--raw", "-z", base, head, "--"])
        parts = raw.split("\0")
        if parts[-1] or len(parts) % 2 != 1:
            raise EngineError(FailureClass.INFRASTRUCTURE, "git_inventory", "Incomplete change list")
        rows = []
        for i in range(0, len(parts) - 1, 2):
            info, path = parts[i:i + 2]
            before, after, original, blob, action = info.removeprefix(":").split()
            if (not path or action not in {"A", "M", "D"}
                    or not {before, after} <= {"100644", "100755", "000000"}
                    or action == "M" and before != after):
                raise EngineError(FailureClass.SECURITY, "unsupported_change", "Expected regular files without a mode change")
            rows.append(Change(path, action, original, blob, after))
        return rows

    def changed_files(self, base: str, head: str) -> list[tuple[str, str]]:
        parts = self._run(["diff", "--no-renames", "--name-status", "-z", base, head, "--"]).split("\0")
        return [(parts[i], parts[i + 1]) for i in range(0, len(parts) - 1, 2)]

    def numstat(self, base: str, head: str) -> list[tuple[int, int, str]]:
        rows = self.changes(base, head)
        return [(added, removed, change.path) for change, (added, removed)
                in zip(rows, patch_counts(self.diff(base, head), len(rows)), strict=True)]


def patch_counts(patch: str, files: int) -> list[tuple[int, int]]:
    # Git --numstat reports "-" even with --text for a -diff attribute.
    # Count the actual patch. Only unprefixed LF-delimited lines can be
    # headers, even when source text contains Unicode line separators.
    starts = [0] if patch.startswith("diff --git ") else []
    offset = 0
    while (offset := patch.find("\ndiff --git ", offset) + 1):
        starts.append(offset)
    if len(starts) != files:
        raise EngineError(FailureClass.INFRASTRUCTURE, "git_inventory", "Patch and change list disagree")
    counts = []
    for start, end in zip(starts, [*starts[1:], len(patch)]):
        hunk = patch.find("\n@@ ", start, end)
        counts.append((0, 0) if hunk == -1 else (patch.count("\n+", hunk, end), patch.count("\n-", hunk, end)))
    return counts
