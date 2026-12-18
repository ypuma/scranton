"""Compare retries on a local socket. Use the Pipeline venv and no external providers.

The next call starts immediately after a total timeout or attempted stop at 160 ms.
This puts pressure on socket cleanup independently of any graph retry schedule.
"""
import argparse
import asyncio
import contextvars
import json
import os
import queue
import select
import statistics
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx2
from langchain_openai import ChatOpenAI
from openai import DefaultAsyncHttpxClient, DefaultHttpxClient
from pydantic import SecretStr

from scranton_pipeline.agents.direct import direct_model
from scranton_pipeline.agents.transport import ProviderPool
from scranton_pipeline.config import ModelConfig
from scranton_pipeline.errors import RunCancelled

clock = time.monotonic
lock = threading.Lock()
active = set()
peak = 0
connections = set()
ended = {}
began = {}
answer = json.dumps({"id": "local", "model": "mock", "object": "chat.completion", "created": 0,
    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}],
    "usage": {"prompt_tokens": 11, "completion_tokens": 12, "total_tokens": 23}}).encode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True

    def log_message(self, *_):
        pass

    def do_POST(self):
        global peak
        label = json.loads(self.rfile.read(int(self.headers['content-length'])))['messages'][-1]['content']
        with lock:
            active.add(label)
            connections.add(self.client_address)
            peak = max(peak, len(active))
            began[label] = clock()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            if "trickle" in label or "quiet" in label:
                for i in range(32):
                    if select.select([self.connection], [], [], 0.02)[0]:
                        self.close_connection = True
                        return
                    if "trickle" in label:
                        self.wfile.write(answer[i:i+1])
                self.wfile.write(answer[32:] if "trickle" in label else answer)
            else:
                self.wfile.write(answer)
        except OSError:
            self.close_connection = True
        finally:
            with lock:
                active.remove(label)
                ended[label] = clock()


deadline = contextvars.ContextVar('deadline', default=float('inf'))


class Guard(httpx2.SyncByteStream):
    def __init__(self, stream):
        self.stream = stream

    def __iter__(self):
        for chunk in self.stream:
            if clock() >= deadline.get():
                raise TimeoutError()
            yield chunk

    def close(self):
        self.stream.close()


def hook(resp):
    resp.stream = Guard(resp.stream)


class Approach:
    def __init__(self, name):
        self.name = name
        if name == "current":
            cfg = ModelConfig(model="mock", base_url=url, timeout_s=1.5)
            self.chat = direct_model(cfg, "loopback", None)
            self.pool = ProviderPool([self.chat])
            return
        self.sync_client = DefaultHttpxClient(event_hooks={"response": [hook]} if name == 'guard' else {})
        self.runner = asyncio.Runner()
        self.pending = None
        self.async_client = DefaultAsyncHttpxClient()
        self.chat = self.model(self.async_client)

    def model(self, client):
        return ChatOpenAI(model='mock', api_key=SecretStr('loopback'), base_url=url, max_retries=0,
            http_client=self.sync_client, http_async_client=client, http_socket_options=(), timeout=1.5)

    def close(self):
        if self.name == "current":
            self.pool.close()
            assert not self.pool.thread.is_alive()
            return
        self.runner.run(self.async_client.aclose())
        self.runner.close()
        self.sync_client.close()

    async def acall(self, text, delay):
        async with DefaultAsyncHttpxClient() as client:
            return await asyncio.wait_for(self.model(client).ainvoke(text), delay)

    def call(self, text, delay, *, stop=False):
        if self.name == "current":
            cancel_at = clock() + delay

            def check():
                if stop and clock() >= cancel_at:
                    raise RunCancelled()
                return 10

            return self.pool.call(lambda: self.chat.ainvoke(text), 1.5 if stop else delay, check)
        if self.name == "fresh":
            return self.runner.run(self.acall(text, delay))
        if self.name == "guard" and self.pending:
            self.pending.join(2)
            assert not self.pending.is_alive()
        result = queue.Queue()
        def run():
            if self.name == "guard":
                deadline.set(clock() + delay)
            try:
                result.put(self.chat.invoke(text))
            except Exception:
                result.put(None)
        self.pending = threading.Thread(target=run, daemon=True)
        self.pending.start()
        try:
            return result.get(timeout=(1.5 if stop and self.name == "base" else delay))
        except queue.Empty:
            return None


def measure(name, n=20):
    global peak
    approach = Approach(name)
    for i in range(2):
        assert approach.call(f'warm-{i}', 5).content == 'ok'
    connections.clear()
    successful = []
    for i in range(n):
        start = clock()
        assert approach.call(f'ok-{i}', 2).content == 'ok'
        successful.append((clock() - start) * 1000)
    out = {'name': name, 'warm_ms': round(statistics.median(successful), 3),
           'warm_p95_ms': round(sorted(successful)[int(0.95 * n) - 1], 3),
           'warm_connections': len(connections)}
    for label in ('trickle', 'quiet'):
        peak = 0
        start = clock()
        try:
            approach.call(label, .16, stop=label == 'quiet')
        except (TimeoutError, RunCancelled):
            pass
        result = clock()
        assert label in began and began[label] >= start
        assert approach.call('second', 2).content == 'ok'
        until = clock() + 2
        while active and clock() < until:
            time.sleep(.005)
        assert not active
        out[label + '_ms'] = round((result-start)*1000, 3)
        out[label + '_linger_ms'] = round((ended[label] - result)*1000, 3)
        out[label + '_peak'] = peak
        out[label + '_next_ms'] = round((began['second'] - result)*1000, 3)
    approach.close()
    if name == "current":
        assert out["warm_connections"] == 1 and out["trickle_peak"] == out["quiet_peak"] == 1
    print(json.dumps(out), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", default=3, type=int, choices=range(1, 21))
    args = parser.parse_args()
    for key in ("OPENAI_API_KEY", "OPENAI_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        os.environ.pop(key, None)
        os.environ.pop(key.lower(), None)
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1"
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}/v1"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            variants = ["base", "guard", "current", "fresh"]
            for i in range(args.rounds):
                for name in (variants if i % 2 == 0 else reversed(variants)):
                    measure(name)
        finally:
            server.shutdown()
