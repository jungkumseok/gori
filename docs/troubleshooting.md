# Troubleshooting gori

Find your symptom below. Most problems show up in one of three places:
- **The error's `code`:** gori errors always have one.
- **The server's log:** `journalctl -u gori` or the terminal running `gori serve`, which logs every
  connection, refusal and registry change.
- **The client's `'error'` event:** problems that don't belong to any one call arrive here. If you
  don't listen for it, they are printed as Node.js warnings instead, such as
  `(node:1234) ForbiddenError: "alice" may not publish to "x"`. Add
  `client.on('error', (err) => …)` to handle them.

For how things are meant to work, see the [API reference](API.md).

## An agent can't connect

`connect()` rejects. Start with the error's `code`:

| Code | Cause | Fix |
|---|---|---|
| `DEPTH_ZERO_SELF_SIGNED_CERT`, `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | The client doesn't trust the server's certificate. | Pass the server's certificate, or its CA, as `ca`, or pin it with `serverFingerprint`. Never use `rejectUnauthorized: false` outside tests. |
| `ERR_TLS_CERT_ALTNAME_INVALID` | The host in `url` isn't one of the names in the server's certificate. The message lists the names it has. | Connect with one of those names, or make a server certificate with the right `--san` (for example `--san DNS:hub.example.com,IP:10.0.0.5`). When connecting by IP to a certificate issued for a name, set `servername`. |
| `CERT_HAS_EXPIRED` (from TLS) | The server's certificate has expired. | Give the server a new certificate. See [Rotate the server's certificate](operations.md#rotate-the-servers-certificate). |
| `ECONNREFUSED` | Nothing is listening at that host and port. | Check that the server is running and the port is right. `gori serve --host 127.0.0.1` accepts local connections only. |
| `ECONNRESET` ("socket hang up") | Often a `ws://` URL. gori only speaks TLS. Behind a proxy, the proxy may send PROXY protocol headers (nginx: `proxy_protocol on;`) to a gori without `--proxy-protocol`. | Use `wss://`. Behind such a proxy, run gori with `--proxy-protocol`; see [Real client addresses](operations.md#real-client-addresses). |
| `TIMEOUT` (`timed out connecting to the server`) | No answer within `connectTimeout` (10 s), often because of a firewall. | Check the network path to the port. |
| `UNREGISTERED` | The server doesn't know this certificate. The message shows its fingerprint. | Register it (`gori register cert.pem …`). If you did, see [Registered, but still `UNREGISTERED`](#registered-but-still-unregistered). |
| `NETWORK_REQUIRED` | The certificate is registered in several networks, and the client didn't pick one. The message lists them. | Pass `network`. |
| `NETWORK_FORBIDDEN` | The certificate isn't registered in the requested network. | Fix `network`, or add the network: `gori register cert.pem --name … --network a --network b --force`. |
| `CERT_EXPIRED` | The client's certificate has expired. | Make a new certificate and move the agent to it with `gori rekey <name> new.pem`. |
| `CERT_NOT_YET_VALID` | The certificate starts in the future, usually because a clock is wrong. | Fix the clock on the machine that made the certificate, or on the server. Up to 5 minutes of difference is allowed. |
| `NO_CLIENT_CERT` | The server got no client certificate, often because a proxy decrypted the connection. | Pass `cert` and `key`. With a proxy, pass connections through; see [Behind a reverse proxy](operations.md#behind-a-reverse-proxy). |
| `UNTRUSTED_CERT` | The server runs with `--require-ca`, and this certificate isn't signed by its CA. | Use a certificate from that CA. |
| `UNSUPPORTED_PROTOCOL` | The client and the server are different gori versions that speak different protocols. | Upgrade the older side. |
| `SERVER_FINGERPRINT_MISMATCH` | The server's certificate doesn't match `serverFingerprint`. Either the server certificate was rotated, or you're not talking to the server you think. | If it was rotated on purpose, update the pin (`gori fingerprint server.pem`). Otherwise, find out why before connecting. |
| `SERVER_CERT_EXPIRED`, `SERVER_CERT_NOT_YET_VALID` | The pinned server certificate is outside its validity period. | Rotate the server's certificate, and update the pin. |

### Registered, but still `UNREGISTERED`

The server and the CLI are probably using different registry files. Without `--registry` or
`$GORI_REGISTRY`, both use `~/.gori/registry.json` in the home folder of the user that runs them,
so running them as different users, or with `$GORI_REGISTRY` set in only one shell, gives two
different registries. Before version 0.2 the default was `gori-registry.json` in the current
folder; the CLI warns when it finds one there, because it is now ignored.
- **Find the server's file:** it prints it at startup, in
  `listening on wss://… (registry: /path/to/registry.json)`.
- **Use the same file with the CLI:**
  `GORI_REGISTRY=/path/to/registry.json gori list`.
- **Check the certificate:** compare the fingerprint in the error with `gori fingerprint cert.pem`
  for the certificate you registered. An agent can easily be started with a different certificate
  file than you meant.

## An agent gets disconnected

The `disconnect` event and the server's log show a close code:

| Code | Meaning | Reconnects? |
|---|---|---|
| `1001` | The server shut down or restarted. | Yes, automatically. |
| `1006` | The connection was lost: network trouble, a missed heartbeat, or the server dropped a slow consumer (the log says `denied … SLOW_CONSUMER`). | Yes, automatically. |
| `4000` | Another connection with the same certificate joined the same network, and replaced this one. Usually two copies of the same agent are running. | No. |
| `4001` | The certificate expired while connected. | No. Give the agent a new certificate (`gori rekey`). |
| `4003` | Revoked: unregistered, removed from this network, or moved to a new certificate. | No. |

After a `4000`, `4001` or `4003`, the client emits `close` and stops. Start a new client, with a new
certificate if needed.

An agent that is dropped as a slow consumer is receiving faster than it reads. It may be blocking
the event loop, or its handlers may be too slow for the traffic on its topics. Fix the agent, or
raise the server's `maxBufferedBytes`.

## Messages don't arrive

Work through these, from most to least common:
1. **Different networks.** Publisher and subscriber must be in the same network; check
   `client.network` on both.
2. **Too late.** gori doesn't store messages. A subscriber that wasn't connected and subscribed when
   the event was published never gets it.
3. **Your own messages.** A client doesn't receive its own publications unless it was created with
   `echo: true`.
4. **A refused publish.** `publish()` returns nothing. If the server refused it (`FORBIDDEN`,
   `RATE_LIMITED`, `HOP_LIMIT`), the error arrives on the `'error'` event, and the server logs a
   `denied` line.
5. **A dropped subscription.** When the rules change so that an agent may no longer subscribe to a
   topic, the server drops that subscription without telling the client. Check
   `gori show <agent>`.
6. **Topic mismatch.** Topics match exactly: there are no wildcards, and matching is
   case-sensitive. Topics starting with `_` are reserved.
7. **Direct messages.** The receiver needs `await client.subscribe(client.inbox, handler)` after
   connecting. `send()` resolves once the server has delivered the message, whether or not the
   receiver has an inbox handler.

## A request fails

| Error (`err.code`) | Cause | Fix |
|---|---|---|
| `UnreachableError` (`UNREACHABLE`) | The target is offline, unknown, in another network, or misspelled. Names are case-sensitive. | Check `await client.agents()`. To wait for an agent, see the [waitForAgent recipe](API.md#waiting-for-an-agent-to-come-online). |
| `ForbiddenError` (`FORBIDDEN`) | The rules refuse it. The message names the call, such as `"planner" may not call "writer:draft"`. | Check the caller's `call` rule (`gori show planner`) and the target's `from` rule (`gori show writer`). Both must allow the call. |
| `RemoteError` (`METHOD_NOT_FOUND`) | The target has no handler for that method, or doesn't have it yet. | Check the method name. Register handlers with `handle()` before or right after `connect()`. |
| `RemoteError` (`INVALID_INPUT`) | The body doesn't match the method's input schema. | `err.details` lists each problem, such as `$.topic: must be string`. |
| `RemoteError` (any other code) | The handler threw. `err.code` is the code it threw with, or `HANDLER_ERROR`. | Look at the target agent. `err.details` may say more. |
| `TimeoutError` (`TIMEOUT`) | No reply within the timeout: 30 s by default. | Pass a longer `{ timeout }` for slow work, and stream progress so the caller knows it's alive. Inside a handler, a nested request's timeout is capped at what's left of the outer request. `the deadline of the request being handled has passed` means it had already run out. |
| `LimitError` (`RATE_LIMITED`) | The caller is sending faster than its rate limit. | Slow down, or raise its limit (`gori limit <agent> --rate … --burst …`). |
| `LimitError` (`HOP_LIMIT`) | The request is more than `maxHops` (8) calls deep. Usually agents are calling each other in a loop. | Look at the chain: each handler's `ctx.header.traceId`, `parentId` and `hops` show who called whom. |
| `LimitError` (`REQUEST_LIMIT`) | The caller already has 1000 requests waiting for replies. | Wait for replies before sending more, or check for requests that never get answered. |
| `NotConnectedError` (`NOT_CONNECTED`) | The client is disconnected, perhaps while it reconnects. | Retry after the `connect` event. Nothing is buffered while disconnected. |
| `ConnectionClosedError` (`CONNECTION_CLOSED`) | The client was closed while the request was waiting. | — |
| `AbortError` or `CancelledError` (`CANCELLED`) | The request's `signal`, or the request being handled, was cancelled. | Expected when you cancel. |

On the handler side, `ctx.signal` aborts when the caller cancels or gives up. After that, the
handler's reply is dropped. Pass `ctx.signal` to the LLM or HTTP calls the handler makes.

## Discovery shows less than expected

- **An agent shows no methods.** It's offline (`online: false`), or the viewer isn't allowed to
  call any of its methods. `agents()` only lists methods the viewer may call: check its `call`
  rule and the target's `from` rule.
- **There's no description.** Descriptions come from a connected agent, so offline agents have none.
- **An admin can't see `gori`.** Check, in order:
  1. The agent really is an admin: `gori show <agent>` says `admin: yes`.
  2. If the agent has a `call` rule, it must allow `gori:*`, or the specific `gori` methods.
  3. The agent's code doesn't filter `gori` out of `agents()`. `gori` is listed first, and has no
     method an agent would expect by habit, such as `run`.
  4. `gori` never appears in presence events, so a list built only from presence events misses it.
     Call `agents()` again instead.

## Managing the registry

- **`the registry … is locked by another process`** (CLI), or **`REGISTRY_BUSY`** (from `gori`).
  Another command is changing the registry. Retry. A lock file (`<registry>.lock`) left by a
  crashed process is taken over after 10 s.
- **`registry reload failed, keeping previous contents: …`** in the server log. The file is
  invalid, usually after a hand edit. The message says what's wrong, and the server keeps using the
  last good contents until it's fixed.
- **`name "…" is already taken`.** Names are unique across the whole registry, in every network.
- **`gori` refused a change with `FORBIDDEN`.** The message says which rule:
  - **`may not publish more than you may`, or `subscribe`, `call`, `message`:** an admin can't give
    an agent more than it has itself.
  - **`is also in other networks`:** that agent's rules apply in other networks too. Change it
    offline.
  - **`is an admin`:** admins can only be changed offline.
  - **`the "from" rule of … can only be narrowed`:** loosening who may reach an agent is
    offline-only.
  - **`the name … belonged to another certificate`:** a removed agent's name stays reserved for its
    certificate. Reuse it offline with `gori register`.
  - **`you can only add agents to groups you are in`:** self-explanatory.
  - **`would accept calls and messages from … but not from you`:** the new name or group would get
    the agent through another agent's `from` rule.
- **`ALREADY_REGISTERED` from `gori`.** The certificate is already registered: in this network, or
  in another one, where only offline registration can add it.

## Running the server

- **`listen EADDRINUSE`:** something else uses the port. Pick another with `--port`, or stop the
  other process.
- **`listen EACCES`:** ports below 1024 need privileges. Use a higher port, a proxy, or
  `AmbientCapabilities=CAP_NET_BIND_SERVICE` in systemd.
- **The server's memory keeps growing:** look for `denied … SLOW_CONSUMER` lines, and for agents
  with thousands of subscriptions or waiting requests. Load testing hasn't been done yet (see
  [Capacity](operations.md#capacity)), so report what you find.

Still stuck? Open an issue with the server's log lines around the problem, the error's `code` and
`message`, and the gori version on both sides. For security problems, see
[SECURITY.md](../SECURITY.md) instead.
