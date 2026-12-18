"""Protocol-v1 completion subprocess; prompt files never outlive the owned call."""
import json
import tempfile
from pathlib import Path
from typing import Any

from langchain_core.callbacks import CallbackManagerForLLMRun
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import ConfigDict, Field

from scranton_pipeline.config import ModelConfig
from scranton_pipeline.errors import (
    EngineError,
    FailureClass,
    ProviderRefused,
    RateLimited,
    SuspendRequested,
    TransientError,
)
from scranton_pipeline.provider_limits import MAX_DELAY_MS
from scranton_pipeline.tools.environment import completion_environment
from scranton_pipeline.tools.process import StopSignal, run_process
from scranton_pipeline.tools.secrets import Redactor


def _rejection(response: Path) -> tuple[str, int]:
    try:
        if response.stat().st_size <= 128:
            obj = json.loads(response.read_bytes())
            if isinstance(obj, dict) and obj.keys() <= {"rejection", "retry_after_ms"}:
                reason, delay = obj.get("rejection", ""), obj.get("retry_after_ms", 0)
                if (isinstance(reason, str) and type(delay) is int and 0 <= delay <= MAX_DELAY_MS
                        and ("retry_after_ms" not in obj or reason in {"", "rate_limited"})):
                    return reason, delay
    except (OSError, ValueError):
        pass
    return "", 0


class CommandChatModel(BaseChatModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)
    cfg: ModelConfig
    environment: dict[str, str] = Field(exclude=True, repr=False)
    role: str
    run_dir: Path
    stop_signal: StopSignal | None = None

    @property
    def _llm_type(self) -> str:
        return "command"

    def _generate(self, messages: list[BaseMessage], stop: list[str] | None = None,
                  run_manager: CallbackManagerForLLMRun | None = None, **kwargs: Any) -> ChatResult:
        root = self.run_dir / "tmp" / "provider"
        root.mkdir(parents=True, exist_ok=True)
        env = completion_environment(self.cfg.command, self.environment)
        env["SCRANTON_PIPELINE_RESULT_HINTS"] = "1"
        env["SCRANTON_PIPELINE_RETRY_HINTS"] = "1"
        timeout = min(self.cfg.timeout_s, kwargs.get("pipeline_timeout_s", self.cfg.timeout_s))
        env["SCRANTON_PIPELINE_PARENT_TIMEOUT_MS"] = str(max(1, int(timeout * 1000)))
        with tempfile.TemporaryDirectory(prefix="call-", dir=root) as private:
            cwd = Path(private)
            request, response = cwd / "request.json", cwd / "response.json"
            request.write_text(json.dumps({"v": 1, "role": self.role, "model": self.cfg.model,
                "system": "\n".join(str(m.content) for m in messages if m.type == "system"),
                "user": "\n".join(str(m.content) for m in messages if m.type == "human"),
                "max_output_tokens": self.cfg.max_output_tokens, "temperature": self.cfg.temperature}), encoding="utf-8")
            result = run_process([*self.cfg.command, str(request), str(response)], cwd=cwd, env=env,
                                 timeout_s=timeout, stop=self.stop_signal)
            if result.stopped and self.stop_signal and self.stop_signal.suspend_requested():
                raise SuspendRequested()
            if result.exit_code in (1, 75) and not result.timed_out and not result.stopped:
                hint, delay = _rejection(response)
                if result.exit_code == 75 and hint == "rate_limited":
                    raise RateLimited("Provider rate limited the request", retry_after_ms=delay)
                if result.exit_code == 75 and delay and not hint:
                    raise TransientError("Provider temporarily unavailable", retry_after_ms=delay)
                if result.exit_code == 1 and hint in ProviderRefused.messages:
                    raise ProviderRefused(hint)
            if result.timed_out or result.stopped or result.exit_code == 75:
                raise TransientError("Command provider unavailable or stopped")
            detail = Redactor().redact(result.output_tail)[:2000]
            if result.exit_code != 0:
                raise EngineError(FailureClass.INFRASTRUCTURE, "provider_rejected", "Command provider rejected request", detail=detail)
            try:
                if response.stat().st_size > 4_000_000:
                    raise ValueError("Response too large")
                value = json.loads(response.read_text(encoding="utf-8"))
                if not isinstance(value, dict) or not isinstance(value.get("text"), str) or "usage" not in value:
                    raise ValueError("Invalid response")
                usage = value["usage"]
                if usage is not None:
                    if not isinstance(usage, dict) or any(type(usage.get(k)) is not int or usage[k] < 0
                                                       for k in ("input_tokens", "output_tokens")):
                        raise ValueError("Invalid usage")
                    cached = usage.get("cached_input_tokens", 0)
                    if type(cached) is not int or not 0 <= cached <= usage["input_tokens"]:
                        raise ValueError("Invalid usage")
                    usage = {"input_tokens": usage["input_tokens"], "output_tokens": usage["output_tokens"],
                             "total_tokens": usage["input_tokens"] + usage["output_tokens"],
                             **({"input_token_details": {"cache_read": cached}} if cached else {})}
                finish = value.get("finish_reason", "stop")
                if finish not in ("stop", "length"):
                    raise ValueError("Invalid finish reason")
                metadata: dict[str, Any] = {"finish_reason": finish}
                if "observed" in value:
                    counters = value["observed"]
                    if (finish != "length" or usage is not None or not isinstance(counters, dict)
                            or set(counters) != {"input_tokens", "output_tokens"}
                            or any(type(n) is not int or not 0 <= n < 2**53 for n in counters.values())):
                        raise ValueError("Invalid partial usage")
                    metadata["observed"] = counters
                message = AIMessage(content=value["text"], usage_metadata=usage, response_metadata=metadata)
                return ChatResult(generations=[ChatGeneration(message=message)])
            except (OSError, ValueError) as exc:
                raise EngineError(FailureClass.INFRASTRUCTURE, "provider_rejected", "Invalid command provider response", detail=detail) from exc
