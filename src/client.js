'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { WebSocket } = require('ws');
const P = require('./protocol');
const { compileSchema } = require('./schema');
const {
  AuthError,
  CancelledError,
  ConnectionClosedError,
  GoriError,
  NotConnectedError,
  RemoteError,
  TimeoutError,
  errorFromFrame,
} = require('./errors');

const DEFAULT_RECONNECT = { initialDelay: 250, maxDelay: 30_000 };

/**
 * The message whose handler is currently running: `{ traceId, messageId, hops, signal?, deadline? }`.
 * Shared by all clients in the process, so a handler on one client that calls out through another
 * still continues the same trace.
 */
const traceContext = new AsyncLocalStorage();

/**
 * Pub/sub and RPC client. One client is connected to one network.
 *
 * Events: 'connect', 'disconnect', 'reconnecting', 'close', 'presence', 'error'.
 */
class PubsubClient extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!options.url) throw new TypeError('PubsubClient requires "url"');
    if (!options.cert || !options.key) throw new TypeError('PubsubClient requires "cert" and "key"');
    const descriptionError = P.checkDescription(options.description);
    if (descriptionError) throw new TypeError(descriptionError);
    let serverFingerprint = null;
    if (options.serverFingerprint !== undefined) {
      serverFingerprint = P.normalizeFingerprint(options.serverFingerprint);
      if (!serverFingerprint) throw new TypeError('"serverFingerprint" must be a SHA-256 certificate fingerprint');
    }
    const reconnect =
      options.reconnect === false
        ? null
        : { ...DEFAULT_RECONNECT, ...(typeof options.reconnect === 'object' ? options.reconnect : {}) };
    this.options = {
      requestTimeout: 30_000,
      connectTimeout: 10_000,
      maxPayload: 1024 * 1024,
      echo: false,
      // (schema) => (value) => string[] | null; plug in e.g. Ajv for full JSON Schema support.
      validator: compileSchema,
      ...options,
      serverFingerprint,
      reconnect,
    };

    /** Own certificate fingerprint; known after connecting. */
    this.id = null;
    /** Own registered name; known after connecting. */
    this.name = null;
    this.network = options.network ?? null;
    /** Own inbox topic; known after connecting. */
    this.inbox = null;

    this._ws = null;
    this._connected = false;
    this._connecting = null;
    this._closing = false;
    this._down = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._subs = new Map(); // topic -> Set<handler>
    this._handlers = new Map(); // method -> { handler, spec, validate }
    this._acks = new Map(); // ref -> { resolve, reject, timer }
    this._requests = new Map(); // outgoing: request message id -> pending request
    this._inflight = new Map(); // incoming: "<caller fingerprint> <request id>" -> { controller, timer }
    this._advertiseQueued = false;
  }

  get connected() {
    return this._connected;
  }

  /**
   * Connects and waits for the server's welcome. Rejects if the first attempt fails; after a
   * successful connect, dropped connections are re-established automatically (unless
   * `reconnect: false`) and subscriptions are restored.
   */
  async connect() {
    if (this._connected) return this;
    if (!this._connecting) {
      this._closing = false;
      this._down = false;
      this._connecting = this._open().finally(() => {
        this._connecting = null;
      });
    }
    await this._connecting;
    return this;
  }

  async close() {
    if (this._closing) return;
    this._closing = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    for (const [id, pending] of this._requests) this._cancelRemote(id, pending);
    const ws = this._ws;
    if (ws && this._connected) {
      await new Promise((resolve) => {
        ws.once('close', resolve);
        ws.close(P.CloseCode.NORMAL);
      });
    } else {
      if (ws) ws.terminate();
      this._ws = null;
      this._shutdown(P.CloseCode.NORMAL, 'closed by client');
    }
  }

  /**
   * Subscribes to a topic, or to the own inbox (`client.inbox`) for direct messages.
   * Resolves with an unsubscribe function once the server has acknowledged.
   */
  async subscribe(topic, handler) {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    const local = this.inbox !== null && topic === this.inbox;
    if (!local) {
      const error = P.checkTopic(topic);
      if (error) throw new TypeError(error);
    }
    let handlers = this._subs.get(topic);
    const isNew = !handlers;
    if (isNew) this._subs.set(topic, (handlers = new Set()));
    handlers.add(handler);
    // The server subscribes every connection to its own inbox; other topics are restored on reconnect.
    if (isNew && !local && this._connected) {
      try {
        await this._call({ type: 'sub', ref: crypto.randomUUID(), topic });
      } catch (err) {
        handlers.delete(handler);
        if (handlers.size === 0) this._subs.delete(topic);
        throw err;
      }
    }
    return () => this.unsubscribe(topic, handler);
  }

  /** Removes one handler, or all handlers of the topic when `handler` is omitted. */
  async unsubscribe(topic, handler) {
    const handlers = this._subs.get(topic);
    if (!handlers) return;
    if (handler) handlers.delete(handler);
    else handlers.clear();
    if (handlers.size > 0) return;
    this._subs.delete(topic);
    if (topic !== this.inbox && this._connected) {
      await this._call({ type: 'unsub', ref: crypto.randomUUID(), topic });
    }
  }

  /** Publishes to every subscriber of the topic in this network. Fire-and-forget. */
  publish(topic, body) {
    const error = P.checkTopic(topic);
    if (error) throw new TypeError(error);
    const id = crypto.randomUUID();
    this._send({ type: 'pub', header: { id, kind: 'event', topic, ...traceFields(id) }, body: toBody(body) });
  }

  /** Sends a direct message to an agent's inbox, by name or fingerprint. Resolves once the server delivered it. */
  async send(target, body) {
    checkTarget(target);
    const id = crypto.randomUUID();
    await this._call({ type: 'pub', header: { id, kind: 'event', to: target, ...traceFields(id) }, body: toBody(body) }, id);
  }

  /**
   * Registers the handler for requests to `method`: `handle(method, [spec], handler)`.
   *
   * `spec` is `{ description, input, output }`, where input/output are JSON Schemas. It is
   * advertised to the network (see `agents()`), and request bodies are checked against `input`
   * before the handler runs.
   *
   * The handler is called as `handler(body, ctx)` with `ctx = { from, header, signal, deadline, progress }`.
   * Its return value (or promise) is the reply.
   */
  handle(method, spec, handler) {
    if (typeof spec === 'function') [spec, handler] = [{}, spec];
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    if (!spec || typeof spec !== 'object') throw new TypeError('spec must be an object');
    const advertised = { name: method, description: spec.description, input: spec.input, output: spec.output };
    const error = P.checkMethod(method) || P.checkAdvertisement({ methods: [advertised] });
    if (error) throw new TypeError(error);
    if (this._handlers.has(method)) throw new Error(`a handler for "${method}" is already registered`);
    const methods = [...[...this._handlers.values()].map((entry) => entry.spec), advertised];
    if (P.checkAdvertisement({ description: this.options.description, methods })) {
      throw new TypeError(`the method specs of this client may be at most ${P.MAX_ADVERTISEMENT_BYTES} bytes of JSON in total`);
    }
    const validate = spec.input === undefined ? null : this.options.validator(spec.input);
    this._handlers.set(method, { handler, spec: advertised, validate });
    this._queueAdvertise();
    return () => {
      if (this._handlers.get(method)?.handler !== handler) return;
      this._handlers.delete(method);
      this._queueAdvertise();
    };
  }

  /**
   * Lists the other registered agents in this network:
   * `[{ id, name, online, description, methods: [{ name, description, input, output }] }]`.
   * Methods are known only for online agents.
   */
  async agents() {
    const { agents } = await this._call({ type: 'agents', ref: crypto.randomUUID() });
    return agents;
  }

  /**
   * Calls `method` on the target agent (name or fingerprint) and resolves with its reply.
   *
   * Options: `timeout` (also sent to the handler as its deadline), `signal` (aborting it cancels
   * the request on the handler side too), `onProgress(chunk, header)` for `ctx.progress()` updates.
   *
   * A request made while handling another request continues its trace, is cancelled along with
   * it, and cannot outlive its deadline.
   */
  request(target, method, body, { timeout = this.options.requestTimeout, signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      checkTarget(target);
      const parent = traceContext.getStore();
      if (parent?.deadline !== undefined) {
        const remaining = Math.ceil(parent.deadline - Date.now());
        if (remaining <= 0) throw new TimeoutError('the deadline of the request being handled has passed');
        timeout = Math.min(timeout, remaining);
      }
      const error = P.checkMethod(method) || P.checkTimeout(timeout);
      if (error) throw new TypeError(error);
      const signals = [signal, parent?.signal].filter(Boolean);
      for (const s of signals) if (s.aborted) throw s.reason;

      const id = crypto.randomUUID();
      const pending = {
        target,
        method,
        onProgress,
        from: null, // the target's fingerprint, learned from the server's ack
        finish: (err, value) => {
          clearTimeout(pending.timer);
          for (const [s, onAbort] of listeners) s.removeEventListener('abort', onAbort);
          this._requests.delete(id);
          if (err) reject(err);
          else resolve(value);
        },
        // Give up: tell the handler to stop, then reject.
        abandon: (err) => {
          this._cancelRemote(id, pending);
          pending.finish(err);
        },
        timer: setTimeout(() => {
          pending.abandon(new TimeoutError(`request "${method}" to "${target}" timed out after ${timeout} ms`));
        }, timeout),
      };
      const listeners = signals.map((s) => [s, () => pending.abandon(s.reason)]);
      for (const [s, onAbort] of listeners) s.addEventListener('abort', onAbort, { once: true });
      this._requests.set(id, pending);
      try {
        const header = { id, kind: 'request', to: target, method, timeout, ...traceFields(id) };
        this._send({ type: 'pub', header, body: toBody(body) });
      } catch (err) {
        pending.finish(err);
      }
    });
  }

  /**
   * Like `request()`, but returns an async iterable of the handler's progress chunks, plus the
   * final reply as `result`:
   *
   *   const call = client.stream('writer', 'draft', body);
   *   for await (const chunk of call) …;
   *   const reply = await call.result;
   *
   * Leaving the loop early (break/return/throw) cancels the request.
   */
  stream(target, method, body, options = {}) {
    const controller = new AbortController();
    const { signal } = options;
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });

    const chunks = [];
    let waiter = null;
    let done = false;
    let failure = null;
    const wake = () => {
      if (!waiter) return;
      const { resolve, reject } = waiter;
      waiter = null;
      if (chunks.length > 0) resolve({ value: chunks.shift(), done: false });
      else if (failure) reject(failure);
      else resolve({ value: undefined, done: true });
    };
    const result = this.request(target, method, body, {
      ...options,
      signal: controller.signal,
      onProgress: (chunk, header) => {
        options.onProgress?.(chunk, header);
        chunks.push(chunk);
        wake();
      },
    });
    result.then(
      () => {
        done = true;
        wake();
      },
      (err) => {
        done = true;
        failure = err;
        wake();
      },
    );

    return {
      result,
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (chunks.length > 0) return Promise.resolve({ value: chunks.shift(), done: false });
            if (failure) return Promise.reject(failure);
            if (done) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => (waiter = { resolve, reject }));
          },
          return() {
            if (!done) controller.abort(new CancelledError('stream closed by the consumer'));
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }

  _open() {
    return new Promise((resolve, reject) => {
      const url = new URL(this.options.url);
      url.searchParams.set('v', String(P.PROTOCOL_VERSION));
      if (this.options.network) url.searchParams.set('network', this.options.network);
      if (this.options.echo) url.searchParams.set('echo', '1');
      const { cert, key, ca, servername, maxPayload, serverFingerprint } = this.options;
      const ws = new WebSocket(url, {
        cert,
        key,
        ca,
        servername,
        maxPayload,
        // With a pinned fingerprint, the CA chain is not checked; the 'upgrade' handler checks the pin.
        rejectUnauthorized: serverFingerprint ? false : this.options.rejectUnauthorized !== false,
      });
      this._ws = ws;
      let settled = false;
      let established = false;
      const timer = setTimeout(() => fail(new TimeoutError('timed out connecting to the server')), this.options.connectTimeout);
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._ws === ws) this._ws = null;
        ws.terminate();
        reject(err);
      };

      ws.on('upgrade', (res) => {
        if (!serverFingerprint) return;
        const der = res.socket.getPeerCertificate()?.raw;
        if (!der || P.fingerprintFromDer(der) !== serverFingerprint) {
          fail(new AuthError('server certificate does not match "serverFingerprint"', 'SERVER_FINGERPRINT_MISMATCH'));
          return res.socket.destroy();
        }
        // TLS verification is off with a pin, so the certificate's dates are checked here.
        const invalid = P.checkValidity(P.certValidity(der));
        if (invalid) {
          fail(new AuthError(`the pinned server certificate is ${invalid === 'CERT_EXPIRED' ? 'expired' : 'not yet valid'}`, `SERVER_${invalid}`));
          res.socket.destroy();
        }
      });
      ws.on('unexpected-response', (req, res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let info = {};
          try {
            info = JSON.parse(text);
          } catch {}
          const message = info.message || `server refused the connection (HTTP ${res.statusCode})`;
          fail(new AuthError(message, info.code || `HTTP_${res.statusCode}`, res.statusCode));
        });
      });
      ws.on('message', (data) => {
        const { frame } = P.parseFrame(data);
        if (!frame) return;
        if (established) {
          // Whatever the server sends, a bad frame must not throw out of the socket's listener.
          try {
            this._onFrame(frame);
          } catch (err) {
            this._report(err);
          }
          return;
        }
        if (settled) return;
        if (frame.type !== 'welcome') return fail(new GoriError('expected a welcome frame', 'PROTOCOL_ERROR'));
        if (frame.protocol !== undefined && frame.protocol !== P.PROTOCOL_VERSION) {
          return fail(new GoriError(`the server speaks protocol version ${frame.protocol}, not ${P.PROTOCOL_VERSION}`, 'PROTOCOL_ERROR'));
        }
        settled = established = true;
        clearTimeout(timer);
        this._onWelcome(frame);
        resolve();
      });
      ws.on('error', (err) => fail(err));
      ws.on('close', (code, reason) => {
        if (established) this._onClose(ws, code, reason.toString());
        else fail(new ConnectionClosedError(`connection closed before welcome (${code})`));
      });
    });
  }

  _onWelcome(frame) {
    this.id = frame.id;
    this.name = frame.name;
    this.network = frame.network;
    this.inbox = frame.inbox;
    this._connected = true;
    this._reconnectAttempt = 0;
    for (const topic of this._subs.keys()) {
      if (topic !== this.inbox) this._send({ type: 'sub', ref: crypto.randomUUID(), topic });
    }
    if (this.options.description !== undefined || this._handlers.size > 0) this._advertise();
    this.emit('connect', { id: this.id, name: this.name, network: this.network });
  }

  _onClose(ws, code, reason) {
    if (ws !== this._ws) return;
    this._ws = null;
    this._connected = false;
    const err = new ConnectionClosedError(`connection closed (${code}${reason ? `: ${reason}` : ''})`);
    for (const ref of [...this._acks.keys()]) this._settleAck(ref, err);
    this.emit('disconnect', { code, reason });
    const final =
      this._closing ||
      !this.options.reconnect ||
      code === P.CloseCode.SUPERSEDED ||
      code === P.CloseCode.EXPIRED ||
      code === P.CloseCode.REVOKED;
    if (final) this._shutdown(code, reason);
    else this._scheduleReconnect();
  }

  _scheduleReconnect() {
    const { initialDelay, maxDelay } = this.options.reconnect;
    const attempt = ++this._reconnectAttempt;
    const base = Math.min(maxDelay, initialDelay * 2 ** (attempt - 1));
    const delay = Math.round(base / 2 + (Math.random() * base) / 2);
    this.emit('reconnecting', { attempt, delay });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._open().catch((err) => {
        if (this._closing) return;
        if (err instanceof AuthError) {
          this._report(err);
          this._shutdown(undefined, err.message);
        } else {
          this._scheduleReconnect();
        }
      });
    }, delay);
  }

  _shutdown(code, reason) {
    if (this._down) return;
    this._down = true;
    this._closing = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    const err = new ConnectionClosedError(`connection closed (${code ?? 'no code'}${reason ? `: ${reason}` : ''})`);
    for (const pending of [...this._requests.values()]) pending.finish(err);
    for (const { controller } of this._inflight.values()) controller.abort(err);
    this.emit('close', { code, reason });
  }

  _onFrame(frame) {
    switch (frame.type) {
      case 'msg':
        return this._onMessage(frame.header, frame.body);
      case 'ack': {
        const pending = this._requests.get(frame.ref);
        if (pending) pending.from = frame.to;
        else this._settleAck(frame.ref, null, frame);
        return;
      }
      case 'error': {
        const err = errorFromFrame(frame);
        const pending = this._requests.get(frame.ref);
        if (pending) return pending.finish(err);
        if (this._settleAck(frame.ref, err)) return;
        // A reply, progress update or cancel for an agent that has gone away is not worth reporting.
        if (err.code !== 'UNREACHABLE') this._report(err);
        return;
      }
      case 'presence':
        return this.emit('presence', { change: frame.change, agent: frame.agent });
    }
  }

  _onMessage(header, body) {
    if (!header || typeof header !== 'object' || typeof header.id !== 'string') return;
    if (!header.from || typeof header.from !== 'object' || typeof header.from.id !== 'string') return;
    switch (header.kind) {
      case 'reply': {
        const pending = this._requests.get(header.requestId);
        // Only the agent the request was delivered to may answer it.
        if (!pending || pending.from !== header.from?.id) return;
        if (header.error) {
          const message = typeof body?.message === 'string' ? body.message : 'remote handler failed';
          pending.finish(new RemoteError(message, body?.code, pending.method, body?.details));
        } else {
          pending.finish(null, body);
        }
        return;
      }
      case 'progress': {
        const pending = this._requests.get(header.requestId);
        if (!pending || pending.from !== header.from?.id || !pending.onProgress) return;
        try {
          pending.onProgress(body, header);
        } catch (err) {
          this._report(err);
        }
        return;
      }
      case 'cancel':
        // Keyed by the caller's fingerprint, so only the caller can cancel its own request.
        this._inflight.get(`${header.from?.id} ${header.requestId}`)?.controller.abort(new CancelledError());
        return;
      case 'request':
        return this._onRequest(header, body);
      default: {
        const handlers = this._subs.get(header.topic);
        if (!handlers) return;
        const store = { traceId: header.traceId ?? header.id, messageId: header.id, hops: header.hops ?? 0 };
        for (const handler of [...handlers]) {
          traceContext.run(store, () =>
            Promise.resolve()
              .then(() => handler(body, header))
              .catch((err) => this._report(err)),
          );
        }
      }
    }
  }

  _onRequest(header, body) {
    if (typeof header.method !== 'string') return;
    const entry = this._handlers.get(header.method);
    if (!entry) {
      return this._sendScoped('reply', header, { code: 'METHOD_NOT_FOUND', message: `no handler for method "${header.method}"` }, true);
    }
    let errors;
    try {
      errors = entry.validate?.(body);
    } catch (err) {
      errors = [`$: could not be validated (${err.message})`];
    }
    if (errors) {
      const message = `invalid input for "${header.method}": ${errors.join('; ')}`;
      return this._sendScoped('reply', header, { code: 'INVALID_INPUT', message, details: errors }, true);
    }

    // The signal fires when the caller cancels or its timeout passes; either way nobody is waiting any more.
    const controller = new AbortController();
    const { signal } = controller;
    const key = `${header.from.id} ${header.id}`;
    const deadline = header.timeout === undefined ? undefined : Date.now() + header.timeout;
    const timer =
      deadline === undefined
        ? null
        : setTimeout(() => controller.abort(new TimeoutError('request deadline exceeded')), header.timeout);
    timer?.unref();
    this._inflight.set(key, { controller, timer });

    const ctx = {
      from: header.from,
      header,
      signal,
      deadline,
      progress: (chunk) => {
        if (!signal.aborted) this._sendScoped('progress', header, chunk);
      },
    };
    // Requests and events made by the handler continue this trace and inherit its signal and deadline.
    const store = { traceId: header.traceId ?? header.id, messageId: header.id, hops: header.hops ?? 0, signal, deadline };
    traceContext.run(store, () =>
      Promise.resolve()
        .then(() => entry.handler(body, ctx))
        .then(
          (result) => {
            if (!signal.aborted) this._sendScoped('reply', header, result);
          },
          (err) => {
            if (signal.aborted) return;
            const failure = { code: typeof err?.code === 'string' ? err.code : 'HANDLER_ERROR' };
            failure.message = err instanceof Error ? err.message : String(err);
            if (err?.details !== undefined) failure.details = err.details;
            this._sendScoped('reply', header, failure, true);
          },
        )
        .finally(() => {
          clearTimeout(timer);
          this._inflight.delete(key);
        }),
    );
  }

  /** Sends a reply or progress update for an incoming request back to its caller. */
  _sendScoped(kind, request, body, isError = false) {
    if (!this._connected) return;
    const header = { id: crypto.randomUUID(), kind, to: request.from.id, requestId: request.id, method: request.method };
    if (isError) header.error = true;
    try {
      this._send({ type: 'pub', header, body: toBody(body) });
    } catch (err) {
      this._report(err);
    }
  }

  /** Tells the handler of an outgoing request that the caller has stopped waiting. */
  _cancelRemote(id, pending) {
    if (!this._connected) return;
    const header = { id: crypto.randomUUID(), kind: 'cancel', to: pending.from ?? pending.target, requestId: id, method: pending.method };
    try {
      this._send({ type: 'pub', header, body: null });
    } catch {}
  }

  /** Coalesces handler changes made in the same tick into one advertisement. */
  _queueAdvertise() {
    if (!this._connected || this._advertiseQueued) return;
    this._advertiseQueued = true;
    queueMicrotask(() => {
      this._advertiseQueued = false;
      this._advertise();
    });
  }

  _advertise() {
    if (!this._connected) return;
    const methods = [...this._handlers.values()].map(({ spec }) => spec);
    this._call({ type: 'advertise', ref: crypto.randomUUID(), description: this.options.description, methods }).catch(
      (err) => {
        // A dropped connection re-advertises on reconnect.
        if (!(err instanceof ConnectionClosedError || err instanceof NotConnectedError)) this._report(err);
      },
    );
  }

  _call(frame, ref = frame.ref) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._settleAck(ref, new TimeoutError(`server did not acknowledge within ${this.options.requestTimeout} ms`));
      }, this.options.requestTimeout);
      this._acks.set(ref, { resolve, reject, timer });
      try {
        this._send(frame);
      } catch (err) {
        this._settleAck(ref, err);
      }
    });
  }

  _settleAck(ref, err, value) {
    const pending = this._acks.get(ref);
    if (!pending) return false;
    this._acks.delete(ref);
    clearTimeout(pending.timer);
    if (err) pending.reject(err);
    else pending.resolve(value);
    return true;
  }

  _send(frame) {
    if (!this._connected || !this._ws) throw new NotConnectedError();
    this._ws.send(JSON.stringify(frame));
  }

  _report(err) {
    if (this.listenerCount('error') > 0) this.emit('error', err);
    else process.emitWarning(err);
  }
}

/** Trace fields for an outgoing event or request: a child of the message being handled, if any. */
function traceFields(id) {
  const parent = traceContext.getStore();
  if (!parent) return { traceId: id, hops: 0 };
  return { traceId: parent.traceId, parentId: parent.messageId, hops: parent.hops + 1 };
}

function toBody(value) {
  return value === undefined ? null : value;
}

function checkTarget(target) {
  if (typeof target !== 'string' || target.length === 0) {
    throw new TypeError('target must be an agent name or fingerprint');
  }
}

module.exports = { PubsubClient };
