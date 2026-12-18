"""Credential name policy shared by native validation and check execution."""
import json
import re
from collections.abc import Mapping

from ..errors import EngineError, FailureClass

_GIT_IDENTITY = re.compile(r"GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)", re.IGNORECASE)
_PRIVATE = re.compile(
    r"SCRANTON_(?:RUN_LEASE|PARENT_GUARD|PIPELINE_KEY_)|API[_-]?KEY|TOKEN|SECRET|PASSWORD|"
    r"CREDENTIAL|AUTH|COOKIE|(?:^|_)KEY$|(?:^|_)ACCESS_KEY_ID$|DATABASE_URL|^DBOS_",
    re.IGNORECASE,
)


def private_environment_name(name: str) -> bool:
    return bool(_PRIVATE.search(name) and not _GIT_IDENTITY.fullmatch(name))


def bridge_aliases(env: Mapping[str, str]) -> dict[str, list[str]]:
    """Only names cross the binding. Multiple providers may share one key."""
    try:
        table = json.loads(env.get("SCRANTON_PIPELINE_BRIDGE_ENV", "{}"))
        if isinstance(table, dict) and all(isinstance(group, list) and all(
                isinstance(name, str) and private_environment_name(name) for name in group)
                for group in table.values()):
            return table
    except (ValueError, RecursionError):
        pass
    raise EngineError(FailureClass.INVALID_INPUT, "invalid_bridge_binding", "Invalid completion environment binding")


def completion_environment(command: list[str], env: Mapping[str, str]) -> dict[str, str]:
    # Only the installation's bound completion helper opts into this policy.
    # User-configured commands keep their own environment contract.
    drop = {"SCRANTON_PIPELINE_BRIDGE_ENV"}
    if "SCRANTON_PIPELINE_BRIDGE_ENV" in env and "SCRANTON_PIPELINE_COMPLETION_COMMAND" in env:
        try:
            binding = json.loads(env["SCRANTON_PIPELINE_COMPLETION_COMMAND"])
        except (ValueError, RecursionError):
            raise EngineError(FailureClass.INVALID_INPUT, "invalid_bridge_binding", "Invalid completion command binding") from None
        if command[:2] == binding:
            names = bridge_aliases(env)
            provider = command[3] if len(command) > 3 and command[2] == "--provider" else ""
            selected = {name.upper() for name in names.get(provider, ())}
            drop.update(name.upper() for group in names.values() for name in group if name.upper() not in selected)
    return {k: v for k, v in env.items() if not k.upper().startswith("SCRANTON_PIPELINE_KEY_") and k.upper() not in drop}
