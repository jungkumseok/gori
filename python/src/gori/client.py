"""The gori client for asyncio. See README.md for usage and docs/PROTOCOL.md for the protocol."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import math
import os
import random
import ssl
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable, Union
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from websockets.asyncio.client import ClientConnection, connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import _protocol as P
from .errors import (
    AuthError,
    ConnectionClosedError,
    GoriError,
    NotConnectedError,
    RemoteError,
    TimeoutError,
    error_from_frame,
)
from .schema import compile_schema

__all__ = ["Client", "RequestContext", "Stream"]

logger = logging.getLogger("gori")

PathLike = Union[str, "os.PathLike[str]"]
Header = dict[str, Any]
#: `(schema) -> (value) -> list of error strings, or None`. Plug in a full JSON Schema validator here.
Validator = Callable[[Any], Callable[[Any], Union[list[str], None]]]

_USER_AGENT = "gori-python/0.1.0"


@dataclass
class _Trace:
    """The message whose handler is running: what messages sent from inside it continue."""

    trace_id: str
    message_id: str
    hops: int
    deadline: float | None = None  # time.monotonic() at which the request being handled expires


# Shared by all clients, so a handler on one client that calls out through another continues the trace.
_current: ContextVar[_Trace | None] = ContextVar("gori_trace", default=None)


@dataclass
class _Handler:
    fn: Callable[..., Any]
    spec: dict[str, Any]
    validate: Callable[[Any], list[str] | None] | None


@dataclass
class _Pending:
    target: str
    method: str
    on_progress: Callable[[Any, Header], Any] | None
    future: asyncio.Future[Any]
    responder: str | None = None  # the target's fingerprint, learned from the server's ack


@dataclass
class RequestContext:
    """What a request handler gets besides the body."""

    #: The authenticated caller: ``{"id": <fingerprint>, "name": <name>}``.
    caller: dict[str, str]
    #: The request's header, as delivered by the server.
    header: Header
    _client: Client = field(repr=False)
    _deadline: float | None = field(repr=False)

    @property
    def method(self) -> str:
        return str(self.header["method"])

    @property
    def remaining(self) -> float | None:
        """Seconds until the caller gives up, or None if it sent no timeout."""
        return None if self._deadline is None else max(0.0, self._deadline - time.monotonic())

    async def progress(self, chunk: Any) -> None:
        """Sends a progress update to the caller, before the reply."""
        await self._client._send_scoped("progress", self.header, chunk)


class Client:
    """Pub/sub and RPC client for a gori server. One client is connected to one network.

    Times are in seconds. Use it as ``async with Client(...) as client:``, or call ``connect()``
    and ``close()`` yourself.

    Events, registered with ``on()``: ``connect``, ``disconnect``, ``reconnecting``, ``close``,
    ``presence`` and ``error``.
    """

    def __init__(
        self,
        url: str,
        *,
        cert: PathLike | None = None,
        key: PathLike | None = None,
        ca: PathLike | str | Iterable[PathLike | str] | None = None,
        server_fingerprint: str | None = None,
        server_hostname: str | None = None,
        network: str | None = None,
        description: str | None = None,
        echo: bool = False,
        request_timeout: float = 30.0,
        connect_timeout: float = 10.0,
        reconnect: bool = True,
        reconnect_initial_delay: float = 0.25,
        reconnect_max_delay: float = 30.0,
        max_size: int = 1024 * 1024,
        validator: Validator = compile_schema,
        ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        if not url:
            raise ValueError("Client requires a url")
        error = P.check_description(description)
        if error:
            raise ValueError(error)
        self._pin: str | None = None
        if server_fingerprint is not None:
            self._pin = P.normalize_fingerprint(server_fingerprint)
            if not self._pin:
                raise ValueError("server_fingerprint must be a SHA-256 certificate fingerprint")
        if ssl_context is None:
            if cert is None or key is None:
                raise ValueError('Client requires "cert" and "key" (or an ssl_context)')
            ssl_context = _make_ssl_context(cert, key, ca, pinned=self._pin is not None)
        self._ssl = ssl_context
        self._url = url
        self._server_hostname = server_hostname
        self._description = description
        self._echo = echo
        self._request_timeout = request_timeout
        self._connect_timeout = connect_timeout
        self._reconnect = reconnect
        self._reconnect_delays = (reconnect_initial_delay, reconnect_max_delay)
        self._max_size = max_size
        self._validator = validator

        #: Own certificate fingerprint; known after connecting.
        self.id: str | None = None
        #: Own registered name; known after connecting.
        self.name: str | None = None
        #: The network; known after connecting, unless given.
        self.network: str | None = network
        #: Own inbox topic; known after connecting.
        self.inbox: str | None = None

        self._ws: ClientConnection | None = None
        self._reader: asyncio.Task[None] | None = None
        self._connected = False
        self._closing = False
        self._down = False
        self._reconnect_task: asyncio.Task[None] | None = None
        self._subs: dict[str, list[Callable[..., Any]]] = {}
        self._handlers: dict[str, _Handler] = {}
        self._acks: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._requests: dict[str, _Pending] = {}
        self._inflight: dict[str, asyncio.Task[None]] = {}  # "<caller fingerprint> <request id>" -> handler task
        self._listeners: dict[str, list[Callable[[Any], Any]]] = {}
        self._tasks: set[asyncio.Task[Any]] = set()
        self._advertise_queued = False

    # --- Lifecycle ------------------------------------------------------------------------

    @property
    def connected(self) -> bool:
        return self._connected

    async def connect(self) -> Client:
        """Connects and waits for the server's welcome.

        Raises if this first attempt fails. After that, a dropped connection is re-established
        automatically (unless ``reconnect=False``), and subscriptions are restored.
        """
        if self._connected:
            return self
        self._closing = False
        self._down = False
        await self._open()
        return self

    async def close(self) -> None:
        """Cancels outstanding requests, closes the connection, and stops reconnecting."""
        if self._closing:
            return
        self._closing = True
        if self._reconnect_task and self._reconnect_task is not asyncio.current_task():
            self._reconnect_task.cancel()
        for request_id, pending in list(self._requests.items()):
            await self._cancel_remote(request_id, pending)
        ws, reader = self._ws, self._reader
        if ws is not None and self._connected:
            await ws.close(P.CloseCode.NORMAL)
            if reader is not None:
                await asyncio.gather(reader, return_exceptions=True)
        self._shutdown(P.CloseCode.NORMAL, "closed by client")

    async def __aenter__(self) -> Client:
        return await self.connect()

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    # --- Events ---------------------------------------------------------------------------

    def on(self, event: str, callback: Callable[[Any], Any]) -> Callable[[], None]:
        """Calls ``callback(payload)`` on each ``event``; coroutines are run as tasks. Returns a remover."""
        self._listeners.setdefault(event, []).append(callback)

        def remove() -> None:
            listeners = self._listeners.get(event, [])
            if callback in listeners:
                listeners.remove(callback)

        return remove

    # --- Pub/sub --------------------------------------------------------------------------

    async def subscribe(self, topic: str, handler: Callable[[Any, Header], Any]) -> Callable[[], Awaitable[None]]:
        """Subscribes ``handler(body, header)`` to a topic, or to ``client.inbox`` for direct messages.

        Returns once the server has acknowledged, with an async function that unsubscribes.
        """
        if not callable(handler):
            raise TypeError("handler must be callable")
        local = self.inbox is not None and topic == self.inbox
        if not local:
            error = P.check_topic(topic)
            if error:
                raise ValueError(error)
        handlers = self._subs.get(topic)
        is_new = handlers is None
        if handlers is None:
            handlers = self._subs[topic] = []
        handlers.append(handler)
        # The server subscribes each connection to its inbox; other topics are restored on reconnect.
        if is_new and not local and self._connected:
            try:
                await self._call({"type": "sub", "ref": _new_id(), "topic": topic})
            except BaseException:
                handlers.remove(handler)
                if not handlers:
                    del self._subs[topic]
                raise

        async def unsubscribe() -> None:
            await self.unsubscribe(topic, handler)

        return unsubscribe

    async def unsubscribe(self, topic: str, handler: Callable[..., Any] | None = None) -> None:
        """Removes one handler, or all of the topic's handlers when ``handler`` is omitted."""
        handlers = self._subs.get(topic)
        if handlers is None:
            return
        if handler is None:
            handlers.clear()
        elif handler in handlers:
            handlers.remove(handler)
        if handlers:
            return
        del self._subs[topic]
        if topic != self.inbox and self._connected:
            await self._call({"type": "unsub", "ref": _new_id(), "topic": topic})

    async def publish(self, topic: str, body: Any = None) -> None:
        """Publishes to every subscriber of the topic in this network. Fire-and-forget: a refusal
        arrives on the ``error`` event."""
        error = P.check_topic(topic)
        if error:
            raise ValueError(error)
        message_id = _new_id()
        header = {"id": message_id, "kind": "event", "topic": topic, **_trace_fields(message_id)}
        await self._send({"type": "pub", "header": header, "body": body})

    async def send(self, target: str, body: Any = None) -> None:
        """Sends a direct message to an agent's inbox, by name or fingerprint. Returns once the
        server has delivered it."""
        _check_target(target)
        message_id = _new_id()
        header = {"id": message_id, "kind": "event", "to": target, **_trace_fields(message_id)}
        await self._call({"type": "pub", "header": header, "body": body}, message_id)

    # --- RPC ------------------------------------------------------------------------------

    def handle(
        self,
        method: str,
        fn: Callable[[Any, RequestContext], Any] | None = None,
        *,
        description: str | None = None,
        input: Any = None,
        output: Any = None,
    ) -> Any:
        """Registers ``fn(body, ctx)`` as the handler for requests to ``method``.

        ``description`` and the ``input``/``output`` JSON Schemas are advertised to the network,
        and request bodies are checked against ``input`` before the handler runs. The handler's
        return value is the reply; raising fails the request. Without ``fn``, returns a decorator.
        """

        def register(fn: Callable[[Any, RequestContext], Any]) -> Callable[[Any, RequestContext], Any]:
            if not callable(fn):
                raise TypeError("handler must be callable")
            spec = _without_none({"name": method, "description": description, "input": input, "output": output})
            error = P.check_method(method) or P.check_advertisement(None, [spec])
            if error:
                raise ValueError(error)
            if method in self._handlers:
                raise ValueError(f'a handler for "{method}" is already registered')
            specs = [entry.spec for entry in self._handlers.values()] + [spec]
            if P.check_advertisement(self._description, specs):
                raise ValueError(
                    f"the method specs of this client may be at most {P.MAX_ADVERTISEMENT_BYTES} bytes of JSON in total"
                )
            validate = None if input is None else self._validator(input)
            self._handlers[method] = _Handler(fn, spec, validate)
            self._queue_advertise()
            return fn

        return register if fn is None else register(fn)

    def unhandle(self, method: str) -> None:
        """Removes the handler for ``method``."""
        if self._handlers.pop(method, None) is not None:
            self._queue_advertise()

    async def agents(self) -> list[dict[str, Any]]:
        """The other registered agents in this network:
        ``[{"id", "name", "online", "description", "methods": [{"name", "description", "input", "output"}]}]``.
        Methods are known only for online agents, and only those you may call are listed."""
        frame = await self._call({"type": "agents", "ref": _new_id()})
        agents = frame.get("agents")
        return agents if isinstance(agents, list) else []

    async def request(
        self,
        target: str,
        method: str,
        body: Any = None,
        *,
        timeout: float | None = None,
        on_progress: Callable[[Any, Header], Any] | None = None,
    ) -> Any:
        """Calls ``method`` on the target agent (name or fingerprint) and returns its reply.

        ``timeout`` is in seconds (default ``request_timeout``) and is sent to the handler as its
        deadline. ``on_progress(chunk, header)`` receives the handler's progress updates.
        Cancelling the awaiting task cancels the request on the handler's side too.

        A request made while handling another request continues its trace, and can't outlive
        its deadline.
        """
        _check_target(target)
        error = P.check_method(method)
        if error:
            raise ValueError(error)
        timeout = self._request_timeout if timeout is None else timeout
        parent = _current.get()
        if parent is not None and parent.deadline is not None:
            remaining = parent.deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("the deadline of the request being handled has passed")
            timeout = min(timeout, remaining)
        timeout_ms = max(1, math.ceil(timeout * 1000))
        if timeout_ms > P.MAX_TIMEOUT_MS:
            raise ValueError(f"timeout must be at most {P.MAX_TIMEOUT_MS / 1000} seconds")

        request_id = _new_id()
        pending = _Pending(target, method, on_progress, asyncio.get_running_loop().create_future())
        self._requests[request_id] = pending
        try:
            header = {
                "id": request_id,
                "kind": "request",
                "to": target,
                "method": method,
                "timeout": timeout_ms,
                **_trace_fields(request_id),
            }
            await self._send({"type": "pub", "header": header, "body": body})
            try:
                return await asyncio.wait_for(pending.future, timeout)
            except asyncio.TimeoutError:
                self._background(self._cancel_remote(request_id, pending))
                raise TimeoutError(f'request "{method}" to "{target}" timed out after {timeout:g} s') from None
            except asyncio.CancelledError:
                self._background(self._cancel_remote(request_id, pending))
                raise
        finally:
            self._requests.pop(request_id, None)

    def stream(self, target: str, method: str, body: Any = None, *, timeout: float | None = None) -> Stream:
        """Like ``request()``, but yields the handler's progress updates as they arrive::

            async with client.stream("writer", "draft", body) as call:
                async for chunk in call:
                    ...
                reply = await call.result()

        Leaving the ``async with`` block before the reply arrives cancels the request.
        """
        return Stream(self, target, method, body, timeout)

    # --- Connection -----------------------------------------------------------------------

    def _connect_url(self) -> str:
        parts = urlsplit(self._url)
        query = dict(parse_qsl(parts.query))
        query["v"] = str(P.PROTOCOL_VERSION)
        if self.network:
            query["network"] = self.network
        if self._echo:
            query["echo"] = "1"
        return urlunsplit((parts.scheme, parts.netloc, parts.path or "/", urlencode(query), ""))

    async def _open(self) -> None:
        try:
            ws, welcome = await asyncio.wait_for(self._handshake(), self._connect_timeout)
        except asyncio.TimeoutError:
            raise TimeoutError("timed out connecting to the server") from None
        self._ws = ws
        self.id = welcome.get("id")
        self.name = welcome.get("name")
        self.network = welcome.get("network")
        self.inbox = welcome.get("inbox")
        self._connected = True
        self._reader = asyncio.get_running_loop().create_task(self._read(ws))
        try:
            for topic in list(self._subs):
                if topic != self.inbox:
                    await self._send({"type": "sub", "ref": _new_id(), "topic": topic})
        except NotConnectedError:
            return  # dropped already; the reader has seen it and handles reconnecting
        if self._description is not None or self._handlers:
            self._background(self._advertise())
        self._emit("connect", {"id": self.id, "name": self.name, "network": self.network})

    async def _handshake(self) -> tuple[ClientConnection, dict[str, Any]]:
        options: dict[str, Any] = {
            "ssl": self._ssl,
            "max_size": self._max_size,
            "compression": None,
            "open_timeout": None,  # the caller's wait_for covers the whole handshake
            "user_agent_header": _USER_AGENT,
        }
        if self._server_hostname:
            options["server_hostname"] = self._server_hostname
        try:
            ws = await ws_connect(self._connect_url(), **options)
        except InvalidStatus as err:
            raise _refusal(err) from None
        try:
            if self._pin:
                self._check_pin(ws)
            frame = _parse(await ws.recv())
            if frame is None or frame.get("type") != "welcome":
                raise GoriError("expected a welcome frame", "PROTOCOL_ERROR")
            protocol = frame.get("protocol")
            if protocol is not None and protocol != P.PROTOCOL_VERSION:
                raise GoriError(
                    f"the server speaks protocol version {protocol}, not {P.PROTOCOL_VERSION}", "PROTOCOL_ERROR"
                )
            return ws, frame
        except ConnectionClosed as err:
            await ws.close()
            raise ConnectionClosedError(f"connection closed before welcome ({_close_code(ws)})") from err
        except BaseException:
            await ws.close()
            raise

    def _check_pin(self, ws: ClientConnection) -> None:
        ssl_object = ws.transport.get_extra_info("ssl_object")
        der = ssl_object.getpeercert(binary_form=True) if ssl_object else None
        if not der or P.fingerprint_from_der(der) != self._pin:
            raise AuthError('server certificate does not match "server_fingerprint"', "SERVER_FINGERPRINT_MISMATCH")
        # TLS verification is off with a pin, so the certificate's dates are checked here.
        invalid = P.check_validity(P.cert_validity(der), time.time())
        if invalid:
            state = "expired" if invalid == "CERT_EXPIRED" else "not yet valid"
            raise AuthError(f"the pinned server certificate is {state}", f"SERVER_{invalid}")

    async def _read(self, ws: ClientConnection) -> None:
        try:
            async for data in ws:
                frame = _parse(data)
                if frame is None:
                    continue
                # Whatever the server sends, a bad frame must not end the reader.
                try:
                    self._on_frame(frame)
                except Exception as err:
                    self._report(err)
        except ConnectionClosed:
            pass
        finally:
            self._on_close(ws, _close_code(ws), ws.close_reason or "")

    def _on_close(self, ws: ClientConnection, code: int, reason: str) -> None:
        if ws is not self._ws:
            return
        self._ws = None
        self._connected = False
        error = ConnectionClosedError(f"connection closed ({code}{': ' + reason if reason else ''})")
        for future in list(self._acks.values()):
            if not future.done():
                future.set_exception(error)
        self._emit("disconnect", {"code": code, "reason": reason})
        if self._closing or not self._reconnect or code in P.FINAL_CLOSE_CODES:
            self._shutdown(code, reason)
        else:
            self._reconnect_task = asyncio.get_running_loop().create_task(self._reconnect_loop())

    async def _reconnect_loop(self) -> None:
        initial, maximum = self._reconnect_delays
        attempt = 0
        while not self._closing:
            attempt += 1
            base = min(maximum, initial * 2 ** (attempt - 1))
            delay = base / 2 + random.random() * base / 2
            self._emit("reconnecting", {"attempt": attempt, "delay": delay})
            await asyncio.sleep(delay)
            if self._closing:
                return
            try:
                await self._open()
                return
            except AuthError as err:
                self._report(err)
                self._shutdown(None, str(err))
                return
            except Exception:
                continue

    def _shutdown(self, code: int | None, reason: str) -> None:
        if self._down:
            return
        self._down = True
        self._closing = True
        if self._reconnect_task and self._reconnect_task is not asyncio.current_task():
            self._reconnect_task.cancel()
        error = ConnectionClosedError(f"connection closed ({code if code is not None else 'no code'}{': ' + reason if reason else ''})")
        for pending in list(self._requests.values()):
            if not pending.future.done():
                pending.future.set_exception(error)
        for task in list(self._inflight.values()):
            task.cancel()
        self._emit("close", {"code": code, "reason": reason})

    # --- Incoming frames ------------------------------------------------------------------

    def _on_frame(self, frame: dict[str, Any]) -> None:
        kind = frame.get("type")
        if kind == "msg":
            self._on_message(frame.get("header"), frame.get("body"))
        elif kind == "ack":
            pending = self._requests.get(frame.get("ref"))  # type: ignore[arg-type]
            if pending is not None:
                pending.responder = frame.get("to")
            else:
                _settle(self._acks.get(frame.get("ref")), result=frame)  # type: ignore[arg-type]
        elif kind == "error":
            error = error_from_frame(frame)
            ref = frame.get("ref")
            pending = self._requests.get(ref) if isinstance(ref, str) else None
            if pending is not None:
                _settle(pending.future, error=error)
            elif not (isinstance(ref, str) and _settle(self._acks.get(ref), error=error)):
                # A reply, progress update or cancel for an agent that has gone away is not worth reporting.
                if error.code != "UNREACHABLE":
                    self._report(error)
        elif kind == "presence":
            self._emit("presence", {"change": frame.get("change"), "agent": frame.get("agent")})

    def _on_message(self, header: Any, body: Any) -> None:
        if not isinstance(header, dict) or not isinstance(header.get("id"), str):
            return
        sender = header.get("from")
        if not isinstance(sender, dict) or not isinstance(sender.get("id"), str):
            return
        kind = header.get("kind")
        if kind in ("reply", "progress"):
            pending = self._requests.get(header.get("requestId"))  # type: ignore[arg-type]
            # Only the agent the request was delivered to may answer it.
            if pending is None or pending.responder != sender["id"]:
                return
            if kind == "progress":
                if pending.on_progress is not None:
                    try:
                        result = pending.on_progress(body, header)
                        if inspect.isawaitable(result):
                            self._background(result)
                    except Exception as err:
                        self._report(err)
            elif header.get("error"):
                info = body if isinstance(body, dict) else {}
                message = _string(info.get("message"), "remote handler failed")
                code = _string(info.get("code"), "REMOTE_ERROR")
                _settle(pending.future, error=RemoteError(message, code, pending.method, info.get("details")))
            else:
                _settle(pending.future, result=body)
        elif kind == "cancel":
            # Keyed by the caller's fingerprint, so only the caller can cancel its own request.
            task = self._inflight.get(f"{sender['id']} {header.get('requestId')}")
            if task is not None:
                task.cancel()
        elif kind == "request":
            self._on_request(header, body)
        else:
            handlers = self._subs.get(header.get("topic"))  # type: ignore[arg-type]
            if not handlers:
                return
            trace = _Trace(_string(header.get("traceId"), header["id"]), header["id"], _hops(header))
            for handler in list(handlers):
                self._background(self._run_subscriber(handler, body, header, trace))

    async def _run_subscriber(self, handler: Callable[..., Any], body: Any, header: Header, trace: _Trace) -> None:
        _current.set(trace)
        try:
            result = handler(body, header)
            if inspect.isawaitable(result):
                await result
        except Exception as err:
            self._report(err)

    def _on_request(self, header: Header, body: Any) -> None:
        method = header.get("method")
        if not isinstance(method, str):
            return
        entry = self._handlers.get(method)
        if entry is None:
            missing = {"code": "METHOD_NOT_FOUND", "message": f'no handler for method "{method}"'}
            self._background(self._send_scoped("reply", header, missing, error=True))
            return
        errors: list[str] | None = None
        if entry.validate is not None:
            try:
                errors = entry.validate(body)
            except Exception as err:
                errors = [f"$: could not be validated ({err})"]
        if errors:
            failure: dict[str, Any] = {
                "code": "INVALID_INPUT",
                "message": f'invalid input for "{method}": {"; ".join(errors)}',
                "details": errors,
            }
            self._background(self._send_scoped("reply", header, failure, error=True))
            return

        timeout = header.get("timeout")
        delay = timeout / 1000 if isinstance(timeout, int) and timeout > 0 else None
        deadline = None if delay is None else time.monotonic() + delay
        key = f"{header['from']['id']} {header['id']}"
        ctx = RequestContext(header["from"], header, self, deadline)
        trace = _Trace(_string(header.get("traceId"), header["id"]), header["id"], _hops(header), deadline)

        async def run() -> None:
            _current.set(trace)
            try:
                result = entry.fn(body, ctx)
                if inspect.isawaitable(result):
                    result = await result
            except asyncio.CancelledError:
                return  # the caller cancelled, or its deadline passed: nobody is waiting any more
            except Exception as err:
                code = getattr(err, "code", None)
                failure: dict[str, Any] = {"code": code if isinstance(code, str) else "HANDLER_ERROR", "message": str(err)}
                details = getattr(err, "details", None)
                if details is not None:
                    failure["details"] = details
                await self._send_scoped("reply", header, failure, error=True)
                return
            await self._send_scoped("reply", header, result)

        task = self._background(run())
        self._inflight[key] = task
        timer = None if delay is None else asyncio.get_running_loop().call_later(delay, task.cancel)

        def finished(_: asyncio.Task[None]) -> None:
            if timer is not None:
                timer.cancel()
            if self._inflight.get(key) is task:
                del self._inflight[key]

        task.add_done_callback(finished)

    # --- Outgoing frames ------------------------------------------------------------------

    async def _send_scoped(self, kind: str, request: Header, body: Any, *, error: bool = False) -> None:
        """Sends a reply or progress update for an incoming request back to its caller."""
        if not self._connected:
            return
        header: Header = {"id": _new_id(), "kind": kind, "to": request["from"]["id"], "requestId": request["id"]}
        if isinstance(request.get("method"), str):
            header["method"] = request["method"]
        if error:
            header["error"] = True
        try:
            data = P.dumps({"type": "pub", "header": header, "body": body})
        except (TypeError, ValueError) as err:
            if kind != "reply" or error:
                raise
            # Tell the caller, rather than leaving it to time out.
            failure = {"code": "HANDLER_ERROR", "message": f"the reply could not be sent as JSON: {err}"}
            data = P.dumps({"type": "pub", "header": {**header, "error": True}, "body": failure})
        try:
            await self._send_raw(data)
        except GoriError:
            pass  # disconnected: the caller sees a timeout

    async def _cancel_remote(self, request_id: str, pending: _Pending) -> None:
        """Tells the handler of an outgoing request that the caller has stopped waiting."""
        if not self._connected:
            return
        header = {
            "id": _new_id(),
            "kind": "cancel",
            "to": pending.responder or pending.target,
            "requestId": request_id,
            "method": pending.method,
        }
        try:
            await self._send({"type": "pub", "header": header, "body": None})
        except GoriError:
            pass

    def _queue_advertise(self) -> None:
        """Coalesces handler changes made in the same tick into one advertisement."""
        if not self._connected or self._advertise_queued:
            return
        self._advertise_queued = True

        async def advertise_soon() -> None:
            await asyncio.sleep(0)
            self._advertise_queued = False
            await self._advertise()

        self._background(advertise_soon())

    async def _advertise(self) -> None:
        if not self._connected:
            return
        frame: dict[str, Any] = {"type": "advertise", "ref": _new_id(), "methods": [h.spec for h in self._handlers.values()]}
        if self._description is not None:
            frame["description"] = self._description
        try:
            await self._call(frame)
        except (ConnectionClosedError, NotConnectedError):
            pass  # re-advertised after reconnecting
        except Exception as err:
            self._report(err)

    async def _call(self, frame: dict[str, Any], ref: str | None = None) -> dict[str, Any]:
        """Sends a frame and waits for the server's ack or error."""
        ref = ref or frame["ref"]
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._acks[ref] = future
        try:
            await self._send(frame)
            return await asyncio.wait_for(future, self._request_timeout)
        except asyncio.TimeoutError:
            raise TimeoutError(f"server did not acknowledge within {self._request_timeout:g} s") from None
        finally:
            self._acks.pop(ref, None)

    async def _send(self, frame: dict[str, Any]) -> None:
        await self._send_raw(P.dumps(frame))

    async def _send_raw(self, data: str) -> None:
        ws = self._ws
        if not self._connected or ws is None:
            raise NotConnectedError()
        try:
            await ws.send(data)
        except ConnectionClosed:
            raise NotConnectedError() from None

    # --- Helpers --------------------------------------------------------------------------

    def _background(self, coro: Awaitable[Any]) -> asyncio.Task[Any]:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    def _emit(self, event: str, payload: Any) -> None:
        for callback in list(self._listeners.get(event, [])):
            try:
                result = callback(payload)
                if inspect.isawaitable(result):
                    self._background(result)
            except Exception as err:
                if event == "error":
                    logger.exception("gori error listener failed", exc_info=err)
                else:
                    self._report(err)

    def _report(self, err: BaseException) -> None:
        if self._listeners.get("error"):
            self._emit("error", err)
        else:
            logger.warning("%s: %s", type(err).__name__, err)


class Stream:
    """A request whose progress updates are read with ``async for``. See ``Client.stream()``."""

    def __init__(self, client: Client, target: str, method: str, body: Any, timeout: float | None) -> None:
        self._client = client
        self._args = (target, method, body, timeout)
        self._chunks: asyncio.Queue[Any] = asyncio.Queue()
        self._task: asyncio.Task[Any] | None = None

    async def __aenter__(self) -> Stream:
        target, method, body, timeout = self._args
        self._task = asyncio.ensure_future(
            self._client.request(target, method, body, timeout=timeout, on_progress=lambda chunk, _: self._chunks.put_nowait(chunk))
        )
        return self

    async def __aexit__(self, *exc: object) -> None:
        assert self._task is not None
        if not self._task.done():
            self._task.cancel()
        await asyncio.gather(self._task, return_exceptions=True)

    def __aiter__(self) -> Stream:
        return self

    async def __anext__(self) -> Any:
        if self._task is None:
            raise RuntimeError("use the stream inside `async with`")
        if not self._chunks.empty():
            return self._chunks.get_nowait()
        if not self._task.done():
            getter = asyncio.ensure_future(self._chunks.get())
            await asyncio.wait({getter, self._task}, return_when=asyncio.FIRST_COMPLETED)
            if getter.done():
                return getter.result()
            getter.cancel()
            if not self._chunks.empty():
                return self._chunks.get_nowait()
        self._task.result()  # raises the request's error, if it failed
        raise StopAsyncIteration

    async def result(self) -> Any:
        """The reply, once the handler has sent it."""
        if self._task is None:
            raise RuntimeError("use the stream inside `async with`")
        return await asyncio.shield(self._task)


# --- Module helpers -----------------------------------------------------------------------


def _make_ssl_context(cert: PathLike, key: PathLike, ca: Any, *, pinned: bool) -> ssl.SSLContext:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    if pinned:
        # With a pinned fingerprint, the CA chain isn't checked; the pin and the dates are.
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    elif ca is None:
        context.load_default_certs()
    else:
        for item in [ca] if isinstance(ca, (str, bytes, os.PathLike)) else ca:
            if isinstance(item, str) and "-----BEGIN" in item:
                context.load_verify_locations(cadata=item)
            else:
                context.load_verify_locations(cafile=item)
    context.load_cert_chain(cert, key)
    return context


def _refusal(err: InvalidStatus) -> AuthError:
    status = err.response.status_code
    info: dict[str, Any] = {}
    try:
        parsed = json.loads(err.response.body or b"")
        if isinstance(parsed, dict):
            info = parsed
    except ValueError:
        pass
    message = _string(info.get("message"), f"server refused the connection (HTTP {status})")
    return AuthError(message, _string(info.get("code"), f"HTTP_{status}"), status)


def _parse(data: str | bytes) -> dict[str, Any] | None:
    try:
        frame = json.loads(data)
    except ValueError:
        return None
    if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
        return None
    return frame


def _close_code(ws: ClientConnection) -> int:
    return ws.close_code if ws.close_code is not None else 1006


def _settle(future: asyncio.Future[Any] | None, *, result: Any = None, error: BaseException | None = None) -> bool:
    if future is None or future.done():
        return False
    if error is not None:
        future.set_exception(error)
    else:
        future.set_result(result)
    return True


def _trace_fields(message_id: str) -> dict[str, Any]:
    """Trace fields for an outgoing event or request: a child of the message being handled, if any."""
    parent = _current.get()
    if parent is None:
        return {"traceId": message_id, "hops": 0}
    return {"traceId": parent.trace_id, "parentId": parent.message_id, "hops": parent.hops + 1}


def _string(value: Any, default: str) -> str:
    return value if isinstance(value, str) else default


def _hops(header: Header) -> int:
    hops = header.get("hops")
    return hops if isinstance(hops, int) and not isinstance(hops, bool) else 0


def _without_none(values: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in values.items() if value is not None}


def _check_target(target: Any) -> None:
    if not isinstance(target, str) or not target:
        raise ValueError("target must be an agent name or fingerprint")


def _new_id() -> str:
    return str(uuid.uuid4())
