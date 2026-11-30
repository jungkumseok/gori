"""The schema validator: the same cases run through the JavaScript validator must give the same errors."""

import json
import unittest

from gori import compile_schema

from harness import node_json

CASES = [
    ({"type": "object", "properties": {"name": {"type": "string"}, "count": {"type": "integer"}}, "required": ["name"]}, {"name": "abc", "count": 3}),
    ({"type": "object", "properties": {"name": {"type": "string"}, "items": {"type": "array", "items": {"type": "string"}}}, "required": ["name", "id"], "additionalProperties": False}, {"name": 1, "items": [1, "x"], "other": 0}),
    ({"type": "object", "additionalProperties": {"type": "number"}}, {"a": 1, "b": "x"}),
    ({"type": "integer", "minimum": 1}, 0),
    ({"type": "integer"}, 1.5),
    ({"type": "integer"}, 2.0),
    ({"type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 10}, 10),
    ({"type": "number", "maximum": 2.5}, 3),
    ({"type": "string", "maxLength": 2}, "abc"),
    ({"type": "string", "minLength": 2, "pattern": "^[a-z]+$"}, "A"),
    ({"type": "string", "pattern": "b"}, "abc"),
    ({"type": ["string", "null"]}, 3),
    ({"type": "boolean"}, 1),
    ({"type": "integer"}, True),
    ({"enum": [1, 2, "x"]}, 3),
    ({"enum": [1]}, True),
    ({"const": {"a": [1, {"b": 2}]}}, {"a": [1, {"b": 2}]}),
    ({"const": {"a": 1}}, {"a": 1, "b": 2}),
    ({"const": 1}, 1.0),
    ({"type": "array", "minItems": 2, "maxItems": 3}, [1]),
    ({"type": "array", "maxItems": 1}, [1, 2]),
    ({"anyOf": [{"type": "string"}, {"type": "number"}]}, 1),
    ({"anyOf": [{"type": "string"}, {"type": "number"}]}, True),
    ({"oneOf": [{"type": "number"}, {"type": "integer"}]}, 1),
    ({"allOf": [{"minimum": 1}, {"maximum": 0}]}, 5),
    ({"not": {"type": "null"}}, None),
    (True, "x"),
    ({}, "x"),
    (False, "x"),
    ({"properties": {"a": False}}, {"a": 1}),
    ({"type": "object", "properties": {"a": {"type": "object", "properties": {"b": {"type": "string"}}}}}, {"a": {"b": 5}}),
    ({"$ref": "#/x", "unknownKeyword": 1}, "anything"),
]


class SchemaTest(unittest.TestCase):
    def test_matches_the_javascript_validator(self) -> None:
        expected = node_json(
            "const cases = JSON.parse(process.argv[1]);\n"
            "console.log(JSON.stringify(cases.map(([s, v]) => gori.compileSchema(s)(v))));",
            json.dumps(CASES),
        )
        for (schema, value), want in zip(CASES, expected):
            with self.subTest(schema=schema, value=value):
                self.assertEqual(compile_schema(schema)(value), want)

    def test_invalid_pattern(self) -> None:
        with self.assertRaises(ValueError):
            compile_schema({"type": "string", "pattern": "("})
