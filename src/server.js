'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const P = require('./protocol');
const { Registry, defaultRegistryPath } = require('./registry');
const { ServerAgent, AdminError } = require('./admin');
const { readProxyHeader } = require('./proxy-protocol');
const { WebAuth } = require('./web/auth');
const { createWebHandler } = require('./web/handler');

/**
 * Pub/sub hub. Clients authenticate with a TLS client certificate whose SHA-256 fingerprint
 * must be in the registry file. Each connection is bound to one network; topics, inboxes and
 * direct messages never cross networks.
 *
 * Admins (registry entries with `admin: true`) can also manage the registry over the network, by
 * calling the built-in server agent "gori" (see admin.js).
 *
 * With `web`, it also serves a web page on the same port, for an admin who signs in with a password
 * and an authenticator app (see web/).
 *
 * Events: 'listening', 'connect', 'disconnect', 'denied', 'registryReload', 'registryChange',
 * 'webSetup', 'web', 'error'.
 */
class PubsubServer extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!options.cert || !options.key) throw new TypeError('PubsubServer requires "cert" and "key"');
    this.options = {
      port: 8443,
      host: undefined,
      ca: undefined,
      requireCA: false,
      registryPath: defaultRegistryPath(),
      maxPayload: 1024 * 1024,
      heartbeatInterval: 30_000,
      registryPollInterval: 1_000,
      // Events and requests more than this many hops down a trace are dropped (loop protection).
      maxHops: 8,
      // Per-agent token bucket for events, requests, advertisements and directory queries;
      // registry `limits` override it. false disables it.
      rateLimit: { rate: 50, burst: 100 },
      // Topics one connection may subscribe to, not counting its inbox.
      maxSubscriptions: 1000,
      // Requests one agent may have waiting for a reply, per network.
      maxOpenRequests: 1000,
      // A connection whose unsent data exceeds this many bytes is dropped as a slow consumer.
      maxBufferedBytes: 16 * 1024 * 1024,
      // Refuse client certificates outside their validity period, and close connections whose
      // certificate expires. Fingerprint pinning would otherwise accept them forever.
      checkExpiry: true,
      // Expect a PROXY protocol header (v1 or v2) in front of every connection, as sent by nginx
      // with `proxy_protocol on;`, and take the client's address from it. Connections without one
      // are dropped.
      proxyProtocol: false,
      // How long a connection may take to send its PROXY protocol header.
      proxyHeaderTimeout: 10_000,
      // Serve the web page, for the web admin, on the same port.
      web: false,
      // Folder for the web admin's files; by default the registry's folder.
      webDir: undefined,
      // How long a web sign-in lasts.
      webSessionTtl: 30 * 86_400_000,
      ...options,
    };
    if (this.options.requireCA && !this.options.ca) throw new TypeError('"requireCA" needs "ca"');
    this.registry = new Registry(this.options.registryPath);
    this.agent = new ServerAgent(this, P.fingerprintFromPem(this.options.cert));
    this._networks = new Map(); // network -> { topics: Map<topic, Set<conn>>, agents: Map<fingerprint, conn> }
    this._conns = new Set();
    this._buckets = new Map(); // fingerprint -> { tokens, time, rate, burst }
    // Requests delivered and not yet answered or cancelled, so that replies, progress and cancels
    // are only routed for a real request, between its caller and its target.
    this._open = new Map(); // "<network>\n<caller fingerprint>\n<request id>" -> { target, expires }
    this._openCounts = new Map(); // "<network>\n<caller fingerprint>" -> number of open requests
    this._https = null;
    this._listener = null; // the HTTPS server, or with proxyProtocol a TCP server in front of it
    this._proxySources = new WeakMap(); // TCP socket -> client address from its PROXY header
    this._pendingProxy = new Set(); // TCP sockets still sending their PROXY header
    this._wss = null;
    this._heartbeat = null;
    this._onRegistryFileChange = () => this.reloadRegistry();
  }

  async listen() {
    if (this._https) throw new Error('server is already listening');
    this.registry.load();
    const { cert, key, ca, port, host, maxPayload } = this.options;
    // rejectUnauthorized is off so that self-signed client certs get through the handshake.
    // The handshake still proves possession of the private key; authorization is the
    // fingerprint lookup in _onUpgrade.
    const server = https.createServer({ cert, key, ca, requestCert: true, rejectUnauthorized: false });
    if (this.options.web) {
      this.web = new WebAuth({
        dir: this.options.webDir ?? path.dirname(this.registry.file),
        account: this._hostname(),
        sessionTtlMs: this.options.webSessionTtl,
        onSetupToken: (token) => this._announceSetup(token),
      });
    } else {
      server.on('request', (req, res) => {
        res.writeHead(426, { Connection: 'close', 'Content-Type': 'text/plain' });
        res.end('WebSocket upgrade required\n');
      });
    }
    server.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head));
    const listener = this.options.proxyProtocol ? net.createServer((socket) => this._onProxyConnection(socket, server)) : server;
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, host, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    this._https = server;
    this._listener = listener;
    if (this.web) {
      server.on('request', createWebHandler({
        auth: this.web,
        server: this,
        port: this.address().port,
        clientAddress: (req) => this._clientAddress(req.socket),
        onEvent: (event) => this.emit('web', event),
        onError: (err) => this._report(err),
      }));
    }
    this._wss = new WebSocketServer({ noServer: true, maxPayload });
    fs.watchFile(
      this.registry.file,
      { interval: this.options.registryPollInterval, persistent: false },
      this._onRegistryFileChange,
    );
    this._heartbeat = setInterval(() => {
      this._checkHeartbeats();
      this._expireRequests();
      this._expireCertificates();
    }, this.options.heartbeatInterval);
    this._heartbeat.unref();
    this.emit('listening', this.address());
    // On the next turn, so that the setup link is logged after whatever the caller logs once
    // listen() resolves, such as "listening on …".
    if (this.web?.setupToken) setImmediate(() => this.web?.setupToken && this._announceSetup(this.web.setupToken));
    return this.address();
  }

  /** The server's hostname: the first DNS name in its certificate, otherwise its common name. */
  _hostname() {
    const x509 = new crypto.X509Certificate(this.options.cert);
    const dns = (x509.subjectAltName ?? '').split(', ').find((name) => name.startsWith('DNS:'));
    if (dns) return dns.slice(4);
    return /(?:^|\n)CN=([^\n]+)/.exec(x509.subject)?.[1] ?? 'localhost';
  }

  /** Emits 'webSetup' with the one-time link for setting up the web admin. */
  _announceSetup(token) {
    // Behind a proxy (PROXY protocol), browsers reach the server on the proxy's port, usually 443.
    const port = this.options.proxyProtocol ? 443 : this.address().port;
    const url = `https://${this._hostname()}${port === 443 ? '' : `:${port}`}/#setup=${token}`;
    this.emit('webSetup', { token, url });
  }

  address() {
    return this._listener ? this._listener.address() : null;
  }

  async close() {
    const server = this._listener;
    if (!server) return;
    const httpsServer = this._https;
    this._https = null;
    this._listener = null;
    for (const socket of this._pendingProxy) socket.destroy();
    fs.unwatchFile(this.registry.file, this._onRegistryFileChange);
    clearInterval(this._heartbeat);
    const closed = new Promise((resolve) => server.close(() => resolve()));
    // Browsers keep idle HTTP connections open; close them, or close() would wait for them.
    httpsServer.closeIdleConnections();
    await Promise.all(
      [...this._conns].map(
        (conn) =>
          new Promise((resolve) => {
            if (conn.ws.readyState === WebSocket.CLOSED) return resolve();
            conn.ws.once('close', resolve);
            conn.ws.close(P.CloseCode.GOING_AWAY, 'server shutting down');
            setTimeout(() => conn.ws.terminate(), 1000).unref();
          }),
      ),
    );
    this._wss.close();
    await closed;
  }

  /** Re-reads the registry file and disconnects clients that are no longer authorized. */
  reloadRegistry() {
    try {
      this.registry.load();
    } catch (err) {
      this._report(new Error(`registry reload failed, keeping previous contents: ${err.message}`));
      return;
    }
    for (const conn of [...this._conns]) {
      const entry = this.registry.get(conn.id);
      if (!entry || !entry.networks.includes(conn.network)) {
        this._detach(conn);
        conn.ws.close(P.CloseCode.REVOKED, 'revoked');
        continue;
      }
      // Drop subscriptions that the new rules no longer allow.
      const policy = this.registry.policy(conn.id);
      for (const topic of [...conn.topics]) {
        if (!policy.canSubscribe(topic)) this._removeSub(conn, topic);
      }
      if (conn.name !== entry.name) {
        conn.name = entry.name;
        this._announce(conn, 'update');
      }
    }
    for (const fingerprint of this._buckets.keys()) {
      if (!this.registry.get(fingerprint)) this._buckets.delete(fingerprint);
    }
    this.emit('registryReload');
  }

  /** With proxyProtocol: reads the PROXY header, then hands the connection to the HTTPS server. */
  _onProxyConnection(socket, server) {
    const peer = socket.remoteAddress; // gone once the socket is destroyed
    this._pendingProxy.add(socket);
    readProxyHeader(socket, this.options.proxyHeaderTimeout).then(
      (source) => {
        this._pendingProxy.delete(socket);
        if (socket.destroyed) return;
        if (source) this._proxySources.set(socket, source);
        server.emit('connection', socket);
      },
      (err) => {
        this._pendingProxy.delete(socket);
        socket.destroy();
        if (!this._listener) return; // closing
        this._report(new Error(`dropped a connection from ${peer}: ${err.message}. Is the proxy sending the PROXY protocol?`));
      },
    );
  }

  /** The client's address: from the PROXY header when there is one, otherwise the peer's. */
  _clientAddress(tlsSocket) {
    // A TLS socket made from a TCP socket keeps it as _parent.
    const source = tlsSocket._parent && this._proxySources.get(tlsSocket._parent);
    const address = source ? source.address : tlsSocket.remoteAddress;
    // An IPv4 client of a dual-stack server shows as ::ffff:1.2.3.4.
    return address?.startsWith('::ffff:') && net.isIPv4(address.slice(7)) ? address.slice(7) : address;
  }

  _onUpgrade(req, socket, head) {
    socket.on('error', () => {});
    const cert = req.socket.getPeerCertificate();
    if (!cert || !cert.raw) return rejectUpgrade(socket, 401, 'NO_CLIENT_CERT', 'a client certificate is required');
    if (this.options.requireCA && !req.socket.authorized) {
      return rejectUpgrade(socket, 401, 'UNTRUSTED_CERT', 'client certificate is not signed by a trusted CA');
    }
    const fingerprint = P.fingerprintFromDer(cert.raw);
    const entry = this.registry.get(fingerprint);
    if (!entry) return rejectUpgrade(socket, 401, 'UNREGISTERED', `certificate ${fingerprint} is not registered`);
    const validity = P.certValidity(cert.raw);
    const invalid = this.options.checkExpiry && P.checkValidity(validity);
    if (invalid) {
      const when = new Date(invalid === 'CERT_EXPIRED' ? validity.notAfter : validity.notBefore).toISOString();
      const message = invalid === 'CERT_EXPIRED' ? `certificate expired at ${when}` : `certificate is not valid until ${when}`;
      return rejectUpgrade(socket, 401, invalid, message);
    }

    const params = new URL(req.url, 'https://localhost').searchParams;
    // Clients from before protocol versioning send no version; they speak version 1.
    const version = Number(params.get('v') ?? 1);
    if (!P.SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      const supported = P.SUPPORTED_PROTOCOL_VERSIONS.join(', ');
      return rejectUpgrade(socket, 400, 'UNSUPPORTED_PROTOCOL', `protocol version ${params.get('v')} is not supported (supported: ${supported})`);
    }
    let network = params.get('network');
    if (!network) {
      if (entry.networks.length !== 1) {
        return rejectUpgrade(socket, 400, 'NETWORK_REQUIRED', `choose a network: ${entry.networks.join(', ')}`);
      }
      network = entry.networks[0];
    }
    if (!entry.networks.includes(network)) {
      return rejectUpgrade(socket, 403, 'NETWORK_FORBIDDEN', `"${entry.name}" is not a member of network "${network}"`);
    }
    const echo = params.get('echo') === '1';
    const address = this._clientAddress(req.socket);
    this._wss.handleUpgrade(req, socket, head, (ws) => this._onConnection(ws, entry, network, echo, validity.notAfter, address));
  }

  _onConnection(ws, entry, network, echo, certExpiresAt, address) {
    const net = this._network(network);
    const conn = {
      ws,
      id: entry.fingerprint,
      name: entry.name,
      network,
      echo,
      certExpiresAt,
      address,
      connectedAt: Date.now(),
      inbox: P.inboxOf(entry.fingerprint),
      topics: new Set(),
      description: undefined,
      methods: [],
      alive: true,
      detached: false,
      maxBufferedBytes: this.options.maxBufferedBytes,
      // A client that doesn't read what it is sent would make the server buffer without limit.
      overflow: () => {
        this.emit('denied', {
          id: conn.id,
          name: conn.name,
          network,
          code: 'SLOW_CONSUMER',
          message: `"${conn.name}" was disconnected: more than ${this.options.maxBufferedBytes} bytes waiting to be sent`,
        });
        this._detach(conn);
        ws.terminate();
      },
    };
    // The inbox has exactly one subscriber: a newer connection replaces an older one.
    const previous = net.agents.get(conn.id);
    if (previous) {
      this._detach(previous, { announce: false });
      previous.ws.close(P.CloseCode.SUPERSEDED, 'superseded by a newer connection');
    }
    net.agents.set(conn.id, conn);
    this._conns.add(conn);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      try {
        this._onFrame(conn, data, isBinary);
      } catch (err) {
        // A bug must not take down the server or this connection's listener.
        this._report(err);
        sendError(conn, undefined, 'SERVER_ERROR', 'internal error');
      }
    });
    ws.on('error', () => {});
    ws.on('close', (code, reason) => {
      this._detach(conn);
      this.emit('disconnect', { id: conn.id, name: conn.name, network, code, reason: reason.toString() });
    });

    send(conn, { type: 'welcome', protocol: P.PROTOCOL_VERSION, id: conn.id, name: conn.name, network, inbox: conn.inbox });
    this._announce(conn, 'online');
    this.emit('connect', { id: conn.id, name: conn.name, network, certExpiresAt, address });
  }

  _onFrame(conn, data, isBinary) {
    if (conn.detached) return;
    if (isBinary) return sendError(conn, undefined, 'BAD_FRAME', 'binary frames are not supported');
    const { frame, error } = P.parseFrame(data);
    if (error) return sendError(conn, undefined, 'BAD_FRAME', error);
    // `ref` is echoed back, so only short strings are accepted.
    if (frame.ref !== undefined && P.checkId(frame.ref)) return sendError(conn, undefined, 'BAD_FRAME', `ref: ${P.checkId(frame.ref)}`);
    switch (frame.type) {
      case 'sub':
        return this._onSub(conn, frame);
      case 'unsub':
        return this._onUnsub(conn, frame);
      case 'pub':
        return this._onPub(conn, frame);
      case 'advertise':
        return this._onAdvertise(conn, frame);
      case 'agents':
        if (!this._takeToken(conn)) return this._denyRate(conn, frame.ref);
        return send(conn, { type: 'ack', ref: frame.ref, agents: this._listAgents(conn) });
      default:
        return sendError(conn, frame.ref, 'BAD_FRAME', `unknown frame type ${JSON.stringify(frame.type.slice(0, 64))}`);
    }
  }

  _onSub(conn, { ref, topic }) {
    if (topic !== conn.inbox) {
      if (P.isInbox(topic)) return sendError(conn, ref, 'FORBIDDEN', 'cannot subscribe to another agent\'s inbox');
      const error = P.checkTopic(topic);
      if (error) return sendError(conn, ref, 'BAD_TOPIC', error);
      if (!this.registry.policy(conn.id).canSubscribe(topic)) {
        return this._deny(conn, ref, 'FORBIDDEN', `"${conn.name}" may not subscribe to "${topic}"`);
      }
      if (!conn.topics.has(topic) && conn.topics.size >= this.options.maxSubscriptions) {
        return this._deny(conn, ref, 'SUBSCRIPTION_LIMIT', `a connection may subscribe to at most ${this.options.maxSubscriptions} topics`);
      }
      const net = this._network(conn.network);
      let subs = net.topics.get(topic);
      if (!subs) net.topics.set(topic, (subs = new Set()));
      subs.add(conn);
      conn.topics.add(topic);
    }
    send(conn, { type: 'ack', ref });
  }

  _onUnsub(conn, { ref, topic }) {
    this._removeSub(conn, topic);
    send(conn, { type: 'ack', ref });
  }

  /** The client describes itself and its request methods; replaces any earlier advertisement. */
  _onAdvertise(conn, { ref, description, methods }) {
    const error = P.checkAdvertisement({ description, methods });
    if (error) return sendError(conn, ref, 'BAD_FRAME', error);
    // Each advertisement is sent on to every other agent in the network.
    if (!this._takeToken(conn)) return this._denyRate(conn, ref);
    conn.description = description;
    conn.methods = methods.map(({ name, description, input, output }) => ({ name, description, input, output }));
    send(conn, { type: 'ack', ref });
    this._announce(conn, 'update');
  }

  /**
   * Every other registered member of the caller's network, with the methods the caller may call.
   * Admins also see the server agent.
   */
  _listAgents(viewer) {
    const net = this._network(viewer.network);
    const agents = this.registry
      .list()
      .filter((entry) => entry.fingerprint !== viewer.id && entry.networks.includes(viewer.network))
      .map((entry) => {
        const online = net.agents.get(entry.fingerprint);
        return online
          ? this._describeFor(viewer, online, true)
          : { id: entry.fingerprint, name: entry.name, online: false, methods: [] };
      });
    const caller = this.registry.get(viewer.id);
    if (!caller?.admin) return agents;
    const serverAgent = {
      id: this.agent.id,
      name: this.agent.name,
      online: true,
      description: this.agent.description(viewer.network),
      methods: this.agent.methods.filter((m) => this._mayCallAgent(caller, m.name)),
    };
    return [serverAgent, ...agents];
  }

  /** Tells the other agents in the network that `conn` came online, went offline, or changed. */
  _announce(conn, change) {
    const net = this._networks.get(conn.network);
    if (!net) return;
    for (const other of net.agents.values()) {
      if (other === conn) continue;
      send(other, { type: 'presence', change, agent: this._describeFor(other, conn, change !== 'offline') });
    }
  }

  /** What `viewer` gets to see about `conn`: methods it is not allowed to call are left out. */
  _describeFor(viewer, conn, online) {
    const caller = this.registry.get(viewer.id);
    const target = this.registry.get(conn.id);
    const methods = online && caller && target ? conn.methods.filter((m) => this._mayCall(caller, target, m.name)) : [];
    return { id: conn.id, name: conn.name, online, description: conn.description, methods };
  }

  _mayCall(caller, target, method) {
    return (
      this.registry.policy(caller.fingerprint).canCall(target, method) &&
      this.registry.policy(target.fingerprint).accepts(caller)
    );
  }

  _maySend(caller, target) {
    return this.registry.policy(caller.fingerprint).canSend(target) && this.registry.policy(target.fingerprint).accepts(caller);
  }

  /** Token bucket per agent. Returns false when the agent is over its rate limit. */
  _takeToken(conn) {
    const limits = this.registry.get(conn.id)?.limits ?? this.options.rateLimit;
    if (!limits) return true;
    const now = performance.now();
    let bucket = this._buckets.get(conn.id);
    // A changed limit starts a new, full bucket.
    if (!bucket || bucket.rate !== limits.rate || bucket.burst !== limits.burst) {
      bucket = { tokens: limits.burst, time: now, rate: limits.rate, burst: limits.burst };
      this._buckets.set(conn.id, bucket);
    }
    bucket.tokens = Math.min(limits.burst, bucket.tokens + ((now - bucket.time) / 1000) * limits.rate);
    bucket.time = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  _denyRate(conn, ref) {
    this._deny(conn, ref, 'RATE_LIMITED', `"${conn.name}" exceeded its rate limit`);
  }

  /** Refuses a frame for policy reasons (permissions or limits) and reports it as a 'denied' event. */
  _deny(conn, ref, code, message) {
    this.emit('denied', { id: conn.id, name: conn.name, network: conn.network, code, message });
    sendError(conn, ref, code, message);
  }

  _onPub(conn, frame) {
    const h = frame.header;
    if (!h || typeof h !== 'object') return sendError(conn, undefined, 'BAD_FRAME', 'missing header');
    const ref = h.id;
    const idError = P.checkId(h.id);
    if (idError) return sendError(conn, undefined, 'BAD_FRAME', `header.${idError}`);
    const kind = h.kind === undefined ? 'event' : h.kind;
    if (!P.MESSAGE_KINDS.includes(kind)) return sendError(conn, ref, 'BAD_FRAME', `unknown kind "${kind}"`);

    // from, network and timestamp are always stamped here so that clients cannot spoof them.
    const header = {
      id: h.id,
      kind,
      topic: undefined,
      network: conn.network,
      from: { id: conn.id, name: conn.name },
      timestamp: Date.now(),
    };
    const scoped = P.REQUEST_SCOPED_KINDS.includes(kind);
    if (kind === 'request' || (scoped && h.method !== undefined)) {
      const error = P.checkMethod(h.method);
      if (error) return sendError(conn, ref, 'BAD_FRAME', error);
      header.method = h.method;
    }
    if (kind === 'request' && h.timeout !== undefined) {
      const error = P.checkTimeout(h.timeout);
      if (error) return sendError(conn, ref, 'BAD_FRAME', error);
      header.timeout = h.timeout;
    }
    if (scoped) {
      const error = P.checkId(h.requestId);
      if (error) return sendError(conn, ref, 'BAD_FRAME', `requestId: ${error}`);
      header.requestId = h.requestId;
    }
    if (kind === 'reply' && h.error === true) header.error = true;
    const body = frame.body === undefined ? null : frame.body;

    // Replies, progress and cancels belong to a request that has already been checked. They are
    // routed only along that request, and are neither hop- nor rate-limited.
    if (scoped) return this._onScoped(conn, header, h, body);

    // Events and requests start or continue a trace.
    const traceError = P.checkTrace(h);
    if (traceError) return sendError(conn, ref, 'BAD_FRAME', traceError);
    header.traceId = h.traceId ?? h.id;
    if (h.parentId !== undefined) header.parentId = h.parentId;
    header.hops = h.hops ?? 0;
    if (header.hops > this.options.maxHops) {
      return this._deny(conn, ref, 'HOP_LIMIT', `trace ${header.traceId} exceeded ${this.options.maxHops} hops; agents may be in a loop`);
    }
    if (!this._takeToken(conn)) return this._denyRate(conn, ref);

    if (h.to !== undefined) {
      if (h.topic !== undefined) return sendError(conn, ref, 'BAD_FRAME', '"to" and "topic" are mutually exclusive');
      if (typeof h.to === 'string' && this.agent.isTarget(h.to)) return this._onAgentMessage(conn, header, body);
      const unreachable = () =>
        sendError(conn, ref, 'UNREACHABLE', `agent "${h.to}" is not reachable in network "${conn.network}"`);
      const entry = typeof h.to === 'string' ? this.registry.resolve(h.to) : undefined;
      if (!entry || !entry.networks.includes(conn.network)) return unreachable();
      const caller = this.registry.get(conn.id);
      if (kind === 'request' && !this._mayCall(caller, entry, h.method)) {
        return this._deny(conn, ref, 'FORBIDDEN', `"${conn.name}" may not call "${entry.name}:${h.method}"`);
      }
      if (kind === 'event' && !this._maySend(caller, entry)) {
        return this._deny(conn, ref, 'FORBIDDEN', `"${conn.name}" may not message "${entry.name}"`);
      }
      const target = this._networks.get(conn.network)?.agents.get(entry.fingerprint);
      if (!target) return unreachable();
      if (kind === 'request') {
        const error = this._openRequest(conn, target, header);
        if (error) return error();
      }
      header.topic = target.inbox;
      header.to = target.id;
      // The ack is queued before the delivery, so the sender always learns the resolved
      // fingerprint before any reply can arrive.
      send(conn, { type: 'ack', ref, to: target.id });
      send(target, { type: 'msg', header, body });
      return;
    }

    if (kind !== 'event') return sendError(conn, ref, 'BAD_FRAME', `a ${kind} must be addressed to an agent with "to"`);
    const error = P.checkTopic(h.topic);
    if (error) return sendError(conn, ref, 'BAD_TOPIC', error);
    if (!this.registry.policy(conn.id).canPublish(h.topic)) {
      return this._deny(conn, ref, 'FORBIDDEN', `"${conn.name}" may not publish to "${h.topic}"`);
    }
    header.topic = h.topic;
    const subs = this._network(conn.network).topics.get(h.topic);
    if (!subs) return;
    const data = JSON.stringify({ type: 'msg', header, body });
    for (const sub of subs) {
      if (sub !== conn || conn.echo) sendRaw(sub, data);
    }
  }

  /** Records a request on its way to its target. Returns a function that refuses it, if it can't be. */
  _openRequest(conn, target, header) {
    const key = `${conn.network}\n${conn.id}\n${header.id}`;
    if (this._open.has(key)) {
      return () => sendError(conn, header.id, 'BAD_FRAME', `request id ${header.id} is already in use`);
    }
    const countKey = `${conn.network}\n${conn.id}`;
    const count = this._openCounts.get(countKey) ?? 0;
    if (count >= this.options.maxOpenRequests) {
      return () =>
        this._deny(conn, header.id, 'REQUEST_LIMIT', `"${conn.name}" has ${count} requests waiting for a reply`);
    }
    // A request without a timeout stays open for at most an hour.
    const lifetime = (header.timeout ?? 3_600_000) + 5_000;
    this._open.set(key, { target: target.id, countKey, expires: Date.now() + lifetime });
    this._openCounts.set(countKey, count + 1);
    return null;
  }

  _closeRequest(key) {
    const open = this._open.get(key);
    if (!open) return;
    this._open.delete(key);
    const count = this._openCounts.get(open.countKey) - 1;
    if (count > 0) this._openCounts.set(open.countKey, count);
    else this._openCounts.delete(open.countKey);
  }

  _expireRequests() {
    const now = Date.now();
    for (const [key, { expires }] of this._open) if (expires <= now) this._closeRequest(key);
  }

  /**
   * Routes a reply or progress update from a request's target back to its caller, or a cancel
   * from the caller to the target. Anything that doesn't belong to an open request is dropped.
   */
  _onScoped(conn, header, h, body) {
    if (typeof h.to !== 'string') return;
    if (this.agent.isTarget(h.to)) return; // the server agent answers at once; there is nothing to cancel
    const peer = this.registry.resolve(h.to);
    if (!peer || !peer.networks.includes(conn.network)) return;
    const fromCaller = header.kind === 'cancel';
    const [caller, target] = fromCaller ? [conn.id, peer.fingerprint] : [peer.fingerprint, conn.id];
    const key = `${conn.network}\n${caller}\n${h.requestId}`;
    const open = this._open.get(key);
    if (!open || open.target !== target) return;
    if (open.expires <= Date.now() || header.kind !== 'progress') this._closeRequest(key);
    if (open.expires <= Date.now()) return;
    const recipient = this._networks.get(conn.network)?.agents.get(peer.fingerprint);
    if (!recipient) return;
    header.topic = recipient.inbox;
    header.to = recipient.id;
    send(recipient, { type: 'msg', header, body });
  }

  /** A message to the server agent. It only answers requests, and only from admins. */
  _onAgentMessage(conn, header, body) {
    const { kind, id: ref, method } = header;
    // Its requests are answered at once, so there is nothing to cancel.
    if (P.REQUEST_SCOPED_KINDS.includes(kind)) return;
    if (kind !== 'request') return this._deny(conn, ref, 'FORBIDDEN', `"${this.agent.name}" only answers requests`);
    if (!this._mayCallAgent(this.registry.get(conn.id), method)) {
      return this._deny(conn, ref, 'FORBIDDEN', `"${conn.name}" may not call "${this.agent.name}:${method}"`);
    }
    send(conn, { type: 'ack', ref, to: this.agent.id });
    let reply;
    let failed = false;
    try {
      reply = this.agent.call(conn, method, body);
    } catch (err) {
      failed = true;
      if (!(err instanceof AdminError)) this._report(err);
      reply = { code: err.code ?? 'SERVER_ERROR', message: err.message };
      if (err.details !== undefined) reply.details = err.details;
    }
    const replyHeader = {
      id: crypto.randomUUID(),
      kind: 'reply',
      topic: conn.inbox,
      network: conn.network,
      from: { id: this.agent.id, name: this.agent.name },
      timestamp: Date.now(),
      to: conn.id,
      requestId: ref,
      method,
    };
    if (failed) replyHeader.error = true;
    send(conn, { type: 'msg', header: replyHeader, body: reply ?? null });
  }

  _mayCallAgent(caller, method) {
    return caller?.admin === true && this.registry.policy(caller.fingerprint).canCall(this.agent.entry, method);
  }

  _isOnline(network, fingerprint) {
    return this._networks.get(network)?.agents.has(fingerprint) ?? false;
  }

  _network(name) {
    let net = this._networks.get(name);
    if (!net) this._networks.set(name, (net = { topics: new Map(), agents: new Map() }));
    return net;
  }

  _removeSub(conn, topic) {
    if (!conn.topics.delete(topic)) return;
    const net = this._networks.get(conn.network);
    const subs = net?.topics.get(topic);
    if (!subs) return;
    subs.delete(conn);
    if (subs.size === 0) net.topics.delete(topic);
  }

  /** Removes a connection from all routing tables. `announce: false` when a newer connection replaces it. */
  _detach(conn, { announce = true } = {}) {
    if (conn.detached) return;
    conn.detached = true;
    for (const topic of [...conn.topics]) this._removeSub(conn, topic);
    const net = this._networks.get(conn.network);
    if (net && net.agents.get(conn.id) === conn) {
      net.agents.delete(conn.id);
      if (announce) this._announce(conn, 'offline');
    }
    if (net && net.agents.size === 0 && net.topics.size === 0) this._networks.delete(conn.network);
    this._conns.delete(conn);
  }

  /** Closes connections whose certificate has expired since they connected. */
  _expireCertificates() {
    if (!this.options.checkExpiry) return;
    const now = Date.now();
    for (const conn of [...this._conns]) {
      if (now <= conn.certExpiresAt) continue;
      const message = `the certificate of "${conn.name}" expired at ${new Date(conn.certExpiresAt).toISOString()}`;
      this.emit('denied', { id: conn.id, name: conn.name, network: conn.network, code: 'CERT_EXPIRED', message });
      this._detach(conn);
      conn.ws.close(P.CloseCode.EXPIRED, 'certificate expired');
    }
  }

  _checkHeartbeats() {
    for (const conn of this._conns) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
    }
  }

  _report(err) {
    if (this.listenerCount('error') > 0) this.emit('error', err);
    else process.emitWarning(err);
  }
}

function send(conn, frame) {
  sendRaw(conn, JSON.stringify(frame));
}

function sendRaw(conn, data) {
  if (conn.ws.readyState !== WebSocket.OPEN) return;
  if (conn.ws.bufferedAmount + data.length > conn.maxBufferedBytes) return conn.overflow();
  conn.ws.send(data);
}

function sendError(conn, ref, code, message) {
  send(conn, { type: 'error', ref, code, message });
}

function rejectUpgrade(socket, status, code, message) {
  const body = JSON.stringify({ code, message });
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body,
  );
}

module.exports = { PubsubServer };
