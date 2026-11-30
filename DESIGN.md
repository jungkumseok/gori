# gori: design

This document records the design of the library, including the decisions made while planning it.
For usage, see [README.md](README.md).

## Decisions

| Topic | Decision |
|---|---|
| Transport | WebSockets over TLS (`wss://`), JSON text frames, using the `ws` package |
| Authentication | Mutual TLS. A client's identity is the SHA-256 fingerprint of its certificate (DER), pinned in a registry file |
| Registration | Through the CLI on the server host, or over the network by admins, who call the built-in server agent `gori`. The admin privilege itself is granted offline only. The registry is a plaintext JSON file that the server hot-reloads |
| Networks | Each connection is bound to exactly one network. Topics, inboxes and direct messages never cross networks |
| Roles | No routing by role. Groups in the registry are labels that permission rules can refer to |
| Permissions | Allowlists per agent and per group in the registry (`publish`, `subscribe`, `call`, `send`, `from`), enforced by the server. Unrestricted unless a rule is defined |
| Runaway protection | Events and requests carry `traceId`/`parentId`/`hops`. The server drops anything deeper than `maxHops`, and applies a per-agent token-bucket rate limit |
| Context propagation | The client tracks the message being handled with `AsyncLocalStorage`. Nested calls continue its trace and inherit its cancellation signal and deadline |
| Names | Every client has a registry-unique name. Agents are addressed by name or by fingerprint |
| Inbox | `_inbox.<fingerprint>`. The server subscribes the connection to it automatically, and only the owner can subscribe |
| RPC | `request(target, method, body)` sends to one agent's inbox. `handle(method, [spec], fn)` registers the handler, and its return value is the reply |
| Discovery | Clients advertise a description and their methods (with JSON Schemas) to the server. `agents()` queries the directory, and `presence` events push changes |
| Validation | Request bodies are checked against the method's `input` schema on the responder, before the handler runs. A built-in validator covers a JSON Schema subset, and a full one can be plugged in |
| Long-running work | Handlers can send `progress` messages. Callers cancel with `cancel` messages, and the caller's timeout reaches the handler as a deadline |
| Topics | Exact match only, no wildcards. Topics starting with `_` are reserved |
| Echo | A client doesn't receive its own publications unless it sets `echo: true` |
| Module format | CommonJS, with a hand-written `index.d.ts` that `npm run typecheck` checks. The exports are a plain object literal, so ESM named imports work too |
| Protocol version | The client sends `?v=1`; the server refuses versions it doesn't speak and confirms the version in `welcome` |

## Authentication

- The server listens with `requestCert: true, rejectUnauthorized: false`. Self-signed client certs
  have to pass the TLS handshake, so the server can't reject unknown issuers there. The handshake
  still proves that the client holds the private key.
- Authorization happens at the WebSocket upgrade. The server computes the fingerprint of the peer
  cert and looks it up in the registry. A failed check returns an HTTP error with a JSON body
  `{code, message}`, and the connection never becomes a WebSocket:
  - `401 NO_CLIENT_CERT`: the client presented no certificate.
  - `401 UNREGISTERED`: the fingerprint isn't in the registry.
  - `401 UNTRUSTED_CERT`: with `requireCA`, the cert doesn't chain to `ca`.
  - `401 CERT_EXPIRED`, `401 CERT_NOT_YET_VALID`: the cert is outside its validity period (with
    `checkExpiry`, the default; 5 minutes of tolerance for a cert that starts in the future).
  - `400 NETWORK_REQUIRED`: the client is in several networks and didn't choose one.
  - `403 NETWORK_FORBIDDEN`: the client isn't a member of the requested network.
- The client verifies the server either through `ca` (normal chain and hostname verification), or by
  pinning the server cert with `serverFingerprint`. With a pin, the client checks the fingerprint at
  `upgrade`, before it sends or processes any frame.
- **Certificate expiry.** Pinning a fingerprint skips the TLS validity check, so gori checks the
  dates itself:
  - **The server** reads `notBefore`/`notAfter` at the upgrade. It closes connections whose
    certificate has expired at each heartbeat, with close code `4001`, which is final for the
    client. A per-connection timer would overflow `setTimeout` for certificates that last longer
    than 24.8 days.
  - **The client**, with a pin, checks the server certificate's dates the same way.
  - **The admin agent** refuses expired certificates.
  - **With `requireCA`**, OpenSSL already checks the dates during the handshake.
- **Encryption scope:** encryption is per hop, agent to server. The server sees every message in
  the clear, because it routes on headers and checks permissions. There is no end-to-end
  encryption between agents.
- **TLS termination:** because identity comes from the TLS session, the server must terminate TLS
  itself, and proxies must pass connections through at the TCP level (such as nginx `stream`). A
  proxy that terminates TLS would have to forward the client certificate in a header to a gori
  server listening on plain HTTP, which would then have to trust only that proxy. That mode isn't
  implemented.

## Registry

```json
{
  "version": 1,
  "groups": {
    "workers": { "allow": { "publish": ["status.*"] } }
  },
  "clients": {
    "<sha256 hex>": {
      "name": "writer",
      "networks": ["research", "ops"],
      "registeredAt": "…",
      "groups": ["workers"],
      "allow": { "call": ["planner:*"], "from": ["@leads"] },
      "limits": { "rate": 5, "burst": 20 },
      "admin": true,
      "registeredBy": "<sha256 hex>"
    }
  }
}
```

`groups`, `allow`, `limits`, `admin`, `registeredBy` and the top-level `retired` are optional, so
files from before they existed still load. `registeredBy` records the admin that registered an
agent over the network. `retired` maps the names of removed clients to their last certificate
(see the name guard below). The name `gori` is reserved for the server agent, in any case.

- **Writers.** The CLI and the server (for admin requests) both read, change and write the file.
  They do it under a lock file, `<registry>.lock`, created with `O_EXCL`, so neither overwrites
  the other's change. The CLI waits up to 5 s for the lock. The server waits only 250 ms, because
  waiting blocks its event loop, and then answers `REGISTRY_BUSY`. A lock older than 10 s is left
  over from a crash and is taken over.
- **Writes.** A write goes to a temp file with a random name, opened with `O_EXCL` so it can't be a
  planted file or symlink. The temp file is fsynced and then renamed over the registry. A new file
  gets mode 0600, and an existing file keeps its mode.
- The server polls the file with
  `fs.watchFile`, reloads it on change, and also reloads on `SIGHUP` when run through `gori serve`.
  If a reload fails to parse, the server keeps the previous contents.
- After a reload, the server closes the connections of clients that were removed, or that are no
  longer members of their network, with code `4003 revoked`. Those clients don't reconnect. It also
  drops subscriptions that the new rules no longer allow.

## Permissions

- Rules are allowlists of patterns, where `*` matches any run of characters:
  - `publish` and `subscribe` match topics.
  - `send` and `from` match agents, by name or as `@group`.
  - `call` matches `<agent>:<method>`. A bare agent pattern means any method.
- The effective rule of a kind is the union of the agent's own patterns and its groups' patterns.
  If none of them define the kind, it is unrestricted. This is default-allow, so existing
  deployments keep working, and an agent is locked down one kind at a time.
- An addressed message needs the caller's rule and the target's `from` rule to agree: `call` for
  requests, `send` for direct events.
- The server checks permissions after resolving the target in the registry, and before checking
  whether the target is online. A forbidden call is therefore refused with `FORBIDDEN` whether or
  not the target happens to be connected.
- Replies, progress and cancels aren't checked against the rules, because they belong to a request
  that was already allowed. The server routes them only along that request:
  - **Tracking.** When it delivers a request, it records `(network, caller, request id) → target`.
  - **Routing.** Replies and progress are routed only from that target to that caller, and cancels
    only from the caller to the target. A reply or cancel closes the record, and anything that
    matches no open record is dropped.
  - **Expiry.** A record expires 5 s after the request's timeout, or after an hour if it had none.
  - **Clients.** They still check the sender of replies themselves.
- Rules are per agent, not per network. Topics stay separate per network as before.
- `agents()` and presence events filter each agent's methods to those the viewer may call.
- Compiled policies are cached per fingerprint and rebuilt on every registry change.

## Network management (the server agent)

Admins can manage their network without access to the server host. The server presents a built-in
agent, `gori`, in every network, and admins call its methods like any other agent's:

```js
await admin.request('gori', 'register', { name: 'helper', cert: pem });
```

- **Who may call it.** Agents with `admin: true` in the registry. It is set with
  `gori register --admin` or `gori admin grant`, offline only. Call rules can narrow an admin to some
  methods, such as `gori:list` and `gori:show`. Other agents get `FORBIDDEN`, and only admins see
  `gori` in `agents()`, listed first.
- **Methods.** `register`, `unregister`, `list`, `show`, `group.join`, `group.leave`, `allow`,
  `disallow` and `limit`. They mirror the CLI, are advertised with JSON Schemas, and are validated
  on the server.
- **Routing.** A request to `gori` (by name or by the server certificate's fingerprint) goes through
  the usual checks first: trace, hop limit, rate limit. The server then acks with its own
  fingerprint and answers with a reply from that fingerprint, so clients need no special handling.
  It answers synchronously, so there is nothing to cancel; cancels sent to it are dropped. Events
  sent to it are refused.
- **Applying a change.** Each request loads a fresh copy of the registry file, applies the change
  there and checks it, then saves the file and reloads it right away. Revocations and pruned
  subscriptions take effect immediately, and the server emits `registryChange`. A request that
  fails any check changes nothing, even if it covered several agents.

### Guards

An admin supplies the certificates of the agents it registers, so it may hold their keys. Whatever
such an agent can do, the admin can do too. The guards keep an admin from gaining power through the
agents it manages:

- **Scope.** An admin only sees and changes agents in the network of its connection. Rules, groups
  and limits apply in every network an agent is in, so it may only change them for agents that are
  in no other network. `unregister` removes an agent from this network only, and deletes it from the
  registry if that was its last network. An agent from another network can only be added to this one
  offline: its rules would come along, and a second network makes its connections need a
  `network` option.
- **Admins.** Admins, the caller included, can only be changed offline. They can't be registered,
  unregistered, edited or added to a network over the network.
- **Cap on actions.** After any change, the agent's effective `publish`, `subscribe`, `call` and
  `send` rules must not allow anything that neither the admin nor the agent itself could do before.
  New agents have no "before", so they are capped at the admin. When no rules are given, a new
  agent gets a copy of the admin's effective rules for those four kinds, which then become its own
  rules. It may only join groups the admin is in.
- **`from` only narrows.** An existing agent's effective `from` rule may only narrow, whether
  through `allow`, `disallow` or a group change. Loosening it would let the admin reach an agent
  that may have more rights than the admin, and use it as a stand-in. A new agent's `from` rule is
  free, since the admin controls that agent anyway.
- **Cap on reach.** No other agent's `from` rule may newly accept the changed agent unless it also
  accepts the admin. Without this, an admin could register an agent named to match a
  `from: ["planner*"]` rule that excludes the admin itself.
- **Cap on rate.** The agent's effective rate limit may not exceed the higher of the admin's and its
  own previous one. New agents get a copy of the admin's limit.
- **Covering patterns.** A pattern `p` counts as allowed by a cap pattern `c` if the glob `c`
  matches the text of `p`, with `p`'s `*` taken literally. This is sound, because a literal
  character of `c` can never match a `*` in `p`, so each wildcard of `p` falls inside a wildcard of
  `c`. A group pattern `@g` is only covered by `*` or `@g`. The check is conservative: a pattern that
  only several cap patterns cover between them is refused.

- **Names.** Removing a client retires its name for its certificate, and so does renaming it
  offline. Over the network, a retired name can only be given back to the same certificate.
  Otherwise an admin could unregister an agent and take over its name, and everyone who addresses
  that name would reach the admin's key. Registering offline reuses the name and clears the record.

Known limits:
- **Caps are per change.** They compare against what the admin and the agent could do at the time
  of the change. Loosening an admin's own rules offline later doesn't loosen agents it already
  registered, and tightening it doesn't tighten them.

## Runaway protection

- **Trace fields.** An event or request sent while a handler is running gets the handler's
  `traceId`, `parentId` = the id of the message being handled, and `hops` = that message's hops + 1.
  A message sent outside any handler starts a trace: `traceId` = its own id, `hops` = 0. The
  server fills in the same defaults for clients that send no trace fields.
- **Context.** The running handler's context lives in a module-level `AsyncLocalStorage`. That
  makes propagation work from any depth of user code, and across clients in one process.
- **Inherited signal and deadline.** Nested requests also inherit the handler's `signal` (when the
  outer request is cancelled, the nested ones are cancelled too) and its deadline (a nested timeout
  is capped at the time remaining).
- **Hop limit.** The server refuses events and requests with `hops > maxHops` (default 8). The error
  code is `HOP_LIMIT`, and the server emits a `denied` event.
- **Rate limit.** A token bucket per agent fingerprint, shared across that agent's networks and
  connections, so reconnecting doesn't reset it. It covers events, requests, advertisements (each is
  fanned out to every agent in the network) and `agents` queries. Subscribe frames aren't counted
  (a reconnect resends them all); subscriptions are capped instead. Defaults come
  from the server's `rateLimit` option (50/s, burst 100), and the registry's `limits` override them.
  Over-limit messages are refused with `RATE_LIMITED`. When an agent's limit changes, its bucket
  starts over, full, under the new limit.
- **Limits of the hop count.** Clients report the hop count themselves. A malicious client could
  reset it, so the hop limit only protects against accidental loops between cooperating agents. The
  rate limit applies regardless.

## Server state

```
networks: Map<network, {
  topics: Map<topic, Set<conn>>,     // regular subscriptions
  agents: Map<fingerprint, conn>,    // inbox subscriptions (exactly one connection per agent)
}>
```

If the same cert connects to the same network again, the new connection replaces the old one. The
old one is closed with `4000 superseded` and doesn't reconnect.

## Message format

```js
{
  header: {
    id,          // message id, generated by the client
    kind,        // 'event' | 'request' | 'reply' | 'progress' | 'cancel'
    topic,       // the topic, or the recipient's inbox for addressed messages
    network,     // stamped by the server
    from: { id, name }, // stamped by the server
    timestamp,   // stamped by the server
    to,          // recipient fingerprint (addressed messages)
    method,      // request; also echoed on reply, progress and cancel
    timeout,     // request: the caller's timeout in ms
    requestId,   // reply, progress, cancel: the id of the request they belong to
    error,       // reply: true when the handler failed; the body is then { code, message, details? }
    traceId,     // event, request: id of the message that started the chain
    parentId,    // event, request: id of the message being handled when this one was sent
    hops,        // event, request: depth in the trace (0 for a root)
  },
  body,          // any JSON
}
```

Subscription handlers receive `(body, header)`. Request handlers receive `(body, ctx)`, where
`ctx.header` is the header.

## Wire protocol

The complete specification is [docs/PROTOCOL.md](docs/PROTOCOL.md). This section summarizes it.

**Versioning.** This is version 1.
- **Connecting:** the client asks for a version with the `v` query parameter on the WebSocket URL.
- **Refusal:** the server answers a version it doesn't speak with `400 UNSUPPORTED_PROTOCOL`,
  listing the versions it does.
- **Confirmation:** the `welcome` frame carries `protocol`, and a client refuses a welcome for a
  version other than its own.
- **No version:** a missing `v` means version 1, which is what clients from before versioning
  speak.
- **Changes:** any change that an older peer would misread needs a new version number. A server can
  support several versions at once.

Client → server:

| Frame | Meaning |
|---|---|
| `{type:'sub', ref, topic}` | Subscribe. The server answers with `ack` or `error`. |
| `{type:'unsub', ref, topic}` | Unsubscribe. The server answers with `ack`. |
| `{type:'pub', header:{id, kind:'event', topic}, body}` | Publish to a topic. Fire-and-forget. |
| `{type:'pub', header:{id, kind, to, method?, timeout?, requestId?, error?}, body}` | Addressed message. `to` is a name or fingerprint. The server answers with `{type:'ack', ref:id, to:<fingerprint>}` or `{type:'error', ref:id, code:'UNREACHABLE'}`. |
| `{type:'advertise', ref, description?, methods:[{name, description?, input?, output?}]}` | Replaces the client's advertisement. Answered with `ack`. |
| `{type:'agents', ref}` | Directory query. Answered with `{type:'ack', ref, agents:[…]}`. |

Server → client:

| Frame | Meaning |
|---|---|
| `{type:'welcome', protocol, id, name, network, inbox}` | Always the first frame. `protocol` is the version in use. |
| `{type:'ack', ref, to?}` | Success. |
| `{type:'error', ref?, code, message}` | Failure. Codes: `BAD_FRAME`, `BAD_TOPIC`, `FORBIDDEN`, `UNREACHABLE`, `RATE_LIMITED`, `HOP_LIMIT`, `SUBSCRIPTION_LIMIT`, `REQUEST_LIMIT`, `SERVER_ERROR`. |
| `{type:'msg', header, body}` | A message delivery. |
| `{type:'presence', change, agent}` | Another agent in the network came `online`, went `offline`, or sent an `update` (new advertisement or name). |

## Discovery

- A client sends `advertise` right after each welcome (if it has a description or any handlers), and
  again whenever `handle()` adds or removes a method. Changes made in the same tick are coalesced
  into one frame. The server keeps the advertisement on the connection, so it disappears when the
  agent goes offline.
- `agents()` returns every registered member of the caller's network except the caller itself:
  `{id, name, online, description, methods}`. The server has no advertisement for offline members,
  so they are listed with `online: false` and no methods.
- Presence is broadcast to the other online agents in the network. A newer connection that
  supersedes an older one produces `online` without a preceding `offline`.

## RPC

1. The caller publishes `kind:'request'` with `to`, `method` and `timeout`. The request's message id
   doubles as the request id.
2. If the target is unknown, offline, or in another network, the server answers
   `error UNREACHABLE` right away, and `request()` rejects without waiting for a timeout.
3. Otherwise, the server sends an `ack` carrying the target's resolved fingerprint, then delivers
   the request. The ack is queued on the caller's socket before any reply can exist, so the caller
   always knows who is allowed to answer. A reply from any other agent is ignored.
4. On the responder, the body is checked against the method's `input` schema, if it has one. A
   mismatch is answered with `INVALID_INPUT` and the errors in `details`. If no handler is
   registered for the method, the answer is `METHOD_NOT_FOUND`.
5. The handler runs as `handler(body, ctx)`. Calls to `ctx.progress(chunk)` go back as
   `kind:'progress'`. The return value goes back as `kind:'reply'`. A thrown error goes back as
   `error:true` with the body `{code, message, details?}`. Progress and replies from any agent other
   than the target are ignored, in the same way as in step 3.
6. The caller resolves with the reply body, or rejects with `RemoteError`, `TimeoutError`, an
   `AbortError` (from `signal`), or `ConnectionClosedError`.

### Cancellation and deadlines

- When the caller stops waiting, it sends `kind:'cancel'` with the `requestId`. That happens on
  timeout, when its `signal` aborts, when a `stream()` loop exits early, and on `close()`.
- The responder keys in-flight requests by `"<caller fingerprint> <request id>"`. A cancel only
  matches when it comes from the original caller, so no other agent can cancel someone else's
  request.
- The responder also starts a local timer from `header.timeout`, which becomes `ctx.deadline`. The
  timer covers the case where the cancel never arrives. It uses a relative timeout instead of an
  absolute time, so clock skew between hosts doesn't matter.
- When `ctx.signal` aborts, the reply and any further progress are dropped. `signal.reason` is a
  `CancelledError`, or a `TimeoutError` if the deadline passed. If the responder's own client shuts
  down, the reason is `ConnectionClosedError`.

## Reconnection

After the first successful `connect()`, a dropped connection is retried with exponential backoff and
jitter (initial delay 250 ms, maximum 30 s). On each welcome, the client re-sends its topic
subscriptions.

- Pending requests keep waiting until their own timeout.
- `publish`, `send` and `request` throw `NotConnectedError` while the client is disconnected.
  Nothing is buffered.
- Close codes 4000, 4001 and 4003, or an `AuthError` during a reconnect attempt, end the client for good
  (it emits `close`).

## Resource limits

An authenticated client can be buggy or hostile, so nothing it sends may crash the server or grow
its memory without bound:

- **Parsing.** Frames are parsed and then checked iteratively for nesting deeper than 128 levels
  before anything else happens. V8's `JSON.parse` accepts very deep input, but serializing it again
  (for an ack that echoes `ref`, or a fan-out) overflows the stack. `ref` must be a string of at
  most 128 characters. The frame handler is wrapped so that a bug answers `SERVER_ERROR` instead of
  becoming an uncaught exception. The client does the same with what the server sends.
- **Slow consumers.** Before each send, the server checks the connection's `bufferedAmount`. Beyond
  `maxBufferedBytes` (16 MiB) it terminates the connection and emits `denied` with
  `SLOW_CONSUMER`. The client sees a dropped connection and reconnects.
- **Caps.**
  - `maxSubscriptions`: 1000 topics per connection, refused with `SUBSCRIPTION_LIMIT`.
  - `maxOpenRequests`: 1000 waiting requests per agent and network, refused with `REQUEST_LIMIT`.
  - Advertisements: at most 256 KiB of JSON.
  - Permission rules: at most 256 patterns.
- **Globs.** Permission patterns are matched without regular expressions. The literal parts
  between the stars are found in order with `indexOf`, so the time grows linearly in practice and
  no pattern can cause catastrophic backtracking. Admins can set patterns over the network, so
  this matters.
- **Schemas.** `compileSchema` compiles every `pattern` once and throws for an invalid one, so a bad
  schema fails in `handle()` rather than when a peer's request arrives. A validator that throws
  anyway is answered as `INVALID_INPUT`.

## Possible next steps

- **Load and soak testing.** Not done yet; see the limitation in [Capacity](docs/operations.md#capacity).
  Wanted:
  - benchmarks for throughput and latency of events and requests, as agents and subscribers
    increase;
  - a soak test of memory and file handles over days of uptime;
  - a test of hundreds of agents reconnecting at once after a restart;
  - registry operations (reload, `agents()`, admin checks) with thousands of agents, which scan
    the whole registry today.

  The results should set the documented defaults and limits.
- Metrics (connections, message rates, denials, buffered bytes) and a health endpoint.
- Clients in more languages, built from [the protocol specification](docs/PROTOCOL.md). A Python client
  exists in [python/](https://github.com/jungkumseok/gori/tree/HEAD/python).
- Wildcard subscriptions (`tasks.*`).
- Routing by group, such as "any available member of @summarizers" (work queues).
- Per-network permission rules.
