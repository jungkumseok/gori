"""Errors raised by the gori client. Every one has a ``code`` string."""

from __future__ import annotations

import builtins
from typing import Any

__all__ = [
    "GoriError",
    "AuthError",
    "NotConnectedError",
    "ConnectionClosedError",
    "TimeoutError",
    "UnreachableError",
    "RemoteError",
    "ForbiddenError",
    "LimitError",
]


class GoriError(Exception):
    """Base class. Raise it from a request handler to fail the request with your own ``code``."""

    def __init__(self, message: str, code: str = "GORI_ERROR", details: Any = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.details = details

    def __str__(self) -> str:
        return self.message


class AuthError(GoriError):
    """The server refused the connection, or the server's certificate didn't match the pin.

    ``status`` is the HTTP status of the refusal, if the server sent one.
    """

    def __init__(self, message: str, code: str = "UNAUTHORIZED", status: int | None = None) -> None:
        super().__init__(message, code)
        self.status = status


class NotConnectedError(GoriError):
    def __init__(self, message: str = "not connected") -> None:
        super().__init__(message, "NOT_CONNECTED")


class ConnectionClosedError(GoriError):
    def __init__(self, message: str = "connection closed") -> None:
        super().__init__(message, "CONNECTION_CLOSED")


class TimeoutError(GoriError, builtins.TimeoutError):
    """No answer in time. Also a built-in ``TimeoutError``, so ``except TimeoutError`` catches it."""

    def __init__(self, message: str) -> None:
        super().__init__(message, "TIMEOUT")


class UnreachableError(GoriError):
    """The target agent is unknown, not in this network, or not connected."""

    def __init__(self, message: str) -> None:
        super().__init__(message, "UNREACHABLE")


class RemoteError(GoriError):
    """The remote side failed the request: its handler raised, the input didn't match the
    method's schema (``INVALID_INPUT``), or there is no handler (``METHOD_NOT_FOUND``)."""

    def __init__(self, message: str, code: str = "REMOTE_ERROR", method: str | None = None, details: Any = None) -> None:
        super().__init__(message, code, details)
        self.method = method


class ForbiddenError(GoriError):
    """The registry's permission rules don't allow this publish, subscribe, request or message."""

    def __init__(self, message: str) -> None:
        super().__init__(message, "FORBIDDEN")


class LimitError(GoriError):
    """A server limit: ``RATE_LIMITED``, ``HOP_LIMIT``, ``SUBSCRIPTION_LIMIT`` or ``REQUEST_LIMIT``."""


LIMIT_CODES = frozenset({"RATE_LIMITED", "HOP_LIMIT", "SUBSCRIPTION_LIMIT", "REQUEST_LIMIT"})


def error_from_frame(frame: dict[str, Any]) -> GoriError:
    message, code = frame.get("message"), frame.get("code")
    if not isinstance(message, str):
        message = "server error"
    if not isinstance(code, str):
        code = "SERVER_ERROR"
    if code == "UNREACHABLE":
        return UnreachableError(message)
    if code == "FORBIDDEN":
        return ForbiddenError(message)
    if code in LIMIT_CODES:
        return LimitError(message, code)
    return GoriError(message, code)
