'use strict';

const crypto = require('node:crypto');

/**
 * The wire protocol version. Clients send it as the `v` query parameter; the server refuses
 * versions it doesn't speak, and confirms the version in its welcome frame.
 */
const PROTOCOL_VERSION = 1;
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([1]);

const INBOX_PREFIX = '_inbox.';
/** The name of the built-in agent through which admins manage the registry. */
const SERVER_AGENT_NAME = 'gori';
const MAX_TOPIC_LENGTH = 256;
const MAX_METHOD_LENGTH = 128;
const MAX_NETWORK_LENGTH = 128;
const MAX_ID_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 4096;
const MAX_METHODS = 512;
const MAX_TIMEOUT = 2 ** 31 - 1;
/**
 * How deeply a frame's JSON may nest. Deeper frames are refused before they are processed:
 * JSON.parse accepts them, but serializing them again would overflow the stack.
 */
const MAX_DEPTH = 128;
/** The largest advertisement (description and method specs) an agent may send, in bytes of JSON. */
const MAX_ADVERTISEMENT_BYTES = 256 * 1024;

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** WebSocket close codes used by the server. */
const CloseCode = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  /** The same identity connected again to the same network; the older connection is dropped. */
  SUPERSEDED: 4000,
  /** The client's certificate expired while it was connected. */
  EXPIRED: 4001,
  /** The client was removed from the registry, or from the network it is connected to. */
  REVOKED: 4003,
});

const MESSAGE_KINDS = Object.freeze(['event', 'request', 'reply', 'progress', 'cancel']);

/** Kinds that belong to an existing request and must carry its `requestId`. */
const REQUEST_SCOPED_KINDS = Object.freeze(['reply', 'progress', 'cancel']);

function inboxOf(fingerprint) {
  return INBOX_PREFIX + fingerprint;
}

function isInbox(topic) {
  return typeof topic === 'string' && topic.startsWith(INBOX_PREFIX);
}

function isFingerprint(value) {
  return typeof value === 'string' && FINGERPRINT_RE.test(value);
}

/** Accepts `ab:cd:…` or `ABCD…` forms and returns lowercase hex, or null if it is not a SHA-256 fingerprint. */
function normalizeFingerprint(value) {
  if (typeof value !== 'string') return null;
  const hex = value.replace(/:/g, '').toLowerCase();
  return FINGERPRINT_RE.test(hex) ? hex : null;
}

function fingerprintFromDer(der) {
  return crypto.createHash('sha256').update(der).digest('hex');
}

function fingerprintFromPem(pem) {
  return fingerprintFromDer(new crypto.X509Certificate(pem).raw);
}

/** How far ahead a certificate's start may be, to allow for clocks that are slightly off. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** `{ notBefore, notAfter }` in epoch ms, from a PEM/DER certificate or an X509Certificate. */
function certValidity(cert) {
  const x509 = cert instanceof crypto.X509Certificate ? cert : new crypto.X509Certificate(cert);
  return { notBefore: Date.parse(x509.validFrom), notAfter: Date.parse(x509.validTo) };
}

/** 'CERT_EXPIRED', 'CERT_NOT_YET_VALID', or null when the certificate is valid at `now`. */
function checkValidity({ notBefore, notAfter }, now = Date.now()) {
  if (now > notAfter) return 'CERT_EXPIRED';
  if (now + CLOCK_SKEW_MS < notBefore) return 'CERT_NOT_YET_VALID';
  return null;
}

/** Whether a parsed JSON value nests deeper than `max` levels. Iterative, so any input is safe. */
function exceedsDepth(value, max = MAX_DEPTH) {
  const stack = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (depth > max) return true;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * Parses one frame. Returns `{ frame }`, or `{ error }` for anything that isn't a JSON object
 * of at most MAX_DEPTH levels with a string `type`.
 */
function parseFrame(data) {
  let frame;
  try {
    frame = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
  } catch (err) {
    return { error: `invalid JSON: ${err.message}` };
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return { error: 'frame must be a JSON object' };
  if (exceedsDepth(frame)) return { error: `frame nests deeper than ${MAX_DEPTH} levels` };
  if (typeof frame.type !== 'string') return { error: 'frame "type" must be a string' };
  return { frame };
}

// The check* validators return an error message, or null when the value is valid.

function checkTopic(topic) {
  if (typeof topic !== 'string' || topic.length === 0) return 'topic must be a non-empty string';
  if (topic.length > MAX_TOPIC_LENGTH) return `topic must be at most ${MAX_TOPIC_LENGTH} characters`;
  if (topic.startsWith('_')) return `topic "${topic}" is reserved (topics starting with "_" are reserved)`;
  return null;
}

function checkMethod(method) {
  if (typeof method !== 'string' || method.length === 0) return 'method must be a non-empty string';
  if (method.length > MAX_METHOD_LENGTH) return `method must be at most ${MAX_METHOD_LENGTH} characters`;
  return null;
}

function checkNetwork(network) {
  if (typeof network !== 'string' || network.length === 0) return 'network must be a non-empty string';
  if (network.length > MAX_NETWORK_LENGTH) return `network must be at most ${MAX_NETWORK_LENGTH} characters`;
  return null;
}

function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return 'name must be 1-64 characters of [A-Za-z0-9._-] and start with a letter or digit';
  }
  if (normalizeFingerprint(name)) return 'name must not look like a certificate fingerprint';
  return null;
}

function checkId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) {
    return `id must be a non-empty string of at most ${MAX_ID_LENGTH} characters`;
  }
  return null;
}

function checkTimeout(timeout) {
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT) {
    return `timeout must be a positive integer number of milliseconds (at most ${MAX_TIMEOUT})`;
  }
  return null;
}

/** Validates the optional trace fields of an event or request. */
function checkTrace({ traceId, parentId, hops }) {
  if (traceId !== undefined && checkId(traceId)) return `traceId: ${checkId(traceId)}`;
  if (parentId !== undefined && checkId(parentId)) return `parentId: ${checkId(parentId)}`;
  if (hops !== undefined && !(Number.isInteger(hops) && hops >= 0)) return 'hops must be a non-negative integer';
  return null;
}

function checkDescription(description) {
  if (description === undefined) return null;
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    return `description must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`;
  }
  return null;
}

/** Validates what a client advertises about itself: `{ description?, methods: [{ name, description?, input?, output? }] }`. */
function checkAdvertisement({ description, methods }) {
  const descriptionError = checkDescription(description);
  if (descriptionError) return descriptionError;
  if (!Array.isArray(methods)) return 'methods must be an array';
  if (methods.length > MAX_METHODS) return `at most ${MAX_METHODS} methods can be advertised`;
  if (Buffer.byteLength(JSON.stringify({ description, methods })) > MAX_ADVERTISEMENT_BYTES) {
    return `an advertisement may be at most ${MAX_ADVERTISEMENT_BYTES} bytes of JSON`;
  }
  const seen = new Set();
  for (const method of methods) {
    if (!method || typeof method !== 'object') return 'each method must be an object';
    const error = checkMethod(method.name) || checkDescription(method.description);
    if (error) return `method ${JSON.stringify(method.name)}: ${error}`;
    for (const key of ['input', 'output']) {
      const schema = method[key];
      if (schema !== undefined && (typeof schema !== 'object' || schema === null) && typeof schema !== 'boolean') {
        return `method "${method.name}": ${key} must be a JSON Schema`;
      }
    }
    if (seen.has(method.name)) return `method "${method.name}" is listed twice`;
    seen.add(method.name);
  }
  return null;
}

module.exports = {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  INBOX_PREFIX,
  SERVER_AGENT_NAME,
  MAX_DEPTH,
  MAX_ADVERTISEMENT_BYTES,
  CloseCode,
  MESSAGE_KINDS,
  REQUEST_SCOPED_KINDS,
  inboxOf,
  isInbox,
  isFingerprint,
  normalizeFingerprint,
  fingerprintFromDer,
  fingerprintFromPem,
  certValidity,
  checkValidity,
  exceedsDepth,
  parseFrame,
  checkTopic,
  checkMethod,
  checkNetwork,
  checkName,
  checkId,
  checkTimeout,
  checkTrace,
  checkDescription,
  checkAdvertisement,
};
