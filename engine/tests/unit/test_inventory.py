"""Git discovery and engine-owned snapshots must agree on source membership."""
import os
import subprocess
import sys
from pathlib import Path

import pytest

from scranton_pipeline.errors import EngineError
from scranton_pipeline.tools.git import WorkspaceRepo, list_source_files
from scranton_pipeline.tools.process import scrubbed_env


def git(root: Path, *args: str) -> None:
    env = scrubbed_env(os.environ, (), {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull})
    subprocess.run(["git", *args], cwd=root, env=env, check=True, capture_output=True)


def repository(tmp_path: Path) -> Path:
    source = tmp_path / "source"
    source.mkdir()
    git(source, "init", "--template=")
    (source / "build").mkdir()
    (source / "build" / "keep.txt").write_text("tracked\n")
    (source / "ignored.log").write_text("ignored\n")
    (source / ".gitignore").write_text("build/\n*.log\n")
    git(source, "add", "-f", "--", "build/keep.txt")
    return source


def test_incomplete_repository_never_becomes_a_plain_directory(tmp_path):
    source = repository(tmp_path)
    assert list_source_files(source, timeout_s=5) == ([".gitignore", "build/keep.txt"], True)
    with (source / ".git/config").open("a") as stream:
        stream.write("\n[broken\n")
    for folder in (source, source / "build"):
        with pytest.raises(EngineError, match="Git"):
            list_source_files(folder, timeout_s=5)


def test_git_metadata_is_not_a_plain_source(tmp_path):
    source = repository(tmp_path)
    for folder in (source / ".git", source / ".git/objects"):
        with pytest.raises(EngineError, match="Git"):
            list_source_files(folder, timeout_s=5)


def test_ignored_project_and_ordinary_folder_are_still_standalone(tmp_path):
    source = repository(tmp_path)
    nested = source / "tmp-project"
    nested.mkdir()
    (nested / "app.py").write_text("pass\n")
    (source / ".gitignore").write_text("tmp-project/\n")
    assert list_source_files(nested, timeout_s=5) == (["app.py"], False)


@pytest.mark.skipif(os.name == "nt" or getattr(os, "geteuid", lambda: 0)() == 0, reason="POSIX directory modes")
def test_git_warning_does_not_replace_first_filename(tmp_path, caplog):
    source = repository(tmp_path)
    hidden = source / "unavailable"
    hidden.mkdir()
    (hidden / "ignored").write_text("not readable")
    hidden.chmod(0)
    try:
        assert list_source_files(source, timeout_s=5) == ([".gitignore", "build/keep.txt"], True)
        assert any("Git" in line and "warning" in line.lower() for line in caplog.messages)
    finally:
        hidden.chmod(0o700)


@pytest.mark.skipif(sys.platform != "linux", reason="byte filenames on Linux")
def test_non_utf8_git_paths_never_merge(tmp_path):
    source = repository(tmp_path)
    for suffix in (b"\xfe", b"\xff"):
        with open(os.fsencode(source) + b"/file-" + suffix, "wb") as stream:
            stream.write(b"content")
    with pytest.raises(EngineError, match="UTF-8"):
        list_source_files(source, timeout_s=5)


def test_snapshot_tracks_manifest_and_only_manifest_even_on_second_preparation(tmp_path):
    work = tmp_path / "workspace"
    repo = WorkspaceRepo.init(work)
    (work / "old").write_text("old")
    repo.commit_all("prior interrupted preparation")
    (work / "old").unlink()
    (work / ".gitignore").write_text("*.log\n")
    (work / "fixture.log").write_text("intentionally tracked")
    (work / "excluded").write_text("not in snapshot")
    commit = repo.commit_snapshot([".gitignore", "fixture.log"])
    assert repo._run(["ls-tree", "-rz", "--name-only", commit]).split("\0") == [".gitignore", "fixture.log", ""]
    (work / "fixture.log").write_text("check damaged file")
    assert repo.restore_tracked() == ["fixture.log"]
    assert (work / "fixture.log").read_text() == "intentionally tracked"


def test_external_worktree_is_independent_of_global_exclusions(tmp_path, monkeypatch):
    home = tmp_path / "home"
    config = home / ".config/git"
    config.mkdir(parents=True)
    (config / "ignore").write_text("*.local\n")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    work = tmp_path / "work"
    repo = WorkspaceRepo.init(work)
    (work / "new.local").write_text("first")
    ref = repo.commit_all("base")
    assert repo._run(["ls-tree", "-r", "--name-only", ref]) == "new.local\n"
    (work / "other.local").write_text("second")
    updated = repo.commit_paths(["other.local"], "second")
    assert repo.changed_files(ref, updated) == [("A", "other.local")]


def test_private_git_recovery_preserves_crlf_and_literal_ident(tmp_path):
    work = tmp_path / "work"
    repo = WorkspaceRepo.init(work)
    (work / ".gitattributes").write_bytes(b"*.txt text eol=lf ident\n")
    expected = b"$Id$\r\nabc\r\n"
    (work / "text.txt").write_bytes(expected)
    head = repo.commit_all("base")
    (work / "text.txt").write_bytes(b"damage")
    repo.reset_hard(head)
    assert (work / "text.txt").read_bytes() == expected

@pytest.mark.parametrize("seed", [12, 49, 114, 302])
def test_reviewed_line_counts_match_git_on_text_edits(tmp_path, seed):
    import random

    from scranton_pipeline.grounding import diff_hunks
    from scranton_pipeline.tools.git import patch_counts

    rng = random.Random(seed)
    repo = WorkspaceRepo.init(tmp_path / "work")
    (repo.workspace / ".gitattributes").write_bytes(b"*.data -diff\n")
    changes = []
    items = ["--- content", "+++ content", "\u2028diff --git a/b b/b", "x\u0085@@ fake", "CONTEXT",
             "\rBinary files old and new differ", "Grüße", "☃", "", "untouched", "---", "+++"]

    def content():
        end = rng.choice(["\n", "\r\n"])
        value = end.join(rng.choices(items, k=rng.randrange(40)))
        return (value + rng.choice(["", end])).encode()

    for i in range(256):
        name = f"src-{i} b/{seed} Grüße {i}.data"
        path = repo.workspace / name
        path.parent.mkdir()
        action = rng.choice("AMMD")
        before = None if action == "A" else content()
        if before is not None:
            path.write_bytes(before)
        after = None if action == "D" else content()
        if after == before:
            after = b"x"
        changes.append((path, after))
    base = repo.commit_all("before")
    for path, after in changes:
        if after is None:
            path.unlink()
        else:
            path.write_bytes(after)
    head = repo.commit_all("after")
    patch = repo.diff(base, head)
    rows = repo.changes(base, head)
    assert len(rows) == len(changes)
    stats = patch_counts(patch, len(rows))

    # Force text on Git's own numstat oracle. Without this override
    # -diff gives "- -" even for git diff --text --numstat.
    with (repo.git_dir / "info/attributes").open("a") as out:
        out.write("* diff\n")
    oracle = repo._run(["diff", "--no-renames", "--numstat", "-z", base, head, "--"])
    expected = [line.split("\t", 2) for line in oracle.split("\0") if line]
    assert [(str(a), str(d), row.path) for row, (a, d) in zip(rows, stats, strict=True)] == list(map(tuple, expected))
    paths = [row.path for row in rows]
    hunks = diff_hunks(patch, paths=paths)
    assert list(dict.fromkeys(h["path"] for h in hunks)) == paths
    assert all("\u2028diff --git" in h["content"] or "\u2028" not in h["content"] for h in hunks)
