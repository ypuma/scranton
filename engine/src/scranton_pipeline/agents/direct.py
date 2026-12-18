"""Imported only for a configured OpenAI-compatible provider."""
from langchain_openai import ChatOpenAI
from openai import DefaultAsyncHttpxClient
from pydantic import SecretStr

from scranton_pipeline.agents.transport import ManagedProvider
from scranton_pipeline.config import ModelConfig


class DirectChatModel(ChatOpenAI, ManagedProvider):
    async def close_transport(self) -> None:
        await self.root_async_client.close()


def direct_model(cfg: ModelConfig, key: str, proxy: str | None) -> DirectChatModel:
    # LangChain caches its default transports across instances. A run must
    # never close a sibling run's client or reuse one bound to a closed loop.
    client = DefaultAsyncHttpxClient(timeout=cfg.timeout_s, proxy=proxy or None)
    return DirectChatModel(model=cfg.model, base_url=cfg.base_url, api_key=SecretStr(key), max_retries=0,
                           temperature=cfg.temperature, max_completion_tokens=cfg.max_output_tokens,
                           timeout=cfg.timeout_s, openai_proxy="", http_socket_options=(), http_async_client=client)
