"""Own direct-provider sockets on one event loop for the lifetime of a gateway."""
import asyncio
import threading
from abc import ABC, abstractmethod
from collections.abc import Callable, Coroutine, Sequence
from contextvars import Context
from typing import Any

Guard = Callable[[], float | None]
Request = Callable[[], Coroutine[Any, Any, Any]]


class ManagedProvider(ABC):
    """Only clients built for this gateway opt in. Injected sync clients keep their own transport."""

    @abstractmethod
    async def close_transport(self) -> None: ...


async def _bounded(request: Request, seconds: float, guard: Guard | None) -> Any:
    async with asyncio.timeout(seconds):
        if guard is None:
            return await request()
        task = asyncio.create_task(request())
        try:
            while not task.done():
                left = guard()
                await asyncio.wait((task,), timeout=min(0.1, left) if left is not None else 0.1)
            return task.result()
        finally:
            # Await cancellation here. Cancelling just the cross-thread future
            # would let a retry start while its predecessor still owns a socket.
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


class ProviderPool:
    def __init__(self, models: Sequence[ManagedProvider]) -> None:
        self.models = models
        self.loop = asyncio.new_event_loop()
        self.stopped = asyncio.Event()
        self.thread = threading.Thread(target=self._serve, name="pipeline-provider", daemon=True)
        self.thread.start()

    def _serve(self) -> None:
        async def live() -> None:
            await self.stopped.wait()
            await asyncio.gather(*(m.close_transport() for m in self.models), return_exceptions=True)

        with asyncio.Runner(loop_factory=lambda: self.loop) as runner:
            runner.run(live())

    def call(self, request: Request, seconds: float, guard: Guard | None) -> Any:
        if self.stopped.is_set():
            raise RuntimeError("Model transport closed")
        # Leave graph callbacks in the worker that invoked us. Each lane passes its own stop check.
        job = Context().run(asyncio.run_coroutine_threadsafe, _bounded(request, seconds, guard), self.loop)
        return job.result()

    def close(self) -> None:
        if not self.stopped.is_set():
            self.loop.call_soon_threadsafe(self.stopped.set)
        self.thread.join(timeout=2)
