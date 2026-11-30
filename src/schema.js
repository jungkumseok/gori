'use strict';

/**
 * A small, dependency-free validator for the commonly used subset of JSON Schema:
 * type, enum, const, properties, required, additionalProperties, items, minItems, maxItems,
 * minLength, maxLength, pattern, minimum, maximum, exclusiveMinimum, exclusiveMaximum,
 * anyOf, oneOf, allOf, not. Other keywords (including $ref) are ignored.
 *
 * For full JSON Schema support, pass a `validator` to PubsubClient (e.g. one built on Ajv).
 */

/**
 * Compiles a schema into `(value) => string[] | null`. Throws a TypeError for a `pattern` that
 * isn't a valid regular expression.
 */
function compileSchema(schema) {
  const patterns = new Map(); // pattern source -> RegExp, compiled once here
  compilePatterns(schema, patterns);
  return (value) => {
    const errors = [];
    check(schema, value, '$', errors, patterns);
    return errors.length > 0 ? errors : null;
  };
}

function compilePatterns(schema, patterns) {
  if (!schema || typeof schema !== 'object') return;
  if (typeof schema.pattern === 'string' && !patterns.has(schema.pattern)) {
    try {
      patterns.set(schema.pattern, new RegExp(schema.pattern, 'u'));
    } catch (err) {
      throw new TypeError(`invalid schema pattern ${JSON.stringify(schema.pattern)}: ${err.message}`);
    }
  }
  for (const sub of Object.values(schema)) compilePatterns(sub, patterns);
}

function check(schema, value, at, errors, patterns) {
  if (schema === true || schema === undefined) return;
  if (schema === false) return void errors.push(`${at}: is not allowed`);
  if (!schema || typeof schema !== 'object') return;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => hasType(value, type))) {
      return void errors.push(`${at}: must be ${types.join(' or ')}`);
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${at}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(value, option))) {
    errors.push(`${at}: must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${at}: must have at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${at}: must have at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === 'string' && !patterns.get(schema.pattern).test(value)) {
      errors.push(`${at}: must match ${schema.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: must be <= ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${at}: must be > ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      errors.push(`${at}: must be < ${schema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${at}: must have at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${at}: must have at most ${schema.maxItems} items`);
    }
    if (schema.items !== undefined && !Array.isArray(schema.items)) {
      value.forEach((item, i) => check(schema.items, item, `${at}[${i}]`, errors, patterns));
    }
  }

  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at}: missing required property "${key}"`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) check(properties[key], item, `${at}.${key}`, errors, patterns);
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property "${key}"`);
      else if (isObject(schema.additionalProperties)) check(schema.additionalProperties, item, `${at}.${key}`, errors, patterns);
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) check(sub, value, at, errors, patterns);
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => matches(sub, value, at, patterns))) {
    errors.push(`${at}: must match at least one schema in anyOf`);
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((sub) => matches(sub, value, at, patterns)).length !== 1) {
    errors.push(`${at}: must match exactly one schema in oneOf`);
  }
  if (schema.not !== undefined && matches(schema.not, value, at, patterns)) {
    errors.push(`${at}: must not match the schema in "not"`);
  }
}

function matches(schema, value, at, patterns) {
  const errors = [];
  check(schema, value, at, errors, patterns);
  return errors.length === 0;
}

function hasType(value, type) {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    default:
      return true;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

module.exports = { compileSchema };
