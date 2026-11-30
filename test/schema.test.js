'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { compileSchema } = require('../src');

const errorsOf = (schema, value) => compileSchema(schema)(value);

describe('compileSchema', () => {
  it('accepts matching values', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 10, pattern: '^[a-z]+$' },
        count: { type: 'integer', minimum: 0, exclusiveMaximum: 100 },
        tags: { type: 'array', items: { enum: ['a', 'b'] }, maxItems: 2 },
        mode: { const: 'fast' },
        extra: { type: ['string', 'null'] },
      },
      required: ['name'],
      additionalProperties: false,
    };
    assert.equal(errorsOf(schema, { name: 'abc', count: 3, tags: ['a'], mode: 'fast', extra: null }), null);
  });

  it('reports every failure with its path', () => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' }, items: { type: 'array', items: { type: 'number' } } },
      required: ['name', 'id'],
      additionalProperties: false,
    };
    assert.deepEqual(errorsOf(schema, { name: 1, items: [1, 'x'], other: 0 }), [
      '$: missing required property "id"',
      '$.name: must be string',
      '$.items[1]: must be number',
      '$: unexpected property "other"',
    ]);
  });

  it('checks numeric and string bounds', () => {
    assert.deepEqual(errorsOf({ type: 'integer', minimum: 1 }, 0), ['$: must be >= 1']);
    assert.deepEqual(errorsOf({ type: 'integer' }, 1.5), ['$: must be integer']);
    assert.deepEqual(errorsOf({ type: 'string', maxLength: 2 }, 'abc'), ['$: must have at most 2 characters']);
    assert.deepEqual(errorsOf({ enum: [1, 2] }, 3), ['$: must be one of 1, 2']);
  });

  it('supports anyOf, oneOf, allOf and not', () => {
    assert.equal(errorsOf({ anyOf: [{ type: 'string' }, { type: 'number' }] }, 1), null);
    assert.deepEqual(errorsOf({ anyOf: [{ type: 'string' }, { type: 'number' }] }, true), [
      '$: must match at least one schema in anyOf',
    ]);
    assert.deepEqual(errorsOf({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1), [
      '$: must match exactly one schema in oneOf',
    ]);
    assert.deepEqual(errorsOf({ allOf: [{ minimum: 1 }, { maximum: 0 }] }, 5), ['$: must be <= 0']);
    assert.deepEqual(errorsOf({ not: { type: 'null' } }, null), ['$: must not match the schema in "not"']);
  });

  it('compares const and enum structurally', () => {
    assert.equal(errorsOf({ const: { a: [1, { b: 2 }] } }, { a: [1, { b: 2 }] }), null);
    assert.notEqual(errorsOf({ const: { a: 1 } }, { a: 1, b: 2 }), null);
  });

  it('treats true and empty schemas as accepting everything, false as rejecting', () => {
    assert.equal(errorsOf(true, 'x'), null);
    assert.equal(errorsOf({}, 'x'), null);
    assert.deepEqual(errorsOf(false, 'x'), ['$: is not allowed']);
  });
});
