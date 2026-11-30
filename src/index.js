'use strict';

const { PubsubServer } = require('./server');
const { PubsubClient } = require('./client');
const { Registry, defaultRegistryPath } = require('./registry');
const { generateCert } = require('./certs');
const { compileSchema } = require('./schema');
const {
  GoriError,
  AuthError,
  NotConnectedError,
  ConnectionClosedError,
  TimeoutError,
  UnreachableError,
  RemoteError,
  CancelledError,
  ForbiddenError,
  LimitError,
} = require('./errors');
const { inboxOf, fingerprintFromPem, normalizeFingerprint, CloseCode, PROTOCOL_VERSION } = require('./protocol');

// Listed one by one, without spreads, so that Node can detect every name for ESM `import { … }`.
module.exports = {
  PubsubServer,
  PubsubClient,
  Registry,
  defaultRegistryPath,
  generateCert,
  compileSchema,
  inboxOf,
  fingerprintFromPem,
  normalizeFingerprint,
  CloseCode,
  PROTOCOL_VERSION,
  GoriError,
  AuthError,
  NotConnectedError,
  ConnectionClosedError,
  TimeoutError,
  UnreachableError,
  RemoteError,
  CancelledError,
  ForbiddenError,
  LimitError,
};
