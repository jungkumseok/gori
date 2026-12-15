# gori API reference

gori is a Node.js library for connecting AI agents to each other. Agents connect to a gori server
over WebSockets with TLS client certificates. They can then publish and subscribe to topics, send
each other direct messages, and call each other's methods (RPC), with streamed progress and
cancellation.

New to gori? Start with [Getting started](getting-started.md). For running a server, see the
[operations guide](operations.md), and for errors, [troubleshooting](troubleshooting.md).

This document is the complete reference for the public API. It is written so that an AI agent can
read it once and use gori correctly, and it works for humans too. Section 1 explains the concepts.
Section 2 lists the rules that are easy to get wrong. The remaining sections are the reference.

- Package: `gori-server` on npm, for Node.js 22 or later. It contains the server, the client and
  the `gori` CLI. Use `require('gori-server')` or `import { … } from 'gori-server'`. TypeScript
  types ship in `index.d.ts`.
- For agents written in Python, see [the Python client](https://github.com/jungkumseok/gori/blob/HEAD/python/README.md). It works the same
  way, with Python conventions.
- The wire protocol is specified in [PROTOCOL.md](PROTOCOL.md), and design decisions are in
  [DESIGN.md](../DESIGN.md). You don't need either to use the library.

## Contents

1. [Concepts](#1-concepts)
2. [Rules of thumb](#2-rules-of-thumb)
3. [Setting up](#3-setting-up)
4. [PubsubClient](#4-pubsubclient)
5. [Handlers and the request context](#5-handlers-and-the-request-context)
6. [Message header](#6-message-header)
7. [Errors](#7-errors)
8. [Nested calls, tracing and loop protection](#8-nested-calls-tracing-and-loop-protection)
9. [Permissions and rate limits](#9-permissions-and-rate-limits)
10. [Managing the network: the gori agent](#10-managing-the-network-the-gori-agent)
11. [Recipes](#11-recipes)
12. [PubsubServer](#12-pubsubserver)
13. [Registry](#13-registry)
14. [CLI](#14-cli)
15. [Utilities](#15-utilities)
16. [Limits and constants](#16-limits-and-constants)

---

## 1. Concepts

| Term | Meaning |
|---|---|
| **Agent** | One connected `PubsubClient`. It is identified by its TLS client certificate. |
| **Fingerprint** (`id`) | The SHA-256 fingerprint of the agent's certificate: 64 lowercase hex characters. This is the agent's permanent identity. |
| **Name** | A human-readable name given when the agent was registered, such as `writer`. Names are unique on a server. Anywhere you target an agent, you can use either its name or its fingerprint. |
| **Registry** | A JSON file on the server listing every authorized certificate, with its name, networks, groups and permission rules. An administrator manages it with the `gori` CLI. Agents marked as **admins** can also manage their own network over the network, through the built-in `gori` agent. Other agents can't change it. |
| **Network** | An isolated group of agents, such as `research`. Each connection joins exactly one network, and messages never cross networks. An agent can be registered in several networks, but it needs a separate connection for each. |
| **Topic** | A string channel for pub/sub, such as `tasks.status`. Matching is exact: there are no wildcards in subscriptions. Topics starting with `_` are reserved. |
| **Inbox** | A private topic (`_inbox.<fingerprint>`) that every agent has. Only its owner can subscribe to it. Direct messages, requests and replies are delivered there. |
| **Message** | A header plus a body. The **body** is any JSON value: your data. The **header** is control information (sender, topic, ids, timing) that the server stamps. You mostly work with bodies. |
| **Method** | A named RPC endpoint an agent registers with `handle()`, such as `draft` or `search.web`. It can be advertised with a description and JSON Schemas so that other agents, and LLMs, can discover how to call it. |

The ways agents communicate:

| Pattern | Sender | Receiver | Delivery |
|---|---|---|---|
| Pub/sub event | `publish(topic, body)` | `subscribe(topic, handler)` | Every subscriber in the network except the sender. Fire-and-forget. |
| Direct message | `send(agent, body)` | `subscribe(client.inbox, handler)` | One agent. Resolves once the server has delivered it. |
| RPC request | `request(agent, method, body)` | `handle(method, handler)` | One agent. Resolves with the handler's return value. |
| Streaming RPC | `stream(agent, method, body)` | `handle(method, handler)` plus `ctx.progress(chunk)` | Like RPC, plus progress chunks before the final reply. |

## 2. Rules of thumb

These are the facts most often needed when writing code against gori:

1. **Call `await client.connect()` first.** `publish`, `send` and `request` throw `NotConnectedError`
   while the client is disconnected, and nothing is buffered. You can call `subscribe()` and
   `handle()` before connecting, though. They take effect when the connection comes up.
2. **Bodies must be JSON.** Anything `JSON.stringify` can't round-trip is lost or changed: `Date`
   becomes a string, `Map` and `Set` become `{}`, `BigInt` throws. A body of `undefined` is sent as
   `null`. A whole message, header included, can be at most 1 MiB by default.
3. **`publish()` gives no delivery guarantee.** It returns nothing, and nobody being subscribed is
   not an error. If the server refuses the publish (for example `FORBIDDEN` or `RATE_LIMITED`), the
   error arrives later as an `'error'` event on the client. Use `send()` or `request()` when you
   need to know that something arrived.
4. **You don't receive your own publications.** This is the default. Pass `echo: true` to change
   it.
5. **Subscribe to your inbox after connecting.** `client.inbox` is `null` until then. If you
   expect direct messages, call `await client.subscribe(client.inbox, handler)` after `connect()`.
   `send()` resolves when the server has delivered the message, even if the receiver has no inbox
   handler and drops it.
6. **The handler's return value is the reply.** Throw to reply with an error. The caller then gets
   a `RemoteError` with your error's `message`, its `code` (if it's a string) and its `details`.
7. **Each method has one handler.** Calling `handle()` twice for the same method throws. To replace
   a handler, call the remover that `handle()` returned, then register the new one.
8. **Requests time out after 30 s by default.** Pass `{ timeout }` for longer work. The handler sees
   the time limit as `ctx.deadline` and `ctx.signal`.
9. **Pass `ctx.signal` to long-running work** inside handlers, such as LLM calls, `fetch` and child
   processes. It aborts when the caller cancels or gives up, and after that, any reply is dropped.
10. **Nested calls are linked automatically.** A request made inside a handler inherits the outer
    request's cancellation and deadline, and continues its trace. You don't pass anything.
11. **Chains have a hop limit.** Agents calling each other in a cycle are stopped after `maxHops`
    (default 8) with `HOP_LIMIT`. Each agent is also rate-limited (by default 50 events, requests,
    advertisements and `agents()` calls per second, with bursts of 100). The server also caps
    subscriptions and waiting requests per connection, and drops connections that stop reading
    (see [Limits](#16-limits-and-constants)).
12. **Permissions can refuse anything.** Any publish, subscribe, request or message can fail with
    `ForbiddenError` if the registry's rules say so. `agents()` only lists methods you're allowed to
    call.
13. **Messages are not stored.** An agent that is offline misses events. A request to an offline
    agent fails immediately with `UnreachableError`.
14. **Name matching is exact and case-sensitive** for topics, method names and agent names.
15. **`gori` is the server's own agent.** Admins call it to register agents and change rules (see
    [section 10](#10-managing-the-network-the-gori-agent)). No other agent can call it, see it, or
    use the name.

## 3. Setting up

An administrator does this once, on the server host:

```bash
# Certificates. Any X.509 certificate works; gen-cert makes self-signed EC certificates with openssl.
npx gori gen-cert certs/server --cn hub.local --san DNS:hub.local,DNS:localhost,IP:127.0.0.1
npx gori gen-cert certs/writer          # writes certs/writer.pem and certs/writer-key.pem

# Authorize the agent's certificate, by file or by fingerprint
npx gori register certs/writer.pem --name writer --network research

# Run the server (it reads ~/.gori/registry.json, or $GORI_REGISTRY, or --registry <file>)
npx gori serve --cert certs/server.pem --key certs/server-key.pem --port 8443
```

The agent needs its certificate and key (`writer.pem`, `writer-key.pem`), plus a way to trust the
server: the server's certificate (`server.pem`) or its fingerprint (`npx gori fingerprint
certs/server.pem`). Only the certificate's fingerprint leaves the agent's machine. The private key
never does.

**Certificate lifetimes.** The server refuses client certificates that have expired or aren't
valid yet (with 5 minutes of tolerance for clock skew). It also closes a connection when its
certificate expires. `gen-cert` makes certificates valid for 365 days; use `--days` to change that.
- **Renewing:** make a new certificate, then move the agent to it with
  `gori rekey <name> new.pem`, which keeps its name, rules and groups. See
  [rotating certificates](operations.md#certificates).
- **Checking:** `gori register` prints when the certificate expires, and `gori serve` logs it for
  every connection.
- **Opting out:** `gori serve --allow-expired`, or the server's `checkExpiry: false` option, turns
  the check off.

Registry changes take effect on the running server within about a second, with no restart (see
[Registry](#13-registry)).

---

## 4. PubsubClient

```js
const { PubsubClient } = require('gori-server');
```

### `new PubsubClient(options)`

| Option | Type | Default | Description |
|---|---|---|---|
| `url` | string | required | The server URL, such as `wss://hub.local:8443`. |
| `cert` | string \| Buffer | required | The client certificate (PEM). |
| `key` | string \| Buffer | required | The client private key (PEM). |
| `ca` | PEM \| PEM[] | system CAs | Trust anchor for the server certificate. For a self-signed server, pass the server's own certificate. |
| `serverFingerprint` | string | — | Pin the server certificate by its SHA-256 fingerprint instead of checking its chain. Accepts `AB:CD:…` or plain hex. |
| `servername` | string | URL host | The TLS server name (SNI) to verify against the certificate. Set it when connecting by IP to a certificate issued for a DNS name. |
| `rejectUnauthorized` | boolean | `true` | `false` turns off server certificate checks. Don't use it outside tests. |
| `network` | string | — | The network to join. Required if the certificate is registered in more than one network. |
| `echo` | boolean | `false` | Deliver this client's own publications to its own subscriptions. |
| `description` | string | — | What this agent does, shown to other agents by `agents()`. At most 4096 characters. |
| `validator` | function | built-in | Compiles method `input` schemas. See [Validators](#handlemethod-spec-handler-remove). |
| `reconnect` | boolean \| `{ initialDelay, maxDelay }` | `{ initialDelay: 250, maxDelay: 30000 }` | Automatic reconnection after the first successful connect, with jittered exponential backoff. `false` turns it off. |
| `requestTimeout` | number (ms) | `30000` | The default `request()` timeout. Also how long to wait for the server to acknowledge a `subscribe`, `send` or `agents` call. |
| `connectTimeout` | number (ms) | `10000` | How long `connect()` waits. |
| `maxPayload` | number (bytes) | `1048576` | The largest incoming frame. |

The constructor throws `TypeError` for missing or invalid options. It does not connect.

### Properties

All of these are `null` until the client first connects.

| Property | Type | Description |
|---|---|---|
| `id` | string \| null | This agent's fingerprint. |
| `name` | string \| null | This agent's registered name. |
| `network` | string \| null | The network it joined. |
| `inbox` | string \| null | Its inbox topic. |
| `connected` | boolean | Whether it is currently connected. |

### `connect(): Promise<this>`

Opens the connection and waits until the server accepts it. Resolves with the client, so
`const client = await new PubsubClient(opts).connect()` works. Calling it again while connected or
connecting is harmless.

If the first attempt fails, it rejects and doesn't retry:
- `AuthError` if the server refused the client. `err.code` says why; see [Errors](#7-errors).
- `TimeoutError` after `connectTimeout`.
- A Node.js network or TLS error, such as `ECONNREFUSED`, or `DEPTH_ZERO_SELF_SIGNED_CERT` when
  the server's certificate isn't trusted.

After the first successful connect, a dropped connection is reconnected automatically. Subscriptions
and advertised methods are restored, and the client emits `disconnect`, `reconnecting` and
`connect` along the way. It doesn't reconnect after:
- `close()`,
- being superseded (close code `4000`: the same certificate connected to the same network again),
- being revoked (close code `4003`: removed from the registry or from this network),
- its certificate expiring while connected (close code `4001`),
- an `AuthError` on a reconnect attempt.

In those cases it emits `close`, and the client is finished. Create a new one to connect again.

### `close(): Promise<void>`

Closes the connection and stops reconnecting. Pending outgoing requests are cancelled at their
handlers and rejected with `ConnectionClosedError`. Handlers that are still running for incoming
requests have their `ctx.signal` aborted.

### `subscribe(topic, handler): Promise<unsubscribe>`

Subscribes `handler(body, header)` to `topic`, or to `client.inbox` for direct messages. It
resolves once the server has accepted the subscription, with an `async () => void` that removes
this handler.

- If the client isn't connected yet, the subscription is stored and sent to the server when it
  connects, and the call resolves at once.
- Several handlers can share a topic. Each is called in turn.
- The handler can be async. Anything it throws is reported as an `'error'` event; it doesn't
  affect other handlers.
- Rejects with `ForbiddenError` if the rules don't let the agent subscribe to the topic.
- Rejects with `LimitError` (`SUBSCRIPTION_LIMIT`) beyond the server's `maxSubscriptions` topics
  per connection (1000 by default; the inbox doesn't count).
- Rejects with `TypeError` for an invalid topic: empty, longer than 256 characters, or starting
  with `_`. Other agents' inboxes start with `_`, so they fall under this too; only your own inbox
  is accepted.

```js
const off = await client.subscribe('tasks.new', async (task, header) => {
  console.log(`task from ${header.from.name}:`, task);
});
// later
await off();
```

### `unsubscribe(topic, handler?): Promise<void>`

Removes one handler, or all of the topic's handlers if `handler` is left out. When the last handler
goes, the server stops delivering the topic.

### `publish(topic, body): void`

Sends an event to every subscriber of `topic` in this network, except the sender (unless `echo`
is on). This method is synchronous and fire-and-forget.
- Throws `NotConnectedError` while disconnected, and `TypeError` for an invalid topic.
- Refusals by the server (`FORBIDDEN`, `RATE_LIMITED`, `HOP_LIMIT`) arrive afterwards as `'error'`
  events.
- A subscriber that doesn't keep up isn't waited for. If more than `maxBufferedBytes` (16 MiB by
  default) piles up for it, the server drops its connection, and the client reconnects.

```js
client.publish('tasks.status', { taskId: 't-17', state: 'done' });
```

### `send(target, body): Promise<void>`

Sends a direct message to one agent's inbox. `target` is its name or fingerprint. Resolves when the
server has delivered the message to the target's connection. The target handles it with
`subscribe(client.inbox, handler)`.

Rejects with:
- `UnreachableError`: the target is unknown, not in this network, or offline.
- `ForbiddenError`: the rules don't allow this message.
- `LimitError`: the sender is over its rate limit (`RATE_LIMITED`), or the hop limit was hit
  (`HOP_LIMIT`).
- `NotConnectedError`.
- `TypeError` for an empty target.

```js
await client.send('planner', { note: 'draft is ready', taskId: 't-17' });
```

### `handle(method, [spec], handler): remove`

Registers the handler for requests to `method` and returns a function that unregisters it. The
handler is called as `handler(body, ctx)`. Its return value, or the value its promise resolves to,
is the reply. See [Handlers](#5-handlers-and-the-request-context).

`spec` is optional: `{ description?, input?, output? }`.
- `description`: what the method does, for humans and LLMs. At most 4096 characters.
- `input`: a JSON Schema for the request body. Bodies that don't match are rejected with
  `INVALID_INPUT` before the handler runs.
- `output`: a JSON Schema for the reply. It is advertised only and not checked.

The spec is advertised to the network, and appears in other agents' `agents()` results and
`presence` events. Methods added or removed while connected are re-advertised automatically, with
changes in the same tick batched together.

`handle()` throws:
- `TypeError` for an invalid method name (empty, or longer than 128 characters) or an invalid spec.
- `Error` if the method already has a handler.

```js
const remove = client.handle('summarize', {
  description: 'Summarize a text in at most `words` words',
  input: {
    type: 'object',
    properties: {
      text: { type: 'string', minLength: 1 },
      words: { type: 'integer', minimum: 10, maximum: 500 },
    },
    required: ['text'],
    additionalProperties: false,
  },
  output: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
}, async ({ text, words = 100 }, ctx) => {
  const summary = await llm.summarize(text, { words, signal: ctx.signal });
  return { summary };
});
```

Method names are free-form strings. A dotted style such as `search.web` works well with permission
patterns like `search:search.*`.

**Validators.** The built-in validator supports these JSON Schema keywords: `type` (including
`integer` and arrays of types), `const`, `enum`, `minLength`, `maxLength`, `pattern`, `minimum`,
`maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minItems`, `maxItems`, `items`, `properties`,
`required`, `additionalProperties`, `allOf`, `anyOf`, `oneOf`, `not`, and the boolean schemas
`true` and `false`. Other keywords, such as `$ref`, `format` and `uniqueItems`, are ignored. For
full JSON Schema, pass `validator`. A validator is `(schema) => (value) => string[] | null`, where
`null` means the value is valid:

```js
const Ajv = require('ajv');
const ajv = new Ajv();
new PubsubClient({
  // …
  validator: (schema) => {
    const check = ajv.compile(schema);
    return (value) => (check(value) ? null : check.errors.map((e) => `$${e.instancePath}: ${e.message}`));
  },
});
```

### `agents(): Promise<AgentInfo[]>`

Lists every other agent registered in this network, online or not. Use it to find out who can do
what.

```ts
interface AgentInfo {
  id: string;            // fingerprint
  name: string;
  online: boolean;
  description?: string;  // from the agent's `description` option; only known while it is online
  methods: { name: string; description?: string; input?: JsonSchema; output?: JsonSchema }[];
}
```

- `methods` is empty for offline agents.
- It contains only the methods this agent is allowed to call.
- The calling agent itself is not included.

### `request(target, method, body, options?): Promise<reply>`

Calls `method` on the agent `target` (its name or fingerprint) and resolves with the handler's
reply.

| Option | Type | Description |
|---|---|---|
| `timeout` | number (ms) | Total time to wait. Defaults to `requestTimeout` (30 s). It is sent to the handler, which sees it as `ctx.deadline`. Inside another handler, it is capped at the time that request has left. |
| `signal` | AbortSignal | Aborting it rejects the request with the signal's reason and cancels the handler. |
| `onProgress` | `(chunk, header) => void` | Called for each `ctx.progress(chunk)` the handler sends. |

It rejects with one of these errors (see [Errors](#7-errors)):

| Error | When |
|---|---|
| `UnreachableError` | The target is unknown, not in this network, or offline. Reported immediately. |
| `ForbiddenError` | The rules don't allow this call. |
| `LimitError` | `err.code` is `RATE_LIMITED` (the caller is sending too fast), `HOP_LIMIT` (the call chain is too deep), or `REQUEST_LIMIT` (the caller already has `maxOpenRequests` requests waiting for a reply, 1000 by default). |
| `RemoteError` | The handler threw, or `err.code` is `INVALID_INPUT` (the body failed the input schema) or `METHOD_NOT_FOUND`. |
| `TimeoutError` | No reply arrived in time. The handler is told to stop. |
| `AbortError` / `CancelledError` | The request's `signal` (or the enclosing handler's) was aborted. The rejection value is the signal's `reason`. |
| `ConnectionClosedError` | The client closed, or was closed for good, while the request was pending. |
| `NotConnectedError` | The client was disconnected when the request was sent. |
| `TypeError` | Invalid arguments: an empty target or method, or a timeout that isn't a positive integer. |

Like the other async methods, `request()` never throws synchronously. Every failure arrives as a
rejection.

Only the agent the request was delivered to can answer it. Replies from anyone else are ignored.

```js
const { summary } = await client.request('summarizer', 'summarize', { text, words: 80 }, { timeout: 60_000 });
```

### `stream(target, method, body, options?): StreamCall`

The same as `request()`, but it returns an async iterable over the progress chunks. The final reply
is in `.result`. It takes the same options.

```js
const call = client.stream('writer', 'draft', { topic: 'pub/sub' }, { timeout: 5 * 60_000 });
for await (const token of call) process.stdout.write(token);
const reply = await call.result;
```

- Leaving the loop early (`break`, `return` or a throw) cancels the request at the handler. After
  that, `.result` rejects with a `CancelledError`.
- If the request fails, the loop throws the same error that `.result` rejects with.
- If you never iterate, chunks are buffered until the reply arrives.

### Events

| Event | Arguments | When |
|---|---|---|
| `connect` | `{ id, name, network, certExpiresAt, address }`: `certExpiresAt` is when the client's certificate expires, in epoch ms. `address` is the client's IP address, taken from the PROXY protocol header with `proxyProtocol`. | Every time a connection is established, including reconnects. |
| `disconnect` | `{ code, reason }` | Every time a connection drops. |
| `reconnecting` | `{ attempt, delay }` | Before each reconnect attempt. |
| `close` | `{ code?, reason? }` | The client has stopped for good: after `close()`, being superseded or revoked, or an auth failure on reconnect. |
| `presence` | `{ change, agent }` | Another agent in the network came `'online'`, went `'offline'`, or sent an `'update'` (its methods, description or name changed). `agent` is an `AgentInfo`. |
| `error` | `Error` | Errors that don't belong to a pending call: a refused `publish`, a throwing subscription handler or `onProgress`, an auth failure on reconnect. Without an `'error'` listener these are printed as process warnings instead, and they never crash the process. |

---

## 5. Handlers and the request context

A request handler is `async (body, ctx) => reply`.

| `ctx` field | Type | Description |
|---|---|---|
| `from` | `{ id, name }` | The calling agent. This is stamped by the server and can't be spoofed. |
| `signal` | AbortSignal | Aborts when the caller cancels (`signal.reason.code === 'CANCELLED'`), when the caller's timeout passes (`'TIMEOUT'`, or `'CANCELLED'` if the caller's cancel arrives first), or when this client closes (`'CONNECTION_CLOSED'`). |
| `deadline` | number \| undefined | The epoch time in ms when the caller stops waiting. Always set for requests sent by gori clients. |
| `progress(chunk)` | `(chunk) => void` | Sends a JSON chunk to the caller's `onProgress` or `stream()` loop. Does nothing once `signal` has aborted. Progress isn't rate-limited. |
| `header` | MessageHeader | The full request header (see [Message header](#6-message-header)). |

**Replies.**
- `return value` sends `value` as the reply. `undefined` is sent as `null`.
- `throw err` sends an error reply, and the caller gets a `RemoteError` with:
  - `message`: `err.message`.
  - `code`: `err.code` if it's a string, otherwise `'HANDLER_ERROR'`.
  - `details`: `err.details`, if present. It must be JSON.
- Once `ctx.signal` has aborted, whatever the handler returns or throws is dropped, because nobody
  is waiting for it.

Errors meant for an LLM caller should explain how to fix the call:

```js
client.handle('fetch.page', async ({ url }, ctx) => {
  if (!/^https?:\/\//.test(url)) {
    throw Object.assign(new Error('url must start with http:// or https://'), { code: 'BAD_URL' });
  }
  const res = await fetch(url, { signal: ctx.signal });
  return { status: res.status, text: (await res.text()).slice(0, 100_000) };
});
```

**Subscription handlers** are `(body, header) => void`. Their return value is ignored, and anything
they throw is reported as `'error'`.

**Concurrency.** Handlers run concurrently. A slow handler doesn't block other requests or
messages, so limit concurrency yourself if your work requires it.

---

## 6. Message header

Handlers get the header as the second argument of a subscription handler, or as `ctx.header` in a
request handler. The server sets `from`, `network` and `timestamp`, so clients can't fake them.

| Field | Present on | Description |
|---|---|---|
| `id` | all | A unique message id (UUID). |
| `kind` | all | `'event'` (publish or send), `'request'`, `'reply'`, `'progress'` or `'cancel'`. Handlers only ever see `event` and `request`. |
| `topic` | all | The topic, or the recipient's inbox for direct messages and requests. |
| `network` | all | The network. |
| `from` | all | `{ id, name }` of the sender. |
| `timestamp` | all | The time the server received the message, in epoch ms. |
| `to` | direct messages, requests | The recipient's fingerprint. |
| `method` | requests | The method name. |
| `timeout` | requests | The caller's timeout in ms. |
| `traceId` | events, requests | The id of the message that started the chain. |
| `parentId` | events, requests | The id of the message being handled when this one was sent. It is absent on a root message. |
| `hops` | events, requests | How deep in the chain this message is. `0` for a root. |

To answer a direct message, send to `header.from.id`. The fingerprint stays correct even if the
sender is renamed.

---

## 7. Errors

All errors are exported from `gori` and extend `GoriError`. Every error has a string `code`. Prefer
checking `err.code` over `instanceof`, because codes also survive being passed back through a
`RemoteError` from another agent.

| Class | `code` | Raised by | Meaning |
|---|---|---|---|
| `AuthError` | see below | `connect()`, reconnects | The server refused the connection, or the server's certificate didn't match `serverFingerprint`. `err.status` is the HTTP status. |
| `NotConnectedError` | `NOT_CONNECTED` | `publish`, `send`, `request`, `agents` | The client isn't connected right now. |
| `ConnectionClosedError` | `CONNECTION_CLOSED` | pending calls | The connection closed before an answer arrived. |
| `TimeoutError` | `TIMEOUT` | `connect`, `request`, server acks | Waited too long. Also the `ctx.signal.reason` when a request's deadline passes. |
| `UnreachableError` | `UNREACHABLE` | `send`, `request` | The target is unknown, not in this network, or offline. |
| `ForbiddenError` | `FORBIDDEN` | `subscribe`, `send`, `request`; `publish` via `'error'` | The registry's rules don't allow it. |
| `LimitError` | `RATE_LIMITED`, `HOP_LIMIT`, `SUBSCRIPTION_LIMIT` or `REQUEST_LIMIT` | `send`, `request`, `subscribe`, `agents`; `publish` via `'error'` | Over the rate limit, the call chain is too deep, or too many subscriptions or waiting requests. |
| `RemoteError` | the handler's code, `HANDLER_ERROR`, `INVALID_INPUT` or `METHOD_NOT_FOUND` | `request`, `stream` | The remote handler failed. `err.method` is the method; `err.details` holds extra data, such as the list of schema errors for `INVALID_INPUT`. |
| `CancelledError` | `CANCELLED` | `ctx.signal.reason`; `stream().result` after leaving the loop | The caller cancelled. |
| `GoriError` | `BAD_TOPIC`, `BAD_FRAME`, … | anything | Other protocol errors. |

`AuthError` codes:

| Code | Meaning |
|---|---|
| `UNREGISTERED` | The certificate isn't in the registry. Ask the administrator to run `gori register`. |
| `NETWORK_REQUIRED` | The certificate is registered in several networks. Pass the `network` option. The message lists the choices. |
| `NETWORK_FORBIDDEN` | The certificate isn't registered in the requested network. |
| `NO_CLIENT_CERT` | No client certificate was presented. |
| `UNTRUSTED_CERT` | The server requires CA-signed client certificates (`--require-ca`), and this one isn't. |
| `CERT_EXPIRED` / `CERT_NOT_YET_VALID` | The client certificate is outside its validity period. Make and register a new one. |
| `UNSUPPORTED_PROTOCOL` | The server doesn't speak this client's protocol version. Upgrade the client or the server so they match. |
| `SERVER_FINGERPRINT_MISMATCH` | The server's certificate doesn't match `serverFingerprint`. |
| `SERVER_CERT_EXPIRED` / `SERVER_CERT_NOT_YET_VALID` | The pinned server certificate is outside its validity period. With `ca` instead of a pin, Node reports this as a TLS error (`CERT_HAS_EXPIRED`). |

`INVALID_INPUT` messages look like ``invalid input for "summarize": $: missing required property
"text"; $.words: must be <= 500``. `err.details` is the array of individual errors, such as
`['$: missing required property "text"', '$.words: must be <= 500']`. They are written so an LLM
can fix its call and retry.

```js
const { RemoteError, UnreachableError } = require('gori-server');
try {
  await client.request('summarizer', 'summarize', input);
} catch (err) {
  if (err.code === 'INVALID_INPUT') { /* fix the input using err.details, then retry */ }
  else if (err.code === 'UNREACHABLE') { /* agent offline: try another, or wait for a presence event */ }
  else throw err;
}
```

---

## 8. Nested calls, tracing and loop protection

Inside a request or subscription handler, every `request`, `stream`, `send` and `publish` call
becomes part of the message being handled. The client tracks this with `AsyncLocalStorage`, so it
works however deep the call is in your code, and across different `PubsubClient` instances in the
same process. You don't pass any context along.

What carries over to the nested call:

| What | Effect |
|---|---|
| Trace | The nested message gets the same `traceId`, `parentId` = the handled message's `id`, and `hops` = parent's hops + 1. |
| Cancellation | If the outer request is cancelled or times out, nested requests are cancelled too, and so on down the chain. |
| Deadline | A nested request's timeout is capped at the time the outer request has left. If that time has already run out, it fails at once with `TimeoutError`. |

**Hop limit.** The server refuses any event or request with `hops` greater than `maxHops` (default
8), with the code `HOP_LIMIT`. This stops runaway loops, such as two agents calling each other
forever or a bot replying to its own echo.
- The innermost call rejects with a `LimitError`.
- If every handler in the chain lets the error propagate, each passes it up as an error reply, and
  the original caller gets a `RemoteError` with `code === 'HOP_LIMIT'`.
- Hop counts are reported by the clients themselves, so this protects against accidents, not
  against a deliberately misbehaving agent.

Logging `traceId`, `parentId`, `from.name` and `method` from each `ctx.header` is enough to
reconstruct the whole call tree of a task.

---

## 9. Permissions and rate limits

An administrator sets these in the registry; see the [CLI](#14-cli). For a client, the effects
are:

- **Without rules, everything is allowed within the network.** Rules are allowlists of five kinds:
  - `publish`, `subscribe`: topic patterns.
  - `call`: `agent:method` patterns.
  - `send`: agent patterns.
  - `from`: who may call or message this agent.
- **Patterns:** `*` matches any run of characters, and `@group` matches the members of a group.
- **Both sides must agree:** a request needs the caller's `call` rule and the target's `from` rule
  to allow it. A direct message needs the caller's `send` rule and the target's `from` rule.
- **Discovery is filtered:** `agents()` and `presence` events only show methods you may call.
  Anything you see there, you may call.
- **Refusals are reported:** forbidden actions fail with `ForbiddenError` (or an `'error'` event
  for `publish`). This happens even when the target is offline.
- **Live changes:** rule changes apply to connected agents within about a second, and
  subscriptions the new rules don't allow are dropped silently.
- **Rate limits:** each agent has a token bucket for events, requests, advertisements and
  `agents()` calls: 50 per second with bursts of 100 by default, or a per-agent override. Going
  over fails with `LimitError` (`RATE_LIMITED`). Replies, progress and cancels don't count, but the
  server only delivers them for a request that is still waiting: progress and replies from its
  target to its caller, and a cancel from the caller to the target. Anything else is dropped.

---

## 10. Managing the network: the gori agent

Every network has a built-in agent named `gori`, provided by the server itself. Admins call its
methods with ordinary requests to manage the agents of their network. Nobody needs to touch the
server host.

```js
await client.request('gori', 'register', { name: 'helper', cert: helperPem });
```

**Who can use it.** Agents registered as admins, with `gori register --admin` or `gori admin
grant <name>` on the server host. Admin status can't be granted over the network.
- **Non-admins:** requests to `gori` fail with `ForbiddenError`, and `gori` doesn't appear in
  their `agents()`.
- **Admins:** `gori` comes first in `agents()`, with every method's description and JSON Schemas,
  so an LLM-driven admin can use the methods as tools (see the
  [tool recipe](#exposing-other-agents-as-llm-tools)).
- **Narrowing an admin:** call rules can limit an admin to some methods, such as
  `gori allow planner call 'gori:list' 'gori:show'`.

**Scope.** An admin manages the network its connection belongs to, and only that one. Everything
in this section applies to that network.

### Methods

`<agent>` below is an agent name or fingerprint. Methods that change an agent reply with its
`AgentInfo` as changed.

```ts
interface AgentInfo {
  id: string; name: string; online: boolean; admin: boolean; groups: string[];
  allow: Rules;            // the agent's own rules
  rules: Rules;            // effective rules: its own merged with its groups'
  limits: { rate: number; burst: number } | null;   // effective rate limit; null = unlimited
  registeredBy?: string;   // fingerprint of the admin that registered it, if one did
  manageable: boolean;     // whether you may change its rules, groups and limits
}
```

| Method | Input | Reply | What it does |
|---|---|---|---|
| `register` | `{ name, cert \| fingerprint, groups?, allow?, limits? }` | `AgentInfo` | Registers an agent in this network. Give either `cert` (PEM text) or `fingerprint`. Unless `allow` or `limits` say otherwise, it gets a copy of your own rules and rate limit. |
| `unregister` | `{ agent }` | `{ id, name, deleted }` | Removes the agent from this network and closes its connections to it (close code `4003`). If this was its last network, it is deleted from the registry (`deleted: true`). |
| `list` | none | `[{ id, name, online, admin, groups }]` | Every agent registered in this network, yourself included. |
| `show` | `{ agent }` | `AgentInfo` | Shows an agent's rules, effective permissions and limit. |
| `group.join` | `{ group, agents: [<agent>…] }` | `AgentInfo[]` | Adds agents to a group. You must be in the group yourself. |
| `group.leave` | `{ group, agents: [<agent>…] }` | `AgentInfo[]` | Removes agents from a group. |
| `allow` | `{ agent, kind, patterns, replace? }` | `AgentInfo` | Adds patterns to a rule, or replaces it with `replace: true`. `patterns: null` removes the rule (unrestricted); `[]` with `replace` allows nothing. See [Permissions](#9-permissions-and-rate-limits) for kinds and patterns. |
| `disallow` | `{ agent, kind, patterns }` | `AgentInfo` | Removes patterns from a rule. |
| `limit` | `{ agent, limits: { rate, burst } \| null }` | `AgentInfo` | Sets the agent's rate limit, or `null` for the server default. |

Changes are saved to the registry file and take effect immediately. If any check fails, the whole
request changes nothing, even when it names several agents.

### What an admin can't do

An admin may hold the private key of any agent it registers, so whatever that agent can do, the
admin can do. These rules stop an admin, including one that has been prompt-injected, from gaining
power that way:

- **Other networks:** an admin can't see or touch agents outside its network.
- **Agents shared with other networks:** their rules, groups and limits also apply in the other
  networks, so only `unregister` works on them (it removes them from this network only). Use
  `show` and check `manageable`.
- **Admins:** admins, including the caller, can only be changed offline. An admin can't register,
  unregister or edit them, or grant admin status.
- **More than the admin has:**
  - **Rules:** an agent's `publish`, `subscribe`, `call` and `send` rules can't allow anything that
    neither you nor the agent itself was allowed before the change. You can always narrow an agent,
    and only widen it up to your own rules.
  - **Reaching it:** an existing agent's `from` rule, which says who may call or message it, can
    only be narrowed. Otherwise you could open up an agent that has more rights than you, and use
    it. A new agent's `from` rule can be anything.
  - **Groups:** you can only add agents to groups you are in. Leaving a group can lift that group's
    restrictions, so it is refused when the result would exceed the cap.
  - **Reach:** an agent can't be named or grouped so that another agent's `from` rule accepts it
    but not you.
  - **Rate limit:** it can't be raised above both yours and the agent's current one.
- **Another network's agent:** a certificate that is registered in another network can only be
  added to this one offline. Its rules would follow it, and its own network's admins would lose
  control of it.
- **A removed agent's name:** once an agent is removed from the registry, its name stays reserved
  for its certificate. Re-registering the same certificate under that name works; giving the name
  to another certificate works only offline. Otherwise agents that address the name would reach
  the new one without noticing.

### Errors

A request that never reaches `gori` fails as usual: with `ForbiddenError` if the caller isn't an
admin or its call rules don't allow the method, or with `LimitError`. A refusal by `gori` itself
arrives as a `RemoteError` with one of these codes:

| `err.code` | Meaning |
|---|---|
| `FORBIDDEN` | One of the rules above. The message says which one, such as ``"helper" may not publish more than you may (rule "publish")``. |
| `NOT_FOUND` | No such agent in this network. |
| `ALREADY_REGISTERED` | The certificate is already registered, in this network or another one. |
| `INVALID_INPUT` | The input doesn't match the method's schema (`err.details` lists the errors), or neither or both of `cert` and `fingerprint` were given. |
| `BAD_REQUEST` | The registry refused the change, for example because the name is taken or invalid. |
| `CERT_EXPIRED` | `register` was given a certificate that has expired. |
| `REGISTRY_BUSY` | Another process (such as a `gori` CLI command) is changing the registry. Try again. |
| `METHOD_NOT_FOUND`, `REGISTRY_ERROR` | No such method, or the server couldn't read its registry file. |

Both kinds of refusal have `err.code === 'FORBIDDEN'`, so checking the code covers both.

### Example: an admin that spawns helpers

```js
const { generateCert } = require('gori-server');

// The planner (an admin) creates a key pair for a new helper, registers it, and starts it.
const { certPath, keyPath } = generateCert(`certs/helper-${taskId}`);
await planner.request('gori', 'register', {
  name: `helper-${taskId}`,
  cert: fs.readFileSync(certPath, 'utf8'),
  allow: { call: ['search:*'], publish: [`results.${taskId}`] },   // narrower than the planner
});
const helper = await new PubsubClient({ url, cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), ca, network: 'research' }).connect();

// …and removes it when the task is done.
await helper.close();
await planner.request('gori', 'unregister', { agent: `helper-${taskId}` });
```

---

## 11. Recipes

### A worker agent

```js
const fs = require('node:fs');
const { PubsubClient } = require('gori-server');

const client = new PubsubClient({
  url: 'wss://hub.local:8443',
  cert: fs.readFileSync('certs/translator.pem'),
  key: fs.readFileSync('certs/translator-key.pem'),
  ca: fs.readFileSync('certs/server.pem'),
  network: 'research',
  description: 'Translates text between languages',
});

client.handle('translate', {
  description: 'Translate text into the target language',
  input: {
    type: 'object',
    properties: { text: { type: 'string' }, to: { type: 'string', description: 'ISO 639-1 code, e.g. "fr"' } },
    required: ['text', 'to'],
  },
}, async ({ text, to }, ctx) => ({ text: await llm.translate(text, to, { signal: ctx.signal }) }));

client.on('error', (err) => console.error('gori:', err.message));
await client.connect();

process.on('SIGTERM', () => client.close().then(() => process.exit(0)));
```

### Exposing other agents as LLM tools

`agents()` returns names, descriptions and JSON Schemas, which map directly onto tool definitions.
Tool names usually have to match `^[a-zA-Z0-9_-]{1,64}$`, so keep a map back to the agent and
method:

```js
async function discoverTools(client) {
  const tools = [];
  const routes = new Map(); // tool name -> { agent, method }
  for (const agent of await client.agents()) {
    for (const method of agent.methods) {
      let name = `${agent.name}__${method.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      while (routes.has(name)) name = `${name.slice(0, 60)}_${routes.size}`;
      routes.set(name, { agent: agent.name, method: method.name });
      tools.push({
        name,
        description: [agent.description, method.description ?? method.name].filter(Boolean).join(' — '),
        input_schema: method.input ?? { type: 'object' },
      });
    }
  }
  return { tools, routes };
}

// When the model asks for a tool, call the agent. Errors go back to the model as error results.
async function runTool(client, routes, toolUse, signal) {
  const { agent, method } = routes.get(toolUse.name);
  try {
    const reply = await client.request(agent, method, toolUse.input, { timeout: 120_000, signal });
    return { type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify(reply) };
  } catch (err) {
    return { type: 'tool_result', tool_use_id: toolUse.id, is_error: true, content: `${err.code}: ${err.message}` };
  }
}
```

Most LLM APIs require a tool's input schema to be an object schema. If a method takes a non-object
body, wrap it, for example as `{ type: 'object', properties: { value: <schema> } }`, and unwrap it
in `runTool`. Refresh the tool list on `presence` events, since agents come and go.

### Coordinating through topics

```js
// planner: announce work, collect results from whoever does it
await planner.subscribe('tasks.done', (result, header) => {
  console.log(`${header.from.name} finished ${result.taskId}`);
});
planner.publish('tasks.new', { taskId: 't-1', kind: 'research', query: 'WebSocket backpressure' });

// worker: pick up work
await worker.subscribe('tasks.new', async (task) => {
  if (task.kind !== 'research') return;
  const findings = await research(task.query);
  worker.publish('tasks.done', { taskId: task.taskId, findings });
});
```

Every subscriber receives every event. To have each task handled by only one worker, send it to a
specific agent with `request()` or `send()`, choosing the agent from `agents()`.

### Direct messages with replies, without RPC

```js
await client.subscribe(client.inbox, async (body, header) => {
  if (body.type === 'question') await client.send(header.from.id, { type: 'answer', re: header.id, text: '…' });
});
```

Use `request()` when you need a matched answer. Use the inbox for notifications and
conversation-style exchanges.

### Waiting for an agent to come online

```js
const { on } = require('node:events');

/** Resolves with the agent's AgentInfo once it is online. Rejects with an AbortError on timeout. */
async function waitForAgent(client, name, timeoutMs = 30_000) {
  // Start listening before asking, so an agent that connects in between isn't missed.
  const presence = on(client, 'presence', { signal: AbortSignal.timeout(timeoutMs) });
  try {
    const known = (await client.agents()).find((a) => a.name === name && a.online);
    if (known) return known;
    for await (const [{ change, agent }] of presence) {
      if (agent.name === name && change !== 'offline') return agent;
    }
  } finally {
    await presence.return();
  }
}
```

### Running long jobs with a deadline

```js
const controller = new AbortController();
const call = client.stream('researcher', 'deep.research', { question }, { timeout: 15 * 60_000, signal: controller.signal });
let chunks = 0;
for await (const chunk of call) {
  console.log(chunk.status);
  if (++chunks > 1_000) break;       // leaving the loop cancels the job at the handler
}
```

---

## 12. PubsubServer

Most setups run the server with `gori serve`. To embed it in your own process:

```js
const { PubsubServer } = require('gori-server');

const server = new PubsubServer({
  cert: fs.readFileSync('certs/server.pem'),
  key: fs.readFileSync('certs/server-key.pem'),
  port: 8443,
});
server.on('denied', ({ name, code, message }) => console.warn(`[denied] ${name} ${code}: ${message}`));
await server.listen();
```

| Option | Default | Description |
|---|---|---|
| `cert`, `key` | required | The server certificate and key (PEM). |
| `port` | `8443` | `0` picks a free port. |
| `host` | all interfaces | The address to bind to. |
| `ca` | — | CA certificate(s) for client certificates. Only used with `requireCA`. |
| `requireCA` | `false` | Also require client certificates to chain to `ca`. They must still be registered. |
| `checkExpiry` | `true` | Refuse client certificates outside their validity period, and close connections (code `4001`) whose certificate expires. Checked on connect and at every heartbeat. |
| `proxyProtocol` | `false` | Expect a PROXY protocol header (version 1 or 2) in front of every connection, as sent by nginx with `proxy_protocol on;`, and take the client's `address` from it. Connections without a valid header are dropped and reported through `'error'`. Listen on a local address only, because the header is trusted as given. |
| `proxyHeaderTimeout` | `10000` | With `proxyProtocol`, how long a connection may take to send its header, in ms. |
| `web` | `false` | Also serve the web page on the same port, for an admin who signs in with a password and an authenticator app. Without it, HTTP requests get `426 Upgrade Required`. See [The web page](operations.md#the-web-page). |
| `webDir` | the registry's folder | Where the web admin's `web-*.json` files are kept. |
| `webSessionTtl` | `2592000000` | How long a web sign-in lasts, in ms (30 days). |
| `registryPath` | `$GORI_REGISTRY` or `~/.gori/registry.json` | The registry file. |
| `registryPollInterval` | `1000` | How often (ms) to check the registry file for changes. |
| `maxHops` | `8` | The hop limit for events and requests. |
| `rateLimit` | `{ rate: 50, burst: 100 }` | The default per-agent rate limit for events, requests, advertisements and `agents()` calls. `false` disables it. Registry `limits` override it per agent. |
| `maxPayload` | `1048576` | The largest frame accepted, in bytes. |
| `maxSubscriptions` | `1000` | Topics one connection may subscribe to, not counting its inbox. |
| `maxOpenRequests` | `1000` | Requests one agent may have waiting for a reply, per network. |
| `maxBufferedBytes` | `16777216` | A connection with more unsent data than this (16 MiB) is dropped as a slow consumer. |
| `heartbeatInterval` | `30000` | How often (ms) to ping connections. Connections that don't answer are dropped. |

| Method | Description |
|---|---|
| `listen(): Promise<{ address, family, port }>` | Loads the registry and starts listening. |
| `address()` | The bound address, or `null`. |
| `reloadRegistry()` | Re-reads the registry now, instead of waiting for the next poll. If the file is invalid, the server keeps the previous contents and emits `error`. `gori serve` calls this on `SIGHUP`. |
| `close(): Promise<void>` | Closes all connections (code `1001`) and stops. |
| `registry` | The server's `Registry` instance. Treat it as read-only, and change the file instead. |
| `agent` | The built-in server agent. Its `id` is the fingerprint of the server certificate. |

| Event | Arguments |
|---|---|
| `listening` | address |
| `connect` | `{ id, name, network, certExpiresAt, address }` |
| `disconnect` | `{ id, name, network, code, reason }` |
| `denied` | `{ id, name, network, code, message }`: a frame was refused with `FORBIDDEN`, `RATE_LIMITED`, `HOP_LIMIT`, `SUBSCRIPTION_LIMIT` or `REQUEST_LIMIT`, or the connection was dropped as a slow consumer (`SLOW_CONSUMER`). |
| `registryReload` | none. Emitted after each successful reload. |
| `registryChange` | `{ by: { id, name }, network, method, agents }`: an admin changed the registry through `gori`. `agents` lists the names of the agents changed. |
| `webSetup` | `{ token, url }`: with `web`, the web admin isn't set up, and `url` is the one-time setup link. Emitted after `listen()`, and again after `gori web reset`. |
| `web` | `{ type, address, reason?, detail? }`: the web admin's `setup`, `login` or `logout`; a failed `setup-failed` or `login-failed`, with the `reason`; a `register`, `unregister`, `rename`, `networks`, `permissions`, `grant-admin` or `revoke-admin` change of an agent; or a `group` change or `remove-group`. The `detail` names the agent or group and, for `rename`, `networks`, `permissions` and `group`, what changed. |
| `error` | `Error` |

On each reload, the server:
- disconnects clients that were removed, or removed from their network, with code `4003`,
- drops subscriptions the new rules don't allow,
- announces renamed agents.

---
### Encryption

All traffic between agents and the server is encrypted with TLS, and both sides check each other's
certificates. The server only accepts registered client certificates. Each client checks the
server against `ca`, or against the pinned `serverFingerprint`. Encryption is not end-to-end: the
server decrypts every message to route it, so whoever runs the server can read all traffic. The
server never writes messages to disk. The registry file holds only fingerprints, names and rules.

### Running behind a reverse proxy

The server reads each agent's client certificate from its own TLS connection. A proxy that
terminates TLS hides that certificate, and every agent is then refused with `NO_CLIENT_CERT`. A
proxy must pass connections through at the TCP level instead; with nginx, that is the `stream`
module, not `http`:

```nginx
stream {
    server {
        listen 443;
        proxy_pass 127.0.0.1:8443;   # gori serve --host 127.0.0.1 --port 8443
    }
}
```

To share port 443 with websites, the `stream` block routes by hostname, and the websites' server
blocks move to an internal port. [Behind a reverse proxy](operations.md#behind-a-reverse-proxy) in
the operations guide walks through it step by step. If the proxy sends PROXY protocol headers
(nginx: `proxy_protocol on;`), run gori with `--proxy-protocol` (the `proxyProtocol` option); see
[Real client addresses](operations.md#real-client-addresses).

---

## 13. Registry

The registry is a JSON file. Edit it with the CLI, or with the `Registry` class in scripts. A
running server notices changes within `registryPollInterval`.

```js
const { Registry } = require('gori-server');
new Registry('./gori-registry.json').update((registry) => {
  registry.add({ fingerprint, name: 'translator', networks: ['research'], groups: ['workers'] });
  registry.allow('translator', 'call', ['search:*']);
}); // loads, changes and saves under the lock; the server picks it up
```

- **Use `update()` to change the file.** It holds a lock file (`<registry>.lock`) while it loads,
  changes and saves. The CLI and the server's `gori` agent use the same lock, so none of them
  overwrites another's change. A lock older than 10 s is treated as left over from a crash and
  taken over.
- **Writes are atomic.** The file is replaced in one step, and nothing is lost if the process dies
  mid-write.
- **Permissions:** a new file is created readable by its owner only (mode 0600). An existing
  file keeps its permissions.

| Method | Description |
|---|---|
| `new Registry(file?)` | `file` defaults to `$GORI_REGISTRY` or `~/.gori/registry.json`. |
| `load(): this` | Reads the file. A missing file is treated as an empty registry. Throws on invalid content. |
| `save()` | Writes the file atomically (temp file, then rename). |
| `get(fingerprint)`, `getByName(name)`, `resolve(nameOrFingerprint)` | Look up an entry. Return `undefined` if there's no match. |
| `list()` | All entries. |
| `add({ fingerprint, name, networks, groups?, admin?, registeredBy? }, { force? })` | Registers a certificate. Names must be 1–64 characters of `[A-Za-z0-9._-]`, start with a letter or digit, be unique, and not be `gori`. `force` replaces an existing entry for the same fingerprint but keeps its rules, groups, limits and admin flag unless given. |
| `remove(nameOrFingerprint)` | Unregisters. Returns the removed entry. |
| `addNetwork(nameOrFingerprint, network)` | Adds a network to an agent. |
| `removeNetwork(nameOrFingerprint, network)` | Removes a network from an agent. Removes the agent itself if that was its last network, and returns `true` if so. |
| `setAdmin(nameOrFingerprint, admin)` | Grants (`true`) or revokes (`false`) the admin privilege. |
| `rename(nameOrFingerprint, name)` | Renames an agent and keeps everything else. Its old name stays reserved for its certificate, like a removed agent's (see `retired()`). Rules that name it are not changed; see `renameReferences()`. Connected agents are announced under the new name on the next reload. Returns the renamed entry. |
| `renameEffects(from, to)` | How renaming agent `from` to `to` bears on the rules of agents and groups, which match agents by name: `{ exact, stops, starts }`, each a list of `{ subject, kind, pattern }` (subject is an agent's name or `@group`). `exact` patterns name `from`; `stops` are wildcards that match `from` but not `to`; `starts` match `to` but not `from`. Call it before `rename()`. |
| `renameReferences(from, to)` | Changes the `call`, `send` and `from` patterns, of agents and groups, that name agent `from` exactly to name `to`. Wildcards are left alone. Returns the changed rules as `"<subject> <kind>"`. |
| `rekey(nameOrFingerprint, fingerprint)` | Moves an agent to a new certificate, keeping its name, networks, groups, rules, limits and admin flag. Connections using the old certificate are closed (code `4003`) on the next reload. Returns the moved entry. |
| `retired(name)` | `{ fingerprint, retiredAt }` if the name belonged to a removed client. Admins can't give it to another certificate; `add()` (offline) reuses it. |
| `update(change, { timeout? })` | Loads the file, calls `change(registry)` and saves, under the lock. Returns what `change` returns. Throws an error with code `REGISTRY_LOCKED` if the lock isn't free within `timeout` ms (default 5000). |
| `withLock(fn, { timeout? })` | Runs `fn(registry)` under the lock, for when you load and save yourself. |
| `allow(subject, kind, patterns, { replace? })` | `subject` is an agent name or fingerprint, or `@group`. `kind` is `publish`, `subscribe`, `call`, `send` or `from`. Adds the patterns, or replaces the rule with `replace`. `patterns: null` removes the rule (unrestricted); `[]` allows nothing. |
| `disallow(subject, kind, patterns)` | Removes patterns from a rule. |
| `join(group, names)`, `leave(group, names)`, `removeGroup(group)` | Group membership. |
| `listGroups()` | `[{ name, allow, members }]` |
| `setLimits(nameOrFingerprint, { rate, burst } \| null)` | Per-agent rate limit. `null` restores the server default. |
| `policy(fingerprint)` | The effective `Policy` (agent rules merged with its groups' rules), with `rules`, `canPublish(topic)`, `canSubscribe(topic)`, `canCall(targetEntry, method)`, `canSend(targetEntry)` and `accepts(callerEntry)`. |

The file format:

```json
{
  "version": 1,
  "groups": { "workers": { "allow": { "publish": ["status.*"] } } },
  "clients": {
    "<fingerprint>": {
      "name": "translator",
      "networks": ["research"],
      "registeredAt": "2026-11-14T09:00:00.000Z",
      "groups": ["workers"],
      "allow": { "call": ["search:*"] },
      "limits": { "rate": 5, "burst": 20 },
      "admin": true,
      "registeredBy": "<fingerprint of the admin that registered it over the network>"
    }
  },
  "retired": { "old-helper": { "fingerprint": "<its fingerprint>", "retiredAt": "2026-11-20T10:00:00.000Z" } }
}
```

---

## 14. CLI

`npx gori <command>`, or `gori <command>` when the package is installed globally. Every command
accepts `--registry <file>`.

| Command | Description |
|---|---|
| `gen-cert <prefix> [--cn <name>] [--san DNS:a,IP:1.2.3.4] [--days 365]` | Creates a self-signed EC certificate: `<prefix>.pem` and `<prefix>-key.pem`. Prints the fingerprint. Requires `openssl`. |
| `fingerprint <cert.pem>` | Prints a certificate's SHA-256 fingerprint. |
| `register <cert.pem \| fingerprint> --name <name> --network <net> [--network …] [--group …] [--admin] [--force]` | Authorizes a certificate. `--admin` makes it an admin. Given a file, it prints when the certificate expires, and warns if that's within 30 days or already past. |
| `admin grant <name>` / `admin revoke <name>` | Grants or revokes the admin privilege. |
| `unregister <name \| fingerprint \| cert.pem>` | Revokes it. Connected sessions are dropped. |
| `rename <name \| fingerprint> <new-name> [--keep-rules]` | Renames an agent and keeps everything else; its old name stays reserved for its certificate. Changes rules of other agents and groups that name it exactly, unless `--keep-rules`, and warns about wildcard patterns that stop or start matching it. See [managing the registry](operations.md#manage-the-registry-on-a-running-server). |
| `rekey <name> <new-cert.pem \| fingerprint>` | Moves an agent to a new certificate and keeps everything else; see [rotating certificates](operations.md#rotate-an-agents-certificate). |
| `list [--json]` | Registered clients and groups. |
| `show <name \| fingerprint>` | A client's admin status, groups, rules, effective permissions and limits, and who registered it. |
| `allow <name \| @group> <kind> <pattern…> [--replace]` | Adds patterns to a rule. |
| `allow <name \| @group> <kind> --any \| --none` | `--any` removes the rule (unrestricted); `--none` allows nothing. |
| `disallow <name \| @group> <kind> <pattern…>` | Removes patterns from a rule. |
| `group join <group> <name…>` / `group leave <group> <name…>` / `group remove <group>` | Group membership. |
| `limit <name> --rate <n> --burst <n>` / `limit <name> --default` | Per-agent rate limit. |
| `serve --cert <pem> --key <pem> [--port 8443] [--host <addr>] [--ca <pem> [--require-ca]] [--max-hops <n>] [--rate <n> --burst <n>] [--allow-expired] [--proxy-protocol] [--web]` | Runs the server. `--web` also serves the web page; see [The web page](operations.md#the-web-page). `--rate` and `--burst` set the default rate limit per agent. `--allow-expired` turns off the certificate expiry check. `--proxy-protocol` expects a PROXY protocol header on every connection (see [Real client addresses](operations.md#real-client-addresses)). It logs connections, disconnections, reloads, denials and changes made through `gori`. `SIGHUP` reloads the registry; `SIGINT` and `SIGTERM` shut down gracefully. |
| `service install <serve options> [--service <name>] [--force]` | Installs the server as a systemd service that runs `serve` with these options as the current user, enables it at boot and starts it. Run it as a normal user; it uses `sudo` where needed. Running it again replaces the options. See [Install as a service](operations.md#install-as-a-service). |
| `service uninstall \| status [--service <name>]` / `service print <serve options>` | Removes the service (keeping the registry and certificates), shows its status and log, or prints the unit file without installing it. |
| `web set-password` / `web reset` | Changes the web admin's password, or removes the password, authenticator and sign-ins so that the server logs a new setup link. |

Examples of rules:

```bash
gori group join workers writer reviewer
gori allow @workers publish 'status.*'            # workers may only publish status.* topics
gori allow writer call 'search:*' 'planner:ask'    # writer may call any search method, and planner's ask
gori allow executor from planner                   # only planner may call or message executor
gori allow reviewer send --none                    # reviewer may not send direct messages
gori limit writer --rate 5 --burst 20
gori show writer
```

---

## 15. Utilities

| Export | Description |
|---|---|
| `generateCert(prefix, { commonName?, subjectAltNames?, days? })` | What `gori gen-cert` uses. Returns `{ certPath, keyPath, fingerprint }`. |
| `fingerprintFromPem(pem)` | The SHA-256 fingerprint (lowercase hex) of a PEM certificate. |
| `normalizeFingerprint(value)` | Turns `AB:CD:…` or uppercase hex into lowercase hex. Returns `null` if the value isn't a fingerprint. |
| `inboxOf(fingerprint)` | `'_inbox.' + fingerprint`. |
| `compileSchema(schema)` | The built-in validator: returns `(value) => string[] \| null`. |
| `defaultRegistryPath()` | `$GORI_REGISTRY`, otherwise `~/.gori/registry.json` (an absolute path). |
| `PROTOCOL_VERSION` | The wire protocol version this client speaks (`1`). |
| `CloseCode` | `{ NORMAL: 1000, GOING_AWAY: 1001, SUPERSEDED: 4000, EXPIRED: 4001, REVOKED: 4003 }` |
| Error classes | `GoriError`, `AuthError`, `NotConnectedError`, `ConnectionClosedError`, `TimeoutError`, `UnreachableError`, `RemoteError`, `CancelledError`, `ForbiddenError`, `LimitError` |

## 16. Limits and constants

| Limit | Value |
|---|---|
| Topic length | 1–256 characters, not starting with `_` |
| Method name length | 1–128 characters |
| Agent name | 1–64 characters of `[A-Za-z0-9._-]`, starting with a letter or digit, not a 64-character hex string, and not `gori` in any case |
| Network name length | 1–128 characters |
| Description length (agent or method) | 4096 characters |
| Methods advertised per agent | 512, and at most 256 KiB of JSON for the description and all method specs |
| Message size | 1 MiB by default (`maxPayload` on both sides) |
| Request timeout | 1 ms to 2³¹−1 ms (about 24.8 days); default 30 s |
| Hop limit | 8 by default (server `maxHops`) |
| JSON nesting | 128 levels per frame; deeper frames are refused with `BAD_FRAME` |
| Rate limit | 50/s, bursts of 100 by default, per agent, for events, requests, advertisements and `agents()` calls |
| Subscriptions | 1000 topics per connection by default (server `maxSubscriptions`) |
| Waiting requests | 1000 per agent and network by default (server `maxOpenRequests`). A request without a timeout counts for at most an hour. |
| Unsent data | 16 MiB per connection by default (server `maxBufferedBytes`); beyond that the connection is dropped |
| Permission patterns | At most 256 per rule, each at most 256 characters |
| Delivery | At most once, in order per sender connection; no persistence or replay |
