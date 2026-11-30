"""Test harness: runs the Node.js gori server from this repository, so the Python client is tested
against the real server rather than a mock.

Needs Node.js 22 or later, and `npm ci` in the repository root. Set GORI_NODE to use another
`node` binary.
"""

from __future__ import annotations

import asyncio
import json
import os
import signal
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import gori

ROOT = Path(__file__).resolve().parents[2]
NODE = os.environ.get("GORI_NODE", "node")
CLI = str(ROOT / "bin" / "gori.js")
TESTS = Path(__file__).resolve().parent

_certs: Path | None = None
NAMES = ("alice", "bob", "carol", "dave")


def certs() -> Path:
    """A directory with a server certificate and certificates for NAMES, made once per run."""
    global _certs
    if _certs is None:
        _certs = Path(tempfile.mkdtemp(prefix="gori-py-certs-"))
        run_cli("gen-cert", str(_certs / "server"), "--cn", "localhost", "--san", "DNS:localhost,IP:127.0.0.1")
        for name in NAMES:
            run_cli("gen-cert", str(_certs / name))
    return _certs


def fingerprint(name: str) -> str:
    return gori.fingerprint_from_pem((certs() / f"{name}.pem").read_text())


def run_cli(*args: str, registry: Path | None = None) -> str:
    env = {**os.environ}
    if registry is not None:
        env["GORI_REGISTRY"] = str(registry)
    result = subprocess.run([NODE, CLI, *args], env=env, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"gori {' '.join(args)} failed: {result.stderr}")
    return result.stdout


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Server:
    """A `gori serve` process."""

    def __init__(self, registry: Path, port: int, *args: str) -> None:
        self.registry = registry
        self.port = port
        self.args = args
        self.log: list[str] = []
        self._process: asyncio.subprocess.Process | None = None
        self._reader: asyncio.Task[None] | None = None

    @property
    def url(self) -> str:
        return f"wss://localhost:{self.port}"

    async def start(self) -> None:
        cert = certs()
        self._process = await asyncio.create_subprocess_exec(
            NODE, CLI, "serve",
            "--cert", str(cert / "server.pem"), "--key", str(cert / "server-key.pem"),
            "--host", "127.0.0.1", "--port", str(self.port), *self.args,
            env={**os.environ, "GORI_REGISTRY": str(self.registry)},
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        )  # fmt: skip
        listening = asyncio.get_running_loop().create_future()

        async def read() -> None:
            assert self._process and self._process.stdout
            async for line in self._process.stdout:
                text = line.decode().rstrip()
                self.log.append(text)
                if "listening on" in text and not listening.done():
                    listening.set_result(None)
            if not listening.done():
                listening.set_exception(RuntimeError("server exited:\n" + "\n".join(self.log)))

        self._reader = asyncio.get_running_loop().create_task(read())
        await asyncio.wait_for(listening, 10)

    async def reload(self) -> None:
        """Makes the server re-read the registry now, instead of within a second."""
        assert self._process
        before = sum("registry reloaded" in line for line in self.log)
        self._process.send_signal(signal.SIGHUP)
        for _ in range(100):
            if sum("registry reloaded" in line for line in self.log) > before:
                return
            await asyncio.sleep(0.02)
        raise RuntimeError("the server did not reload its registry")

    async def stop(self) -> None:
        if self._process and self._process.returncode is None:
            self._process.terminate()
            await self._process.wait()
        if self._reader:
            await self._reader


class GoriTestCase(unittest.IsolatedAsyncioTestCase):
    """Starts a server with alice, bob and carol registered in network "demo"."""

    agents: dict[str, list[str]] = {"alice": ["demo"], "bob": ["demo"], "carol": ["demo"]}
    server_args: tuple[str, ...] = ()

    async def asyncSetUp(self) -> None:
        await asyncio.to_thread(certs)
        self.dir = Path(tempfile.mkdtemp(prefix="gori-py-"))
        self.registry = self.dir / "registry.json"
        for name, networks in self.agents.items():
            args = [str(certs() / f"{name}.pem"), "--name", name]
            for network in networks:
                args += ["--network", network]
            await self.cli("register", *args)
        self.server = Server(self.registry, free_port(), *self.server_args)
        await self.server.start()
        self._clients: list[gori.Client] = []

    async def asyncTearDown(self) -> None:
        for client in self._clients:
            await client.close()
        await self.server.stop()

    async def cli(self, *args: str) -> str:
        """Runs a `gori` CLI command on this test's registry."""
        return await asyncio.to_thread(run_cli, *args, registry=self.registry)

    def make_client(self, name: str, **options: Any) -> gori.Client:
        defaults: dict[str, Any] = {
            "cert": certs() / f"{name}.pem",
            "key": certs() / f"{name}-key.pem",
            "ca": certs() / "server.pem",
        }
        client = gori.Client(self.server.url, **{**defaults, **options})
        self._clients.append(client)
        return client

    async def connect(self, name: str, **options: Any) -> gori.Client:
        return await self.make_client(name, **options).connect()


async def until(predicate: Any, timeout: float = 5.0) -> None:
    """Waits until predicate() is true."""
    for _ in range(int(timeout / 0.01)):
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not met in time")


def node_json(script: str, *args: str) -> Any:
    """Runs a Node.js script with the repository's src/ as `gori`, and parses what it prints."""
    code = f"const gori = require({json.dumps(str(ROOT / 'src'))});\n{script}"
    result = subprocess.run([NODE, "-e", code, "--", *args], capture_output=True, text=True, check=True)
    return json.loads(result.stdout)
