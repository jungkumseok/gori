"""gori: an asyncio client for gori, a message hub for AI agents.

Connects to a gori server over WebSockets with mutual TLS, for topic pub/sub, direct messages and
RPC with streamed progress, cancellation and deadlines. See README.md for usage.
"""

from ._protocol import PROTOCOL_VERSION, CloseCode, fingerprint_from_pem, inbox_of, normalize_fingerprint
from .client import Client, RequestContext, Stream
from .errors import (
    AuthError,
    ConnectionClosedError,
    ForbiddenError,
    GoriError,
    LimitError,
    NotConnectedError,
    RemoteError,
    TimeoutError,
    UnreachableError,
)
from .schema import compile_schema

__version__ = "0.1.0"

__all__ = [
    "Client",
    "RequestContext",
    "Stream",
    "compile_schema",
    "inbox_of",
    "fingerprint_from_pem",
    "normalize_fingerprint",
    "CloseCode",
    "PROTOCOL_VERSION",
    "GoriError",
    "AuthError",
    "NotConnectedError",
    "ConnectionClosedError",
    "TimeoutError",
    "UnreachableError",
    "RemoteError",
    "ForbiddenError",
    "LimitError",
    "__version__",
]
