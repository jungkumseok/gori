"""Constants and checks of the gori wire protocol, version 1. See docs/PROTOCOL.md."""

from __future__ import annotations

import hashlib
import json
import re
import ssl
from datetime import datetime, timezone
from typing import Any

PROTOCOL_VERSION = 1

INBOX_PREFIX = "_inbox."
SERVER_AGENT_NAME = "gori"
MAX_TOPIC_LENGTH = 256
MAX_METHOD_LENGTH = 128
MAX_ID_LENGTH = 128
MAX_DESCRIPTION_LENGTH = 4096
MAX_METHODS = 512
MAX_TIMEOUT_MS = 2**31 - 1
MAX_ADVERTISEMENT_BYTES = 256 * 1024
#: How far ahead a certificate's start may be, to allow for clocks that are slightly off.
CLOCK_SKEW = 5 * 60.0

_FINGERPRINT_RE = re.compile(r"^[0-9a-f]{64}$")


class CloseCode:
    """WebSocket close codes used by the server."""

    NORMAL = 1000
    GOING_AWAY = 1001
    #: The same identity connected again to the same network; the older connection is dropped.
    SUPERSEDED = 4000
    #: The client's certificate expired while it was connected.
    EXPIRED = 4001
    #: The client was removed from the registry, or from the network it is connected to.
    REVOKED = 4003


#: Close codes after which a client stops for good.
FINAL_CLOSE_CODES = frozenset({CloseCode.SUPERSEDED, CloseCode.EXPIRED, CloseCode.REVOKED})


def inbox_of(fingerprint: str) -> str:
    """The inbox topic of the agent with this fingerprint."""
    return INBOX_PREFIX + fingerprint


def normalize_fingerprint(value: Any) -> str | None:
    """Accepts ``ab:cd:…`` or ``ABCD…`` forms and returns lowercase hex, or None if it isn't a SHA-256 fingerprint."""
    if not isinstance(value, str):
        return None
    hex_ = value.replace(":", "").lower()
    return hex_ if _FINGERPRINT_RE.match(hex_) else None


def fingerprint_from_der(der: bytes) -> str:
    return hashlib.sha256(der).hexdigest()


def fingerprint_from_pem(pem: str | bytes) -> str:
    """The SHA-256 fingerprint of a PEM certificate, as gori uses it to identify agents."""
    if isinstance(pem, bytes):
        pem = pem.decode("ascii")
    return fingerprint_from_der(ssl.PEM_cert_to_DER_cert(pem))


# --- Certificate validity -------------------------------------------------------------------
# The standard library can't parse a certificate it didn't verify, and with a pinned server
# fingerprint verification is off. So the validity dates are read from the DER directly:
# Certificate ::= SEQUENCE { tbsCertificate SEQUENCE { [0] version?, serialNumber, signature,
# issuer, validity SEQUENCE { notBefore, notAfter }, … }, … }


def _der_read(der: bytes, pos: int) -> tuple[int, int, int]:
    """Reads the TLV at `pos`; returns (tag, start of value, end of value)."""
    tag = der[pos]
    length = der[pos + 1]
    pos += 2
    if length & 0x80:
        count = length & 0x7F
        if count == 0 or count > 4:
            raise ValueError("unsupported DER length")
        length = int.from_bytes(der[pos : pos + count], "big")
        pos += count
    end = pos + length
    if end > len(der):
        raise ValueError("truncated DER")
    return tag, pos, end


def _der_time(tag: int, value: bytes) -> float:
    text = value.decode("ascii")
    if tag == 0x17:  # UTCTime: YYMMDDHHMMSSZ
        year = int(text[0:2])
        text = ("19" if year >= 50 else "20") + text
    elif tag != 0x18:  # GeneralizedTime: YYYYMMDDHHMMSSZ
        raise ValueError("unexpected time type")
    if not text.endswith("Z"):
        raise ValueError("certificate times must be in UTC")
    return datetime.strptime(text[:14], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).timestamp()


def cert_validity(der: bytes) -> tuple[float, float]:
    """``(not_before, not_after)`` of a DER certificate, in seconds since the epoch."""
    _, pos, _ = _der_read(der, 0)  # Certificate
    tag, pos, _ = _der_read(der, pos)  # tbsCertificate
    if der[pos] == 0xA0:  # [0] version
        pos = _der_read(der, pos)[2]
    for _ in range(3):  # serialNumber, signature, issuer
        pos = _der_read(der, pos)[2]
    _, pos, _ = _der_read(der, pos)  # validity
    tag, start, end = _der_read(der, pos)
    not_before = _der_time(tag, der[start:end])
    tag, start, end2 = _der_read(der, end)
    not_after = _der_time(tag, der[start:end2])
    return not_before, not_after


def check_validity(validity: tuple[float, float], now: float) -> str | None:
    """'CERT_EXPIRED', 'CERT_NOT_YET_VALID', or None when the certificate is valid at `now`."""
    not_before, not_after = validity
    if now > not_after:
        return "CERT_EXPIRED"
    if now + CLOCK_SKEW < not_before:
        return "CERT_NOT_YET_VALID"
    return None


# --- Checks: each returns an error message, or None when the value is valid ------------------


def check_topic(topic: Any) -> str | None:
    if not isinstance(topic, str) or not topic:
        return "topic must be a non-empty string"
    if len(topic) > MAX_TOPIC_LENGTH:
        return f"topic must be at most {MAX_TOPIC_LENGTH} characters"
    if topic.startswith("_"):
        return f'topic "{topic}" is reserved (topics starting with "_" are reserved)'
    return None


def check_method(method: Any) -> str | None:
    if not isinstance(method, str) or not method:
        return "method must be a non-empty string"
    if len(method) > MAX_METHOD_LENGTH:
        return f"method must be at most {MAX_METHOD_LENGTH} characters"
    return None


def check_description(description: Any) -> str | None:
    if description is None:
        return None
    if not isinstance(description, str) or len(description) > MAX_DESCRIPTION_LENGTH:
        return f"description must be a string of at most {MAX_DESCRIPTION_LENGTH} characters"
    return None


def check_advertisement(description: Any, methods: list[dict[str, Any]]) -> str | None:
    error = check_description(description)
    if error:
        return error
    if len(methods) > MAX_METHODS:
        return f"at most {MAX_METHODS} methods can be advertised"
    if len(dumps({"description": description, "methods": methods}).encode()) > MAX_ADVERTISEMENT_BYTES:
        return f"an advertisement may be at most {MAX_ADVERTISEMENT_BYTES} bytes of JSON"
    for method in methods:
        error = check_method(method.get("name")) or check_description(method.get("description"))
        if error:
            return f"method {json.dumps(method.get('name'))}: {error}"
        for key in ("input", "output"):
            schema = method.get(key)
            if schema is not None and not isinstance(schema, (dict, bool)):
                return f'method "{method["name"]}": {key} must be a JSON Schema'
    return None


def dumps(value: Any) -> str:
    """Compact JSON. NaN and infinities aren't JSON, so they are refused rather than sent."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
