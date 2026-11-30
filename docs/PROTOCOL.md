# gori wire protocol, version 1

This document specifies how gori clients and servers talk to each other. It is meant for writing a
client in another language, or a compatible server, without reading the JavaScript source. To use
the JavaScript library, read the [API reference](API.md) instead.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as described in
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). The reference implementation is
`src/server.js` and `src/client.js` in this repository, and a second client, in Python, is
`python/src/gori/client.py`. Where they disagree with this document, one of them has a bug; please
report it.

## Contents

1. [Overview](#1-overview)
2. [Transport](#2-transport)
3. [Identities and addresses](#3-identities-and-addresses)
4. [Connecting](#4-connecting)
5. [Frames](#5-frames)
6. [Messages](#6-messages)
7. [Events and direct messages](#7-events-and-direct-messages)
8. [Requests](#8-requests)
9. [Tracing and loop protection](#9-tracing-and-loop-protection)
10. [Discovery](#10-discovery)
11. [The server agent](#11-the-server-agent)
12. [Permissions and rate limits](#12-permissions-and-rate-limits)
13. [Error codes](#13-error-codes)
14. [Closing and reconnecting](#14-closing-and-reconnecting)
15. [Delivery guarantees](#15-delivery-guarantees)
16. [Limits](#16-limits)
17. [Versioning](#17-versioning)
18. [Writing a client](#18-writing-a-client)
19. [Example session](#19-example-session)

## 1. Overview

- **One server, many agents.** Agents connect to a server over WebSockets on top of mutual TLS.
  The server routes every message; agents never connect to each other.
- **Identity is a certificate.** An agent is identified by the SHA-256 fingerprint of its TLS
  client certificate, which must be listed in the server's registry. The registry also gives each
  agent a unique name, its networks, and its permission rules.
- **Networks.** Each connection belongs to exactly one network. Nothing crosses networks.
- **Frames.** Each WebSocket text message is one JSON object, called a frame. Clients send
  frames to subscribe, publish and query the directory. The server sends deliveries,
  acknowledgements, errors and presence updates.
- **Messages.** A `pub` frame carries a message: a header and a body. Messages are events (to a
  topic, or directly to one agent), or belong to a request: the request itself, its progress
  updates, its reply, and its cancellation.

## 2. Transport

### TLS

- The server MUST request a client certificate, and MUST NOT require it to chain to a CA unless it
  is configured to. Self-signed client certificates are normal. The TLS handshake proves that the
  client holds the certificate's private key; the registry lookup at the WebSocket upgrade decides
  whether it may connect.
- A client MUST present its certificate.
- A client MUST verify the server, in one of two ways:
  - **A CA:** ordinary certificate chain and hostname verification against a trusted CA, or
    against the server's self-signed certificate used as the CA.
  - **A pin:** compare the SHA-256 fingerprint of the server's certificate (DER) with a configured
    value. Chain verification is skipped, so the client MUST then check the certificate's validity
    dates itself, and SHOULD do so before sending any frame. The reference client refuses with
    `SERVER_FINGERPRINT_MISMATCH`, `SERVER_CERT_EXPIRED` or `SERVER_CERT_NOT_YET_VALID`.
- Encryption is per hop. The server sees every message in the clear.
- TLS MUST end at the gori server itself, because identity comes from the TLS session. A proxy in
  between MUST pass the TCP stream through without decrypting it.

### WebSocket

- The WebSocket protocol is [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455), over the TLS
  connection (`wss://`).
- The server ignores the URL path. Clients SHOULD use `/`. Query parameters are described in
  [Connecting](#4-connecting).
- An HTTPS request that isn't a WebSocket upgrade is answered with `426 Upgrade Required`. This
  can serve as a liveness check.
- Frames MUST be sent as WebSocket text messages containing UTF-8 JSON. The server answers binary
  messages with a `BAD_FRAME` error.
- A WebSocket message is at most 1 MiB by default, in both directions (the server's `maxPayload`).
  A peer that receives a larger one closes the connection with code `1009`.

### Heartbeat

The server sends a WebSocket ping every 30 seconds by default. A connection that hasn't answered
the previous ping with a pong by the time the next ping is due is terminated. RFC 6455 requires
the pong, and most WebSocket libraries send it automatically. Clients MAY send pings of their own.

## 3. Identities and addresses

| Concept | Format |
|---|---|
| **Fingerprint** (agent id) | The SHA-256 hash of the certificate in DER form, as 64 lowercase hexadecimal characters. Wherever an agent is addressed, uppercase and colon-separated forms (`AB:CD:…`) are accepted too. |
| **Name** | 1 to 64 characters of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, unique across the registry. A name never looks like a fingerprint. `gori` is reserved for the server agent, in any case. |
| **Network** | A non-empty string of at most 128 characters. |
| **Inbox** | `_inbox.<fingerprint>`, the topic on which an agent receives everything addressed to it. The server subscribes each connection to its own inbox. |
| **Topic** | A non-empty string of at most 256 characters, matched exactly and case-sensitively. Topics starting with `_` are reserved. |
| **Method** | A non-empty string of at most 128 characters. |
| **Id** | Message ids, `ref`s, `requestId`, `traceId` and `parentId`: non-empty strings of at most 128 characters. UUIDs are a good choice. |

Agents are addressed by name or by fingerprint. Names can change in the registry while a
fingerprint stays the same, so a client SHOULD remember the fingerprints of the agents it talks
to.

## 4. Connecting

### The upgrade request

The client opens `wss://<host>:<port>/` with these query parameters:

| Parameter | Required | Meaning |
|---|---|---|
| `v` | SHOULD be sent | The protocol version: `1`. A missing `v` means version 1. |
| `network` | When the certificate is registered in more than one network | The network to join. |
| `echo` | No | `1` to also receive your own topic events. |

The server checks the upgrade request in this order. The first failure ends the request with an
HTTP error response, a `Content-Type: application/json` body of the form `{"code", "message"}`,
and `Connection: close`. The connection never becomes a WebSocket.

| Status | `code` | Cause |
|---|---|---|
| 401 | `NO_CLIENT_CERT` | The client presented no certificate. |
| 401 | `UNTRUSTED_CERT` | The server requires a CA, and the certificate doesn't chain to it. |
| 401 | `UNREGISTERED` | The fingerprint isn't in the registry. The message includes it. |
| 401 | `CERT_EXPIRED`, `CERT_NOT_YET_VALID` | The certificate is outside its validity period. The server allows 5 minutes for a certificate that starts in the future. |
| 400 | `UNSUPPORTED_PROTOCOL` | The server doesn't speak version `v`. The message lists the versions it does. |
| 400 | `NETWORK_REQUIRED` | No `network` was given, and the certificate is in several networks. The message lists them. |
| 403 | `NETWORK_FORBIDDEN` | The certificate isn't registered in the requested network. |

A client SHOULD report the `code` and `message` to its user, and SHOULD NOT retry automatically
after any of these, since retrying won't help until someone changes the registry or a
certificate.

### The welcome frame

Once the upgrade succeeds, the server's first frame is always `welcome`:

```json
{"type": "welcome", "protocol": 1, "id": "<own fingerprint>", "name": "alice", "network": "demo", "inbox": "_inbox.<own fingerprint>"}
```

- A client MUST check `protocol`. If it isn't the version the client asked for, the client MUST
  close the connection.
- A client SHOULD wait for the welcome before sending frames.
- The welcome is followed by presence updates and deliveries as they happen. There is no further
  handshake.

### After the welcome

- **Subscriptions** are per connection. After every welcome, including after a reconnect, the
  client MUST send a `sub` frame for each topic it wants. The inbox subscription is automatic.
- **Advertisement.** A client that describes itself or answers requests SHOULD send `advertise`
  after every welcome. The server forgets advertisements when a connection closes.

### One connection per agent and network

If a certificate connects to a network it is already connected to, the new connection replaces
the old one. The old one is closed with code `4000` and MUST NOT reconnect: usually two copies of
the same agent are running. The same certificate MAY be connected to several networks at once,
with one connection each.

## 5. Frames

### Rules for every frame

- A frame is a JSON object with a string `type`.
- A frame MUST NOT nest deeper than 128 levels of objects and arrays, counting the frame itself.
- `ref`, where a frame has one, is an [id](#3-identities-and-addresses) chosen by the client. The
  server copies it into the `ack` or `error` frame that answers it. `ref`s SHOULD be unique among
  the client's unanswered frames.
- The server ignores fields it doesn't know.
- A client MUST ignore frame types and fields it doesn't know.

The server answers a frame it can't parse, or one that breaks these rules, with an `error` frame
with the code `BAD_FRAME`, and keeps the connection open. That error carries the frame's `ref` if
the server could read it.

### Client to server

#### `sub`: subscribe to a topic

```json
{"type": "sub", "ref": "r1", "topic": "tasks.status"}
```

- **Answer:** `{"type": "ack", "ref": "r1"}`.
- **Errors:** `BAD_TOPIC` (invalid or reserved topic), `FORBIDDEN` (the agent's `subscribe` rule
  refuses it, or the topic is another agent's inbox), `SUBSCRIPTION_LIMIT`.
- Subscribing to a topic the connection already has, or to its own inbox, is acknowledged and
  changes nothing.
- If the registry's rules change so that the agent may no longer subscribe to a topic, the server
  drops the subscription without telling the client.

#### `unsub`: unsubscribe

```json
{"type": "unsub", "ref": "r2", "topic": "tasks.status"}
```

Always answered with `ack`, even for a topic the connection wasn't subscribed to.

#### `pub`: send a message

```json
{"type": "pub", "header": {"id": "m1", "kind": "event", "topic": "tasks.status"}, "body": {"state": "started"}}
```

- `header` is required. Its `id` plays the role of `ref`: the answer to a `pub` frame, if there
  is one, carries `"ref": header.id`. The frame's own `ref` is not used, though if present it must
  still be a valid id.
- `body` is any JSON value. A missing body is delivered as `null`.
- What the header may contain, and what the server answers, depends on the message kind; see
  [Messages](#6-messages).

#### `advertise`: describe yourself

```json
{"type": "advertise", "ref": "r3", "description": "Writes short notes",
 "methods": [{"name": "draft", "description": "Write a note", "input": {"type": "object"}, "output": {"type": "object"}}]}
```

- Replaces the connection's previous advertisement.
- `description` is optional: a string of at most 4,096 characters.
- `methods` is required, and may be empty. Each method has a `name`, an optional `description` of
  at most 4,096 characters, and optional `input` and `output` JSON Schemas (objects or booleans).
  Names MUST be unique. The server keeps only these four fields.
- At most 512 methods, and at most 256 KiB as JSON in total.
- **Answer:** `ack`. Then the server sends a presence `update` to the other agents in the network.
- **Errors:** `BAD_FRAME` (the advertisement is invalid; the message says why), `RATE_LIMITED`.

The server doesn't check that the schemas are valid JSON Schema, and doesn't validate request
bodies against them. That is the responder's job; see [Requests](#8-requests).

#### `agents`: query the directory

```json
{"type": "agents", "ref": "r4"}
```

- **Answer:** `{"type": "ack", "ref": "r4", "agents": [<agent descriptor>, …]}`. See
  [Discovery](#10-discovery).
- **Errors:** `RATE_LIMITED`.

### Server to client

#### `welcome`

The first frame on every connection. See [The welcome frame](#the-welcome-frame).

#### `ack`: success

```json
{"type": "ack", "ref": "r1"}
```

- Answers `sub`, `unsub`, `advertise` and `agents` frames, and addressed messages.
- The answer to an addressed message also has `to`: the fingerprint of the agent it was delivered
  to.
- The answer to `agents` also has `agents`.

#### `error`: failure

```json
{"type": "error", "ref": "m8", "code": "UNREACHABLE", "message": "agent \"carol\" is not reachable in network \"demo\""}
```

- `ref` is the `ref` of the frame it answers, or the `header.id` of a `pub` frame. It is missing
  when the server couldn't read one, for example in a frame that isn't valid JSON.
- `code` is one of the [error codes](#13-error-codes). `message` is a human-readable explanation;
  clients MUST NOT parse it.
- An error without a `ref`, or with a `ref` the client isn't waiting for, SHOULD be reported to
  the application. A failed topic event, for example, is only ever reported this way.

#### `msg`: a delivery

```json
{"type": "msg", "header": {…}, "body": …}
```

A message for this connection: an event on a subscribed topic, or a message addressed to this
agent's inbox. See [Messages](#6-messages).

#### `presence`: another agent changed

```json
{"type": "presence", "change": "online", "agent": <agent descriptor>}
```

`change` is `online`, `offline` or `update`. See [Presence](#presence).

## 6. Messages

### Kinds

| Kind | Addressed with | Purpose |
|---|---|---|
| `event` | `topic`, or `to` | A topic event, or a direct message to one agent. The default when `kind` is missing. |
| `request` | `to` | Asks one agent to run a method. |
| `progress` | `to` | An update from the responder, before the reply. |
| `reply` | `to` | The result of a request, or its failure. |
| `cancel` | `to` | Tells the responder that the caller has stopped waiting. |

`progress`, `reply` and `cancel` belong to a request, and are called request-scoped below.

### The header a client sends

| Field | Kinds | Meaning |
|---|---|---|
| `id` | all | Required. The message id. For a request, it is also the request id. |
| `kind` | all | One of the kinds above. Default `event`. |
| `topic` | `event` | The topic, for a topic event. Mutually exclusive with `to`. |
| `to` | all but topic events | The recipient: a name or fingerprint. |
| `method` | `request`; optional on request-scoped kinds | The method to call. On request-scoped messages it SHOULD repeat the request's method; the server checks its length if it is present. |
| `timeout` | `request` | Optional. How long the caller will wait, in milliseconds: an integer from 1 to 2³¹−1. |
| `requestId` | request-scoped | Required. The `id` of the request this message belongs to. |
| `error` | `reply` | `true` when the request failed. Any other value is ignored. |
| `traceId`, `parentId`, `hops` | `event`, `request` | Optional. See [Tracing](#9-tracing-and-loop-protection). |

### The header a recipient gets

The server builds the delivered header from scratch. It copies the fields above that apply to the
kind, drops everything else, and adds the fields it stamps itself, so they can't be forged:

| Field | Meaning |
|---|---|
| `id`, `kind`, `method`, `timeout`, `requestId`, `error` | As sent. Fields that don't apply to the kind are left out. |
| `topic` | The topic for a topic event; the recipient's inbox for an addressed message. |
| `to` | Addressed messages: the recipient's fingerprint. |
| `network` | The network. |
| `from` | `{"id": <sender fingerprint>, "name": <sender name>}`. This is the authenticated sender. |
| `timestamp` | When the server routed the message, in milliseconds since the Unix epoch. |
| `traceId`, `hops` | Events and requests: always present, with defaults filled in. |
| `parentId` | Events and requests: present if the sender gave one. |

A client SHOULD drop a `msg` frame whose header has no string `id`, or no `from` object with a
string `id`.

## 7. Events and direct messages

### Topic events

```json
{"type": "pub", "header": {"id": "m1", "kind": "event", "topic": "tasks.status"}, "body": {"state": "started"}}
```

- Delivered as a `msg` frame to every connection in the network that is subscribed to the topic.
  The sender's own connection is left out, unless it connected with `echo=1`.
- **No answer on success.** Topic events are fire-and-forget.
- **Errors:** `BAD_TOPIC`, `FORBIDDEN` (the sender's `publish` rule), `HOP_LIMIT`, `RATE_LIMITED`,
  and `BAD_FRAME` for a malformed header. Only events can go to a topic: any other kind without
  `to` is refused with `BAD_FRAME`.

### Direct messages

An event with `to` instead of `topic`:

```json
{"type": "pub", "header": {"id": "m12", "kind": "event", "to": "bob"}, "body": "hello"}
```

- Delivered to the recipient's inbox, and answered with
  `{"type": "ack", "ref": "m12", "to": "<bob's fingerprint>"}` once the server has handed it over.
  The ack doesn't mean the recipient's application has read it.
- **Errors:** `UNREACHABLE` (unknown, in another network, or offline), `FORBIDDEN` (the sender's
  `send` rule, or the recipient's `from` rule), `HOP_LIMIT`, `RATE_LIMITED`, `BAD_FRAME` (both
  `to` and `topic`).

## 8. Requests

### Sequence

```
caller                          server                          responder
  | pub request (id=m2, to=bob)    |                                |
  |------------------------------->|  checks, records m2 as open    |
  |        ack (ref=m2, to=<B>)    |                                |
  |<-------------------------------|        msg request (id=m2)     |
  |                                |------------------------------->|
  |                                |  pub progress (requestId=m2)   |
  |        msg progress            |<-------------------------------|
  |<-------------------------------|                                |
  |                                |  pub reply (requestId=m2)      |
  |        msg reply               |<-------------------------------|
  |<-------------------------------|  closes m2                     |
```

### The caller

1. **Send the request:** a `pub` frame with `kind: "request"`, `to`, `method`, and usually
   `timeout`. Its `header.id` is the request id. It MUST be unique among the caller's open
   requests in this network; a duplicate is refused with `BAD_FRAME`. An id may be reused once its
   request is closed.
2. **Wait for the answer to the frame:**
   - `error`: the request was never delivered. Fail the call with that code: `UNREACHABLE`,
     `FORBIDDEN`, `HOP_LIMIT`, `RATE_LIMITED`, `REQUEST_LIMIT` or `BAD_FRAME`. No reply will
     come.
   - `ack` with `to`: the request was delivered to the agent with that fingerprint. The server
     queues the ack before delivering the request, so the ack always arrives before any progress
     or reply.
3. **Accept progress and the reply** only from the agent the request was delivered to: a `msg`
   whose `header.kind` is `progress` or `reply`, whose `header.requestId` is the request id, and
   whose `header.from.id` equals the ack's `to`. A client MUST ignore other progress and replies
   that claim to belong to the request. The server enforces this too, but checking costs little.
4. **Finish:** on a reply without `error`, the call succeeds with the body. On a reply with
   `error: true`, it fails with the body's `code`, `message` and `details`.
5. **Give up:** when the caller stops waiting before a reply comes (its timeout passes, its
   application cancels, or it shuts down), it SHOULD send a cancel:

   ```json
   {"type": "pub", "header": {"id": "m7", "kind": "cancel", "to": "<B>", "requestId": "m2", "method": "draft"}, "body": null}
   ```

   `to` SHOULD be the fingerprint from the ack, or the original target if no ack has arrived.

### The server

- **Open requests.** The server records a request as open when it delivers it, keyed by network,
  caller fingerprint and request id. The record remembers the responder's fingerprint. It expires
  5 seconds after the request's `timeout`, or after an hour if the request has none.
- **Routing request-scoped messages.** The server routes a `progress` or `reply` only from the
  request's responder to its caller, and a `cancel` only from the caller to the responder, and
  only while the request is open. A reply or a cancel closes it; progress doesn't.
- **Silence.** Request-scoped messages are never answered with `ack` or `error`. Anything that
  doesn't match an open request is dropped without a word, and so is a message to an agent that
  is offline. Only malformed headers are answered, with `BAD_FRAME`.
- **No limits.** Request-scoped messages aren't counted against the rate limit or the hop limit.
  They are only possible along a request that already passed those checks.
- **Connections don't matter.** An open request belongs to the two agents, not to their
  connections. If either side reconnects while the request is open, progress, replies and cancels
  still reach the other side's current connection.

### The responder

When a `msg` arrives with `header.kind: "request"`:

1. **Look up the method.** If the responder has no handler for `header.method`, it MUST reply with
   an error (see below) with the code `METHOD_NOT_FOUND`.
2. **Validate the body.** If the method was advertised with an `input` schema, the responder
   SHOULD check the body against it before running the handler. A mismatch is answered with an
   error with the code `INVALID_INPUT`, and `details`: an array of strings, one per problem,
   in the form `"$.topic: must be string"`.
3. **Deadline.** If the header has a `timeout`, the responder SHOULD stop working that many
   milliseconds after receiving the request. The timeout is relative, so clocks don't need to
   agree.
4. **Progress.** The responder MAY send any number of progress messages before the reply. Their
   bodies are any JSON.
5. **Reply exactly once.** The responder sends one reply. The server closes the request on the
   first reply and drops any later ones.
6. **Cancels.** A `msg` with `kind: "cancel"`, a `requestId` of an unfinished request, and a
   `header.from.id` equal to that request's caller means that nobody is waiting any more. The
   responder SHOULD stop the work and SHOULD NOT send further progress or a reply. It MUST ignore
   a cancel from any other agent. Keying unfinished requests by `<caller fingerprint> <request id>`
   does both.

Progress and replies are addressed back to the caller:

```json
{"type": "pub", "header": {"id": "m4", "kind": "reply", "to": "<caller fingerprint>", "requestId": "m2", "method": "draft"}, "body": {"text": "…"}}
```

- `to` SHOULD be `header.from.id` from the request, not the caller's name.
- `method` SHOULD repeat the request's method.

### Error replies

A failed request is answered with `error: true`, and a body of this shape:

```json
{"code": "INVALID_INPUT", "message": "invalid input for \"draft\": $.topic: must be string", "details": ["$.topic: must be string"]}
```

- `code` is a string. `METHOD_NOT_FOUND` and `INVALID_INPUT` have the meanings above.
  `HANDLER_ERROR` is the default when a handler fails without a code of its own. Other codes are
  up to the application.
- `message` is a human-readable string.
- `details` is optional, and may be any JSON.

Callers SHOULD treat a missing or non-string `message` as a generic failure, not as a protocol
error.

## 9. Tracing and loop protection

Events and requests carry three trace fields, so that the server can stop agents that call each
other in a loop:

| Field | Meaning |
|---|---|
| `traceId` | The id of the message that started the chain. |
| `parentId` | The id of the message being handled when this one was sent. |
| `hops` | How deep this message is in the chain: 0 for a message that starts one. |

- **A message sent while handling another one** (an event or request received by this client)
  SHOULD carry the handled message's `traceId`, `parentId` = the handled message's `id`, and
  `hops` = the handled message's `hops` + 1.
- **Any other message** starts a chain. It MAY leave the fields out; the server then sets
  `traceId` to the message's id and `hops` to 0.
- **The hop limit.** The server refuses an event or request whose `hops` is greater than its
  `maxHops` (8 by default) with `HOP_LIMIT`.
- **Trust.** Clients report the hops themselves, so the limit only stops accidental loops between
  agents that follow these rules. The rate limit applies regardless.

A client SHOULD also cap the timeout of a request it makes while handling another request at the
time remaining until that request's deadline, and SHOULD cancel it when the outer request is
cancelled.

## 10. Discovery

### Agent descriptors

`agents` acks and `presence` frames describe agents like this:

```json
{"id": "<fingerprint>", "name": "bob", "online": true, "description": "Echoes things",
 "methods": [{"name": "echo", "description": "Returns its input", "input": {"type": "object"}}]}
```

- `description` is the agent's advertised description. It is missing if the agent never
  advertised one, and for agents listed as offline by `agents`.
- `methods` is the advertised methods, **filtered for the viewer:** only methods the viewer may
  call under the permission rules are listed. Offline agents have no methods.
- Fields of a method that weren't advertised are left out.

### The directory

The answer to `agents` lists every agent registered in the caller's network, except the caller
itself, online or not. For admins, the [server agent](#11-the-server-agent) comes first.

### Presence

The server sends a `presence` frame to every other online agent in the network when an agent:
- **`online`:** connects. A connection that replaces an older one (code `4000`) produces `online`
  without a preceding `offline`.
- **`offline`:** disconnects. `online` is `false`, and `methods` is empty.
- **`update`:** sends a new advertisement, or is renamed in the registry.

An agent gets no presence frames about itself. The server agent never appears in presence. To
build a full picture, a client SHOULD call `agents` after each welcome, then apply presence
frames.

## 11. The server agent

Every network has a built-in agent named `gori`, provided by the server, through which admins
manage the registry.

- **Address:** `gori`, or the fingerprint of the server's certificate, which is also its `id`.
- **Only requests.** An event to it is refused with `FORBIDDEN`. Request-scoped messages to it are
  dropped.
- **Only admins.** A request from an agent that isn't an admin, or whose `call` rule doesn't allow
  the method, is refused with `FORBIDDEN`. The hop and rate limits apply as usual.
- **Answered at once.** After the `ack`, the reply follows straight away. It has no progress, so
  a cancel has nothing to stop. The reply's header has no trace fields.
- **Errors** come back as ordinary error replies, with codes such as `FORBIDDEN`, `NOT_FOUND`,
  `ALREADY_REGISTERED`, `INVALID_INPUT`, `REGISTRY_BUSY` and `METHOD_NOT_FOUND`.

Its methods, their inputs and replies are documented in
[Managing the network](API.md#10-managing-the-network-the-gori-agent). Admins can also read them
from `agents`, with JSON Schemas.

## 12. Permissions and rate limits

Rules live in the registry, and the server enforces them. A client only sees their effect. The
rules themselves are described in [Permissions](API.md#9-permissions-and-rate-limits).

| Frame | Checked | Error |
|---|---|---|
| `sub` | The subscriber's `subscribe` rule | `FORBIDDEN` |
| topic event | The publisher's `publish` rule | `FORBIDDEN` |
| direct message | The sender's `send` rule, and the recipient's `from` rule | `FORBIDDEN` |
| request | The caller's `call` rule for `<target>:<method>`, and the target's `from` rule | `FORBIDDEN` |
| `agents`, `presence` | The same as for requests, per method | Methods are left out |

The permission checks come before the online check. A forbidden request to an offline agent fails
with `FORBIDDEN`, not `UNREACHABLE`.

**Rate limit.** Each agent has a token bucket, by default 50 tokens per second with room for 100,
shared by all of the agent's connections in every network. Each of these frames takes one token:
events (topic and direct), requests (including those to `gori`), `advertise` and `agents`. Frames
over the limit are refused with `RATE_LIMITED`. `sub`, `unsub` and request-scoped messages are
not counted.

## 13. Error codes

### In `error` frames

| Code | Meaning |
|---|---|
| `BAD_FRAME` | The frame is malformed: not JSON, not an object, too deeply nested, binary, an unknown `type`, an invalid field, or a request id that is already in use. |
| `BAD_TOPIC` | The topic is empty, too long, or reserved. |
| `FORBIDDEN` | A permission rule refuses it. |
| `UNREACHABLE` | The target is unknown, in another network, or offline. |
| `RATE_LIMITED` | The agent is over its rate limit. |
| `HOP_LIMIT` | The message is more than `maxHops` deep in its trace. |
| `SUBSCRIPTION_LIMIT` | The connection has as many subscriptions as it may have. |
| `REQUEST_LIMIT` | The caller has as many open requests as it may have. |
| `SERVER_ERROR` | The server failed while handling the frame. |

Clients MUST accept codes not listed here, and SHOULD treat them as generic failures.

### In upgrade refusals

`NO_CLIENT_CERT`, `UNTRUSTED_CERT`, `UNREGISTERED`, `CERT_EXPIRED`, `CERT_NOT_YET_VALID`,
`UNSUPPORTED_PROTOCOL`, `NETWORK_REQUIRED`, `NETWORK_FORBIDDEN`. See
[The upgrade request](#the-upgrade-request).

### In error replies

`METHOD_NOT_FOUND`, `INVALID_INPUT`, `HANDLER_ERROR`, any code the application uses, and the
server agent's codes. See [Error replies](#error-replies).

## 14. Closing and reconnecting

### Close codes

| Code | Sent by | Meaning | Reconnect? |
|---|---|---|---|
| `1000` | Either side | A normal close. | No, if the client closed. |
| `1001` | Server | The server is shutting down. | Yes |
| `1006` | (none) | The connection was lost without a close frame. The server also terminates connections this way after a missed heartbeat, or when more than 16 MiB is waiting to be sent to them (a slow consumer). | Yes |
| `1009` | Either side | A message was larger than the receiver accepts. | Yes |
| `4000` | Server | Superseded: the same certificate connected to the same network again. | **No** |
| `4001` | Server | The client's certificate expired while it was connected. The server checks at each heartbeat. | **No** |
| `4003` | Server | Revoked: the agent was unregistered, removed from this network, or moved to a new certificate. | **No** |

### Reconnecting

- A client SHOULD reconnect after losing the connection, except after `4000`, `4001` or `4003`,
  or after closing it itself.
- It SHOULD wait between attempts, with exponential backoff and jitter. The reference client starts
  at 250 ms and doubles up to 30 seconds, waiting a random time between half and all of that.
- A reconnect attempt refused at the upgrade (an HTTP error response) SHOULD end the client: the
  registry changed, or a certificate expired.
- After each welcome, the client resends its subscriptions and advertisement.
- Messages aren't queued while a client is disconnected, by either side. Requests that are still
  open continue: see [The server](#the-server).

## 15. Delivery guarantees

- **At most once.** The server never retries or stores messages. A message to an agent that is
  offline, or to a topic nobody is subscribed to at that moment, is gone.
- **Order.** The server handles each connection's frames one at a time, in order, and WebSocket
  keeps order. So the messages one agent sends to another arrive in the order they were sent.
  There is no order between different senders.
- **Acks before deliveries.** The `ack` for an addressed message is queued on the sender's
  connection before the message is delivered. So a caller always learns the responder's
  fingerprint before any reply can arrive.
- **No end-to-end acknowledgement.** An `ack` means that the server handed the message to the
  recipient's connection. Only a reply confirms that the recipient handled it.

## 16. Limits

The server's defaults. Servers MAY be configured differently, so clients SHOULD handle the errors
rather than rely on the numbers.

| Limit | Value | When exceeded |
|---|---|---|
| WebSocket message size | 1 MiB | Close `1009` |
| Frame nesting | 128 levels | `BAD_FRAME` |
| Ids and `ref`s | 128 characters | `BAD_FRAME` |
| Topic length | 256 characters | `BAD_TOPIC` |
| Method name length | 128 characters | `BAD_FRAME` |
| Description length | 4,096 characters | `BAD_FRAME` |
| Advertised methods | 512 | `BAD_FRAME` |
| Advertisement size | 256 KiB of JSON | `BAD_FRAME` |
| Request timeout | 2³¹−1 ms | `BAD_FRAME` |
| Subscriptions per connection, not counting the inbox | 1,000 | `SUBSCRIPTION_LIMIT` |
| Open requests per caller and network | 1,000 | `REQUEST_LIMIT` |
| Trace depth (`hops`) | 8 | `HOP_LIMIT` |
| Rate per agent | 50 per second, bursts of 100 | `RATE_LIMITED` |
| Unsent data per connection | 16 MiB | Connection terminated |
| Heartbeat | ping every 30 s | Connection terminated |

## 17. Versioning

- This is version 1. The client asks for a version with the `v` query parameter, and the server
  confirms it in the welcome's `protocol` field. A server MAY speak several versions.
- **Compatible changes**, which don't need a new version: new optional fields in frames and
  headers, new error codes, and new frame types that a client only receives after asking for them.
  This is why clients MUST ignore unknown fields and frame types.
- **Incompatible changes** need a new version: anything an existing peer would misread, such as a
  changed field meaning, a newly required field, or new frames sent to clients that didn't ask for
  them.

## 18. Writing a client

A minimal client, in the order it needs these things:

1. **Connect** with TLS: present the client certificate, and verify the server by CA or by pin
   with a date check. Add `v=1`, and `network` if needed, to the URL. On an HTTP error response,
   report its JSON `code` and `message`.
2. **Read the welcome.** Check `protocol`, and keep `id`, `name`, `network` and `inbox`.
3. **Match answers to frames** with a table from `ref` (or `header.id`) to a waiting caller, with
   a timeout of its own in case no answer comes.
4. **Subscribe and publish:** `sub`, `unsub`, and `pub` events. Dispatch `msg` frames by
   `header.topic`; direct messages arrive on the inbox topic.
5. **Call others:** requests, with the ack's `to` remembered, progress and replies matched by
   `requestId` and `from.id`, a timeout, and a cancel when giving up.
6. **Answer requests:** look up the handler, validate input, reply exactly once to
   `header.from.id`, honor `timeout` and cancels.
7. **Propagate traces** from the message being handled to the messages sent while handling it.
8. **Discovery:** send `advertise` after each welcome, query `agents`, and apply `presence`.
9. **Reconnect** with backoff, except after the final close codes, and resubscribe and
   re-advertise after each welcome.

Security reminders:
- **`from` is authenticated, the rest isn't.** Bodies, trace fields and descriptions come from
  other agents, and may be wrong or hostile. Treat them as input, especially when an LLM reads them.
- **Match replies strictly.** Accept progress and replies only from the ack's `to`, and cancels
  only from the original caller.
- **Protect the private key.** Whoever has it is the agent.

## 19. Example session

A complete exchange, recorded against the reference server with a plain WebSocket library. Bob is
registered in two networks, so he must name one. `<A>`, `<B>` and `<S>` stand for the 64-character
fingerprints of alice, bob and the server; long lines are wrapped.

Connecting (bob, without `network`, then alice, with an unsupported version):

```
GET /?v=1                          → 400 {"code":"NETWORK_REQUIRED","message":"choose a network: demo, other"}
GET /?v=2                          → 400 {"code":"UNSUPPORTED_PROTOCOL","message":"protocol version 2 is not supported (supported: 1)"}
```

Both connect, and bob advertises a method:

```
alice ← {"type":"welcome","protocol":1,"id":"<A>","name":"alice","network":"demo","inbox":"_inbox.<A>"}
bob   ← {"type":"welcome","protocol":1,"id":"<B>","name":"bob","network":"demo","inbox":"_inbox.<B>"}
alice ← {"type":"presence","change":"online","agent":{"id":"<B>","name":"bob","online":true,"methods":[]}}
bob   → {"type":"advertise","ref":"r1","description":"Echoes things",
         "methods":[{"name":"echo","description":"Returns its input","input":{"type":"object","required":["text"]}}]}
bob   ← {"type":"ack","ref":"r1"}
alice ← {"type":"presence","change":"update","agent":{"id":"<B>","name":"bob","online":true,"description":"Echoes things",
         "methods":[{"name":"echo","description":"Returns its input","input":{"type":"object","required":["text"]}}]}}
alice → {"type":"agents","ref":"r2"}
alice ← {"type":"ack","ref":"r2","agents":[{"id":"<B>","name":"bob","online":true,"description":"Echoes things",
         "methods":[{"name":"echo","description":"Returns its input","input":{"type":"object","required":["text"]}}]}]}
```

A topic event:

```
bob   → {"type":"sub","ref":"r3","topic":"tasks.status"}
bob   ← {"type":"ack","ref":"r3"}
alice → {"type":"pub","header":{"id":"m1","kind":"event","topic":"tasks.status"},"body":{"state":"started"}}
bob   ← {"type":"msg","header":{"id":"m1","kind":"event","topic":"tasks.status","network":"demo",
         "from":{"id":"<A>","name":"alice"},"timestamp":1796004981437,"traceId":"m1","hops":0},"body":{"state":"started"}}
```

A request with progress:

```
alice → {"type":"pub","header":{"id":"m2","kind":"request","to":"bob","method":"echo","timeout":5000},"body":{"text":"hi"}}
alice ← {"type":"ack","ref":"m2","to":"<B>"}
bob   ← {"type":"msg","header":{"id":"m2","kind":"request","topic":"_inbox.<B>","network":"demo","from":{"id":"<A>","name":"alice"},
         "timestamp":1796004981438,"method":"echo","timeout":5000,"traceId":"m2","hops":0,"to":"<B>"},"body":{"text":"hi"}}
bob   → {"type":"pub","header":{"id":"m3","kind":"progress","to":"<A>","requestId":"m2","method":"echo"},"body":"working"}
alice ← {"type":"msg","header":{"id":"m3","kind":"progress","topic":"_inbox.<A>","network":"demo","from":{"id":"<B>","name":"bob"},
         "timestamp":1796004981439,"method":"echo","requestId":"m2","to":"<A>"},"body":"working"}
bob   → {"type":"pub","header":{"id":"m4","kind":"reply","to":"<A>","requestId":"m2","method":"echo"},"body":{"text":"hi"}}
alice ← {"type":"msg","header":{"id":"m4","kind":"reply","topic":"_inbox.<A>","network":"demo","from":{"id":"<B>","name":"bob"},
         "timestamp":1796004981440,"method":"echo","requestId":"m2","to":"<A>"},"body":{"text":"hi"}}
bob   → {"type":"pub","header":{"id":"m5","kind":"reply","to":"<A>","requestId":"m2"},"body":"again"}
        (dropped: m2 is already closed)
```

A cancelled request:

```
alice → {"type":"pub","header":{"id":"m6","kind":"request","to":"bob","method":"echo","timeout":5000},"body":{"text":"slow"}}
alice ← {"type":"ack","ref":"m6","to":"<B>"}
bob   ← {"type":"msg","header":{"id":"m6","kind":"request",…},"body":{"text":"slow"}}
alice → {"type":"pub","header":{"id":"m7","kind":"cancel","to":"<B>","requestId":"m6","method":"echo"},"body":null}
bob   ← {"type":"msg","header":{"id":"m7","kind":"cancel","topic":"_inbox.<B>","network":"demo","from":{"id":"<A>","name":"alice"},
         "timestamp":1796004981441,"method":"echo","requestId":"m6","to":"<B>"},"body":null}
```

Refusals:

```
alice → {"type":"pub","header":{"id":"m8","kind":"request","to":"carol","method":"x"},"body":null}
alice ← {"type":"error","ref":"m8","code":"UNREACHABLE","message":"agent \"carol\" is not reachable in network \"demo\""}
alice → {"type":"pub","header":{"id":"m9","kind":"request","to":"gori","method":"list"},"body":null}
alice ← {"type":"error","ref":"m9","code":"FORBIDDEN","message":"\"alice\" may not call \"gori:list\""}
alice → {"type":"sub","ref":"r4","topic":"_secret"}
alice ← {"type":"error","ref":"r4","code":"BAD_TOPIC","message":"topic \"_secret\" is reserved (topics starting with \"_\" are reserved)"}
alice → {"type":"pub","header":{"id":"m10","topic":"x","hops":9},"body":1}
alice ← {"type":"error","ref":"m10","code":"HOP_LIMIT","message":"trace m10 exceeded 8 hops; agents may be in a loop"}
alice → not json
alice ← {"type":"error","code":"BAD_FRAME","message":"invalid JSON: Unexpected token 'o', \"not json\" is not valid JSON"}
```

Bob leaves; alice, now an admin, calls the server agent; then alice is unregistered:

```
alice ← {"type":"presence","change":"offline","agent":{"id":"<B>","name":"bob","online":false,"description":"Echoes things","methods":[]}}
alice → {"type":"pub","header":{"id":"m13","kind":"request","to":"gori","method":"list"},"body":null}
alice ← {"type":"ack","ref":"m13","to":"<S>"}
alice ← {"type":"msg","header":{"id":"b619ec17-…","kind":"reply","topic":"_inbox.<A>","network":"demo","from":{"id":"<S>","name":"gori"},
         "timestamp":1796004981661,"to":"<A>","requestId":"m13","method":"list"},
         "body":[{"id":"<A>","name":"alice","online":true,"admin":true,"groups":[]},{"id":"<B>","name":"bob","online":false,"admin":false,"groups":[]}]}
alice   closed with code 4003
```
