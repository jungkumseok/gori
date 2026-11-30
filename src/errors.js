'use strict';

class GoriError extends Error {
  constructor(message, code) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The server refused the connection (unknown certificate, wrong network, …), or the server cert did not match. */
class AuthError extends GoriError {
  constructor(message, code = 'UNAUTHORIZED', status) {
    super(message, code);
    this.status = status;
  }
}

class NotConnectedError extends GoriError {
  constructor(message = 'not connected') {
    super(message, 'NOT_CONNECTED');
  }
}

class ConnectionClosedError extends GoriError {
  constructor(message = 'connection closed') {
    super(message, 'CONNECTION_CLOSED');
  }
}

class TimeoutError extends GoriError {
  constructor(message) {
    super(message, 'TIMEOUT');
  }
}

/** The target agent is unknown, not in this network, or not connected. */
class UnreachableError extends GoriError {
  constructor(message) {
    super(message, 'UNREACHABLE');
  }
}

/**
 * The remote side failed the request: the handler threw, the input did not match the method's
 * schema (`INVALID_INPUT`), or there is no handler for the method (`METHOD_NOT_FOUND`).
 */
class RemoteError extends GoriError {
  constructor(message, code = 'REMOTE_ERROR', method, details) {
    super(message, code);
    this.method = method;
    this.details = details;
  }
}

/** The registry's permission rules do not allow this publish, subscribe, request or message. */
class ForbiddenError extends GoriError {
  constructor(message) {
    super(message, 'FORBIDDEN');
  }
}

/**
 * The server refused a frame because of a limit: the agent's rate limit (`RATE_LIMITED`), the
 * trace's hop limit (`HOP_LIMIT`), or the number of subscriptions (`SUBSCRIPTION_LIMIT`) or open
 * requests (`REQUEST_LIMIT`) one connection may have.
 */
class LimitError extends GoriError {}

const LIMIT_CODES = ['RATE_LIMITED', 'HOP_LIMIT', 'SUBSCRIPTION_LIMIT', 'REQUEST_LIMIT'];

/** The caller cancelled the request. Seen by handlers as `ctx.signal.reason`. */
class CancelledError extends GoriError {
  constructor(message = 'request cancelled by the caller') {
    super(message, 'CANCELLED');
  }
}

function errorFromFrame(frame) {
  const message = typeof frame.message === 'string' ? frame.message : 'server error';
  if (frame.code === 'UNREACHABLE') return new UnreachableError(message);
  if (frame.code === 'FORBIDDEN') return new ForbiddenError(message);
  if (LIMIT_CODES.includes(frame.code)) return new LimitError(message, frame.code);
  return new GoriError(message, typeof frame.code === 'string' ? frame.code : 'SERVER_ERROR');
}

module.exports = {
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
  errorFromFrame,
};
