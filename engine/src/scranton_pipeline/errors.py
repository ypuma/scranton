"""Errors shared by the graph and controlled adapters."""
from enum import StrEnum
from typing import ClassVar

EXIT_CODES = {"succeeded": 0, "awaiting_approval": 3, "failed": 4, "suspended": 5, "cancelled": 6, "rejected": 6, "running": 0}


class FailureClass(StrEnum):
    INFRASTRUCTURE = "infrastructure"
    LLM_OUTPUT = "llm_output"
    CHECKS_FAILED = "checks_failed"
    IMPLEMENTATION = "implementation"
    SECURITY = "security"
    LIMIT = "limit"
    INVALID_INPUT = "invalid_input"


class EngineError(Exception):
    def __init__(self, failure_class: FailureClass, code: str, message: str, *, detail: str = "") -> None:
        super().__init__(message)
        self.failure_class = failure_class
        self.code = code
        self.message = message
        self.detail = detail

    def to_failure(self, node: str) -> dict[str, str]:
        from .tools.secrets import Redactor
        return {"failure_class": self.failure_class.value, "code": self.code,
                "message": Redactor().redact(self.message), "node": node}


class TransientError(Exception):
    """A retryable provider or transport error, not a terminal engine failure."""

    def __init__(self, message: str, *, retry_after_ms: int = 0) -> None:
        super().__init__(message)
        self.retry_after_ms = retry_after_ms


class RateLimited(TransientError):
    """The provider refused this request before generating a response."""


class ProviderRefused(EngineError):
    """A known refusal before generation, without any upstream text."""

    messages: ClassVar[dict[str, str]] = {
        "limit_reached": "Provider credit, quota or spend limit reached. Check the account before retrying.",
        "sign_in": "Provider access denied. Check the account, permissions and sign-in.",
        "model_unavailable": "Model unavailable. Choose a model offered for this account.",
        "context_exceeded": "Provider context limit reached. Reduce the input or choose a larger context window.",
    }

    def __init__(self, reason: str) -> None:
        super().__init__(FailureClass.INFRASTRUCTURE, "provider_rejected", self.messages[reason])
        self.reason = reason


class RunCancelled(Exception):
    """Stop a live model call or queued lane on operator cancellation."""


class SuspendRequested(Exception):
    """Leave the graph with its checkpoint intact."""
