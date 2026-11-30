"""A small, dependency-free validator for the commonly used subset of JSON Schema.

It supports type, enum, const, properties, required, additionalProperties, items, minItems,
maxItems, minLength, maxLength, pattern, minimum, maximum, exclusiveMinimum, exclusiveMaximum,
anyOf, oneOf, allOf and not. Other keywords, including $ref, are ignored. It gives the same
error messages as the JavaScript client.

For full JSON Schema support, pass a ``validator`` to ``Client``, for example one built on the
``jsonschema`` package.
"""

from __future__ import annotations

import json
import re
from typing import Any, Callable

__all__ = ["compile_schema"]


def compile_schema(schema: Any) -> Callable[[Any], list[str] | None]:
    """Compiles a schema into ``(value) -> list of error strings, or None``.

    Raises ``ValueError`` for a ``pattern`` that isn't a valid regular expression.
    """
    patterns: dict[str, re.Pattern[str]] = {}
    _compile_patterns(schema, patterns)

    def validate(value: Any) -> list[str] | None:
        errors: list[str] = []
        _check(schema, value, "$", errors, patterns)
        return errors or None

    return validate


def _compile_patterns(schema: Any, patterns: dict[str, re.Pattern[str]]) -> None:
    if isinstance(schema, list):
        for item in schema:
            _compile_patterns(item, patterns)
        return
    if not isinstance(schema, dict):
        return
    pattern = schema.get("pattern")
    if isinstance(pattern, str) and pattern not in patterns:
        try:
            patterns[pattern] = re.compile(pattern)
        except re.error as err:
            raise ValueError(f"invalid schema pattern {json.dumps(pattern)}: {err}") from None
    for sub in schema.values():
        _compile_patterns(sub, patterns)


def _check(schema: Any, value: Any, at: str, errors: list[str], patterns: dict[str, re.Pattern[str]]) -> None:
    if schema is True or schema is None:
        return
    if schema is False:
        errors.append(f"{at}: is not allowed")
        return
    if not isinstance(schema, dict):
        return

    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_has_type(value, t) for t in types):
            errors.append(f"{at}: must be {' or '.join(str(t) for t in types)}")
            return
    if "const" in schema and not _equal(value, schema["const"]):
        errors.append(f"{at}: must equal {_json(schema['const'])}")
    if isinstance(schema.get("enum"), list) and not any(_equal(value, option) for option in schema["enum"]):
        errors.append(f"{at}: must be one of {', '.join(_json(option) for option in schema['enum'])}")

    if isinstance(value, str):
        if _is_number(schema.get("minLength")) and len(value) < schema["minLength"]:
            errors.append(f"{at}: must have at least {_num(schema['minLength'])} characters")
        if _is_number(schema.get("maxLength")) and len(value) > schema["maxLength"]:
            errors.append(f"{at}: must have at most {_num(schema['maxLength'])} characters")
        pattern = schema.get("pattern")
        if isinstance(pattern, str) and not patterns[pattern].search(value):
            errors.append(f"{at}: must match {pattern}")

    if _is_number(value):
        if _is_number(schema.get("minimum")) and value < schema["minimum"]:
            errors.append(f"{at}: must be >= {_num(schema['minimum'])}")
        if _is_number(schema.get("maximum")) and value > schema["maximum"]:
            errors.append(f"{at}: must be <= {_num(schema['maximum'])}")
        if _is_number(schema.get("exclusiveMinimum")) and value <= schema["exclusiveMinimum"]:
            errors.append(f"{at}: must be > {_num(schema['exclusiveMinimum'])}")
        if _is_number(schema.get("exclusiveMaximum")) and value >= schema["exclusiveMaximum"]:
            errors.append(f"{at}: must be < {_num(schema['exclusiveMaximum'])}")

    if isinstance(value, list):
        if _is_number(schema.get("minItems")) and len(value) < schema["minItems"]:
            errors.append(f"{at}: must have at least {_num(schema['minItems'])} items")
        if _is_number(schema.get("maxItems")) and len(value) > schema["maxItems"]:
            errors.append(f"{at}: must have at most {_num(schema['maxItems'])} items")
        if "items" in schema and not isinstance(schema["items"], list):
            for i, item in enumerate(value):
                _check(schema["items"], item, f"{at}[{i}]", errors, patterns)

    if isinstance(value, dict):
        properties = schema.get("properties")
        if not isinstance(properties, dict):
            properties = {}
        required = schema.get("required")
        for key in required if isinstance(required, list) else []:
            if key not in value:
                errors.append(f'{at}: missing required property "{key}"')
        additional = schema.get("additionalProperties")
        for key, item in value.items():
            if key in properties:
                _check(properties[key], item, f"{at}.{key}", errors, patterns)
            elif additional is False:
                errors.append(f'{at}: unexpected property "{key}"')
            elif isinstance(additional, dict):
                _check(additional, item, f"{at}.{key}", errors, patterns)

    if isinstance(schema.get("allOf"), list):
        for sub in schema["allOf"]:
            _check(sub, value, at, errors, patterns)
    if isinstance(schema.get("anyOf"), list) and not any(_matches(sub, value, at, patterns) for sub in schema["anyOf"]):
        errors.append(f"{at}: must match at least one schema in anyOf")
    if isinstance(schema.get("oneOf"), list) and sum(1 for sub in schema["oneOf"] if _matches(sub, value, at, patterns)) != 1:
        errors.append(f"{at}: must match exactly one schema in oneOf")
    if "not" in schema and _matches(schema["not"], value, at, patterns):
        errors.append(f'{at}: must not match the schema in "not"')


def _matches(schema: Any, value: Any, at: str, patterns: dict[str, re.Pattern[str]]) -> bool:
    errors: list[str] = []
    _check(schema, value, at, errors, patterns)
    return not errors


def _is_number(value: Any) -> bool:
    # bool is a subclass of int in Python, but not a number in JSON.
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _has_type(value: Any, type_: Any) -> bool:
    if type_ == "null":
        return value is None
    if type_ == "boolean":
        return isinstance(value, bool)
    if type_ == "string":
        return isinstance(value, str)
    if type_ == "number":
        return _is_number(value) and value == value and value not in (float("inf"), float("-inf"))
    if type_ == "integer":
        return _is_number(value) and (isinstance(value, int) or (value == value and float(value).is_integer()))
    if type_ == "array":
        return isinstance(value, list)
    if type_ == "object":
        return isinstance(value, dict)
    return True


def _equal(a: Any, b: Any) -> bool:
    """JSON equality: unlike ==, True is not 1, and 1 equals 1.0."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if _is_number(a) or _is_number(b):
        return _is_number(a) and _is_number(b) and a == b
    if isinstance(a, list):
        return isinstance(b, list) and len(a) == len(b) and all(_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(_equal(a[k], b[k]) for k in a)
    return type(a) is type(b) and a == b


def _num(value: Any) -> str:
    """Formats a number as JavaScript would: 5.0 as 5."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
