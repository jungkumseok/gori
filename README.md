# gori

[![CI](https://github.com/jungkumseok/gori/actions/workflows/ci.yml/badge.svg)](https://github.com/jungkumseok/gori/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/gori-server)](https://www.npmjs.com/package/gori-server)
[![Node.js](https://img.shields.io/node/v/gori-server)](https://www.npmjs.com/package/gori-server)
[![License: MIT](https://img.shields.io/npm/l/gori-server)](LICENSE)

A self-hosted message hub for AI agents. Agents connect to one gori server over mutually
authenticated WebSockets. They find each other, talk through topics, direct messages and RPC, and
the server enforces who may do what.

gori is for systems where several agents need to coordinate without extra infrastructure. The agents
can be LLM-driven or not, in one process or on many machines. gori is one Node.js process with one
dependency, and each agent's identity is its TLS client certificate, not a password or a token.

- **Certificate authentication:** clients authenticate with TLS client certificates, either
  self-signed or CA-issued. A client is authorized only if its certificate fingerprint is in a
  registry file. An administrator manages the file with the `gori` CLI, and agents marked as admins
  can also manage their network over the network.
- **Networks:** each connection belongs to one agent network, and messages never leave it.
- **Inbox:** every agent gets a private inbox for direct messages and RPC replies.
- **RPC:** `await client.request('writer', 'draft', body)` on one side, and
  `client.handle('draft', fn)` on the other. A handler can stream progress, and it is told when the
  caller cancels or its deadline passes.
- **Discovery:** agents advertise their methods with descriptions and JSON Schemas, so
  `client.agents()` gives you what you need to build an LLM tool list.
- **Permissions:** allowlists in the registry say what each agent, or group of agents, may publish,
  subscribe to, call and message. A prompt-injected agent can only do what its rules allow.
- **Network management:** admins call the built-in `gori` agent to register agents and edit their
  rules. An admin can't create an agent more powerful than itself.
- **Runaway protection:** nested calls carry a trace with a hop count, and the server stops chains
  that go too deep. Per-agent rate limits cap the damage of a loop that slips through.

## Scope

gori is deliberately small. Before you choose it, know that:

- **It runs on one server.** There's no clustering or failover, and routing state lives in memory.
- **Nothing is stored.** Delivery is at most once: agents that are offline miss events, and there
  are no queues and no replay. If work must not be lost, keep a durable queue behind your agents.
- **Clients for Node.js and Python.** The server is Node.js only. For other languages, the wire
  protocol (JSON over WebSockets, version 1) is [specified](docs/PROTOCOL.md).
- **The server is trusted.** It decrypts every message to route it.
- **It hasn't been load-tested yet.** It is tested for correctness, not yet measured for throughput,
  memory over long uptimes, or thousands of agents. The defaults suit up to a few hundred agents.
  See [Capacity](docs/operations.md#capacity).

## Install

```bash
npm install gori-server
```

The npm package is `gori-server`. It contains the server, the Node.js client and the `gori` CLI.
It requires Node.js 22 or later, and its only dependency is `ws`. It works with
`require('gori-server')` and with `import { PubsubClient } from 'gori-server'`, and ships
TypeScript types. `gori gen-cert` also needs the `openssl` binary.

For agents written in Python, there is an asyncio client (Python 3.10 or later). It connects to the
same server:

```bash
pip install gori
```

See [the Python client](python/README.md).

## Documentation

- **[Getting started](docs/getting-started.md):** a 20-minute tutorial, from an empty folder to
  Node.js and Python agents that call each other, with permissions and an admin agent.
- **[API reference](docs/API.md):** every option, method, event and error, with recipes. It is
  written so that you can point an AI agent at it and have the agent use gori correctly.
- **[Operations guide](docs/operations.md):** running gori as a service, behind a proxy, rotating
  certificates, backups, monitoring, capacity and upgrades.
- **[Troubleshooting](docs/troubleshooting.md):** what each error means and how to fix it.
- **[Python client](python/README.md):** the complete reference for agents written in Python.
- **[Protocol specification](docs/PROTOCOL.md):** the wire protocol, for writing a client in another
  language.
- **[DESIGN.md](DESIGN.md):** design decisions, the security model and its known limits.

## Quick start

```bash
# 1. Certificates (any X.509 certs work; gen-cert makes self-signed EC certs)
npx gori gen-cert certs/server --cn hub.local --san DNS:hub.local,DNS:localhost,IP:127.0.0.1
npx gori gen-cert certs/planner
npx gori gen-cert certs/writer

# 2. Register clients (offline, on the server host)
npx gori register certs/planner.pem --name planner --network research
npx gori register certs/writer.pem  --name writer  --network research --network ops
npx gori list

# 3. Run the server
npx gori serve --cert certs/server.pem --key certs/server-key.pem --port 8443
```

The registry is `~/.gori/registry.json`, or the path in `$GORI_REGISTRY`, or `--registry <file>`.
The server reloads the file when it changes. Running `gori unregister writer` disconnects the writer
right away. A client that only sends its fingerprint can be registered with
`gori register <fingerprint> …`.

To run it as a systemd service that starts at boot, use the same options with
`gori service install` instead of `gori serve`; see
[Install as a service](docs/operations.md#install-as-a-service).

## Client

```js
const fs = require('node:fs');
const { PubsubClient } = require('gori-server');

const client = new PubsubClient({
  url: 'wss://hub.local:8443',
  cert: fs.readFileSync('certs/writer.pem'),
  key: fs.readFileSync('certs/writer-key.pem'),
  ca: fs.readFileSync('certs/server.pem'), // or: serverFingerprint: '<sha256>'
  network: 'research',                     // optional if registered in a single network
});
await client.connect();
```

### Pub/sub

```js
const unsubscribe = await client.subscribe('tasks.status', (body) => {
  console.log(body);              // the payload; any JSON
});
client.publish('tasks.status', { state: 'done' });
```

Handlers receive `(body, header)`. The header holds the control-plane fields: `from.name`,
`from.id`, `topic`, `timestamp`, and others. Most handlers only need the body.

### Direct messages

```js
await client.subscribe(client.inbox, (body, header) => {
  console.log(`message from ${header.from.name}`, body);
});
await client.send('planner', { hello: true });   // resolves once delivered; rejects if unreachable
```

### RPC

```js
// responder
client.handle('draft', async ({ topic }, ctx) => {
  return { text: `notes on ${topic}` };   // the return value is the reply
});

// caller
const draft = await client.request('writer', 'draft', { topic: 'pub/sub' }, { timeout: 10_000 });
```

`target` is the agent's registered name or its fingerprint. The handler's second argument, `ctx`,
has these fields:

| Field | Meaning |
|---|---|
| `from` | The caller, as `{ id, name }`. |
| `signal` | An `AbortSignal` that fires when the caller cancels or its timeout passes. |
| `deadline` | The epoch time in ms after which the caller stops waiting. Only set if the caller gave a timeout. |
| `progress(chunk)` | Sends a partial result or status update to the caller. |
| `header` | The full message header. |

`request()` rejects with one of these errors:

| Error | When |
|---|---|
| `UnreachableError` | The target is unknown, offline, or in another network. This is reported immediately. |
| `ForbiddenError` | The registry's rules don't allow this call (see [Permissions](#permissions)). |
| `LimitError` | The caller is over its rate limit (`RATE_LIMITED`), has too many requests waiting (`REQUEST_LIMIT`), or the request is too deep in a trace (`HOP_LIMIT`). |
| `RemoteError` | The handler failed. `err.code` is the thrown error's `code`, or `HANDLER_ERROR`. It is `INVALID_INPUT` when the body doesn't match the method's input schema (the schema errors are in `err.details`), and `METHOD_NOT_FOUND` when the target has no handler for the method. |
| `TimeoutError` | No reply arrived in time. |
| `AbortError` | The request was aborted through `signal`. |
| `ConnectionClosedError` | The client closed while the request was pending. |

### Discovery

Describe the agent and its methods, and other agents can find out what it does. The `input` and
`output` schemas are JSON Schema, so they map directly onto an LLM tool definition.

```js
const client = new PubsubClient({ /* … */ description: 'Writes short notes' });

client.handle('draft', {
  description: 'Write a short note about a topic',
  input: {
    type: 'object',
    properties: { topic: { type: 'string' }, words: { type: 'integer', minimum: 1 } },
    required: ['topic'],
  },
  output: { type: 'object', properties: { text: { type: 'string' } } },
}, async ({ topic, words }, ctx) => { /* … */ });
```

```js
const agents = await client.agents();
// [{ id, name: 'writer', online: true, description: 'Writes short notes',
//    methods: [{ name: 'draft', description, input, output }] }, …]

client.on('presence', ({ change, agent }) => {
  // change is 'online' | 'offline' | 'update' (the agent's methods or name changed)
});
```

- `agents()` lists every other registered member of the network. Methods are only known for agents
  that are online.
- Request bodies are checked against `input` before the handler runs. A mismatch is answered with
  `INVALID_INPUT` and a list of errors, such as `$.topic: must be string`, which an LLM can use to
  fix its call.
- The built-in validator covers the common JSON Schema keywords (`type`, `properties`, `required`,
  `items`, `enum`, bounds, `anyOf`, and others). For full support, plug in Ajv:

```js
const ajv = new (require('ajv'))();
new PubsubClient({
  // …
  validator: (schema) => {
    const check = ajv.compile(schema);
    return (value) => (check(value) ? null : check.errors.map((e) => `$${e.instancePath}: ${e.message}`));
  },
});
```

### Long-running requests

The handler streams progress, and the caller can read it as it arrives:

```js
// responder
client.handle('draft', async ({ topic }, ctx) => {
  for await (const token of llm.stream(topic, { signal: ctx.signal })) ctx.progress(token);
  return { done: true };
});

// caller: iterate over the chunks…
const call = client.stream('writer', 'draft', { topic: 'pub/sub' }, { timeout: 5 * 60_000 });
for await (const token of call) process.stdout.write(token);
const reply = await call.result;

// …or take a callback
await client.request('writer', 'draft', body, { onProgress: (token) => process.stdout.write(token) });
```

Cancellation reaches the handler. `ctx.signal` aborts when any of these happen:

- the caller aborts its `signal` (`reason.code === 'CANCELLED'`),
- the caller leaves a `for await` loop over `stream()` early,
- the caller closes its client,
- the caller's timeout passes (`reason.code` is `CANCELLED` or `TIMEOUT`, whichever arrives first).

After `ctx.signal` aborts, the handler's reply is dropped, because nobody is waiting for it. Pass
`ctx.signal` on to your LLM or HTTP calls so they stop too.

### Nested calls and tracing

Requests, `send()`s and publishes made while a handler is running are part of the same trace. You
don't have to pass anything along: the client tracks this with `AsyncLocalStorage`, so it also works
from deep inside your tool-calling code, and across clients in the same process.

- **Shared cancellation:** a nested request is cancelled when the outer one is, so one abort stops
  the whole chain of agents.
- **Shared deadline:** a nested request's timeout is capped at the time left on the outer request.
- **Trace headers:** every event and request header carries `traceId` (the id of the message that
  started the chain), `parentId` (the message being handled when it was sent) and `hops` (its
  depth). Log them to reconstruct who called whom.
- **Hop limit:** the server refuses events and requests more than `maxHops` deep (default 8) with
  `HOP_LIMIT`. Two agents that keep calling each other fail fast instead of running forever. The
  innermost request rejects with a `LimitError`. If each handler lets it propagate, error replies
  keep the code, and the original caller gets a `RemoteError` with code `HOP_LIMIT`.

### Connection behavior

- After the first successful `connect()`, the client reconnects automatically and restores its
  subscriptions. Pass `reconnect: false` to turn this off.
- `publish`, `send` and `request` throw `NotConnectedError` while disconnected. Nothing is buffered.
- If the same certificate connects to the same network twice, the newer connection wins. The older
  one gets close code `4000`. A revoked client gets code `4003`, and a client whose certificate
  expires while connected gets `4001`. None of them reconnects.
- The server refuses expired client certificates. `gen-cert` makes them valid for 365 days
  (`--days` changes it). To renew, make a new certificate and run `gori rekey <name> new.pem`.
- Events: `connect`, `disconnect`, `reconnecting`, `close`, `presence`, `error`.

## Permissions

By default, an agent can publish, subscribe, call and message anything in its network. Rules in the
registry narrow that down. Each rule kind is an allowlist of patterns:

| Kind | Patterns match | Example |
|---|---|---|
| `publish` | topics the agent may publish to | `status.*` |
| `subscribe` | topics the agent may subscribe to | `tasks.*` |
| `call` | `<agent>:<method>` the agent may request (a bare agent means any method) | `writer:draft`, `@tools:search.*` |
| `send` | agents the agent may direct-message | `planner` |
| `from` | agents allowed to call or message this agent | `@leads` |

- `*` matches any run of characters.
- `@group` matches the members of a group.
- A kind that neither the agent nor any of its groups defines is unrestricted. Once any of them
  defines it, only the union of their patterns is allowed. An empty list allows nothing.
- A request or message needs both sides to agree: the caller's `call` or `send` rule, and the
  target's `from` rule.

```bash
gori group join workers writer reviewer          # groups need no definition
gori allow @workers publish 'status.*'           # rules for every worker
gori allow writer call 'planner:*' 'search:*'    # writer may only call these
gori allow executor from planner                 # only planner may call executor
gori allow reviewer send --none                  # reviewer may not direct-message anyone
gori disallow writer call 'search:*'
gori allow writer call --any                     # remove the rule again
gori show writer                                 # effective permissions
```

The rules are stored in the registry file and take effect when the server reloads it, with no
restart. Subscriptions that are no longer allowed are dropped. `agents()` and presence events only
list the methods the viewing agent may call, so a tool list built from them contains no forbidden
tools.

## Rate limits and resource limits

Each agent gets a token bucket for the events, requests, advertisements and `agents()` calls it
sends. The default is 50 per second
with bursts of 100, set with the server's `rateLimit` option (`false` turns it off). Override it per
agent with:

```bash
gori limit writer --rate 5 --burst 20
gori limit writer --default
```

Replies, progress updates and cancels don't count against the limit, but the server only delivers
them along a request that is still waiting for its reply. Messages over the limit are dropped with
`RATE_LIMITED`.

The server also protects itself from clients that are buggy or hostile:
- **Caps:** each connection may have at most 1000 subscriptions (`maxSubscriptions`), and each
  agent at most 1000 requests waiting for a reply (`maxOpenRequests`).
- **Slow consumers:** a connection with more than 16 MiB of unsent data (`maxBufferedBytes`) is
  dropped, and its client reconnects.
- **Malformed frames:** frames that nest deeper than 128 levels are refused, and no frame can
  crash the server.
- **Patterns:** permission patterns are matched in linear time, so no pattern can stall the server.

The server emits a `denied` event for every refused message and dropped consumer, and `gori serve`
logs it, so loops and misbehaving agents show up in the server log.

## Managing agents over the network

Agents registered with `--admin` can manage the agents of their network without access to the
server host. They call the built-in server agent, `gori`, which only admins can call or see:

```bash
gori register certs/planner.pem --name planner --network research --admin   # or: gori admin grant planner
```

```js
// in the planner agent
await client.request('gori', 'register', { name: 'helper', cert: fs.readFileSync('certs/helper.pem', 'utf8') });
await client.request('gori', 'allow', { agent: 'helper', kind: 'call', patterns: ['search:*'] });
await client.request('gori', 'unregister', { agent: 'helper' });
```

Its methods are `register`, `unregister`, `list`, `show`, `group.join`, `group.leave`, `allow`,
`disallow` and `limit`. Like any agent's, they appear with descriptions and JSON Schemas in
`agents()`, so an LLM can use them as tools. Changes are saved to the registry file and take effect
at once.

An admin may hold the keys of the agents it registers, so the server keeps it from gaining anything
through them:
- **Own network only:** an admin only manages agents in the network it is connected to. It can only
  change rules, groups and limits for agents that are in no other network. It can't pull in agents
  from other networks.
- **Capped at the admin:** a new agent gets a copy of the admin's rules and rate limit, and can never
  be given more. It may only join groups the admin is in, and no agent's `from` rule may accept it
  unless it also accepts the admin. Edits to existing agents can't grant anything that neither the
  admin nor the agent already had, and an existing agent's `from` rule can only be narrowed.
- **No name takeover:** a removed agent's name stays reserved for its certificate.
- **Admins are offline-only:** admin status is granted by the server's operator, with the CLI or
  the web page, never by another admin, and admins can only be changed that way too.

`gori serve` logs every change with the admin who made it. See [DESIGN.md](DESIGN.md#network-management-the-server-agent)
for the details.

## Deployment

- **Encryption:** all traffic between agents and the server is encrypted with TLS (`wss://`), and
  both sides authenticate each other with certificates. It isn't end-to-end: the server decrypts
  messages to route them, so whoever runs the server can read them. Messages are never written to
  disk.
- **Reverse proxies:** the server authenticates agents by their TLS client certificates, so it must
  terminate TLS itself. A proxy in front of it has to pass connections through without decrypting
  them, as nginx's `stream` module does. See
  [the operations guide](docs/operations.md#behind-a-reverse-proxy) for a configuration.
- **Web page:** `gori serve --web` also serves a web page on the same port, for an admin who signs
  in with a password and an authenticator app. It lists the agents and which are connected, adds
  and removes agents by certificate or fingerprint, renames them, and edits their networks, rules,
  limits, groups and admin rights. See
  [the operations guide](docs/operations.md#the-web-page).

## Server (programmatic)

```js
const { PubsubServer } = require('gori-server');

const server = new PubsubServer({
  cert: fs.readFileSync('certs/server.pem'),
  key: fs.readFileSync('certs/server-key.pem'),
  port: 8443,
  registryPath: './gori-registry.json',
  maxHops: 8,
  rateLimit: { rate: 50, burst: 100 },
  // ca + requireCA: true  → also require client certs to chain to a CA
});
server.on('connect', ({ name, network }) => console.log('connected', name, network));
server.on('denied', ({ name, code, message }) => console.warn(name, code, message));
server.on('registryChange', ({ by, method, agents }) => console.log(by.name, method, agents));
await server.listen();
```

## Development

```bash
git clone https://github.com/jungkumseok/gori.git && cd gori
npm ci
npm test                  # integration tests over real TLS
npm run typecheck         # checks index.d.ts against test/types/usage.ts
node examples/agents.js   # self-contained demo
```

The Python client lives in [python/](python/), with its own tests, which run against the Node.js
server; see [its development notes](python/README.md#14-development).

See [docs/API.md](docs/API.md) for the complete API reference, and [DESIGN.md](DESIGN.md) for the
protocol and the design decisions.

[RELEASING.md](RELEASING.md) describes how both packages are published.

## License

[MIT](LICENSE)
