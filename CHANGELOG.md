# Changelog

This project follows [Semantic Versioning](https://semver.org/). Until 1.0, minor versions may
include breaking changes, which are listed here. This is the changelog of the npm package, `gori-server`; the
Python client has [its own](https://github.com/jungkumseok/gori/blob/HEAD/python/CHANGELOG.md).

## 0.4.0

Security:

- **Requires `ws` 8.23 or later,** which fixes a high-severity advisory
  ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)): a client could exhaust
  the server's memory by making it answer pings without limit. Earlier gori-server versions allowed
  `ws` versions with the bug; reinstalling them may pick up a fixed `ws`, but upgrading gori-server
  makes sure.

Added:

- **Web page for an admin:** `gori serve --web` (the server's `web` option) also serves a web page on
  the server's port. The first time, the server logs a one-time setup link, where the admin
  chooses a password and adds the server to an authenticator app; signing in then takes both.
  `gori web set-password` and `gori web reset` change the password or start over. The admin is
  kept in `web-*.json` files next to the registry.
- **The page lists the registered agents,** with which are connected, in which networks, from which
  address and with which methods, filtered by network. It adds agents from a certificate file or a
  fingerprint, and removes them, which disconnects them at once. It edits an agent's rules and
  rate limit, showing its groups' rules alongside, changes its networks, grants and revokes admin
  rights, and renames it, also updating the rules that name it. A Groups view creates, edits and
  deletes groups: their members and rules. Editors refuse to save over a change made elsewhere in
  the meantime.
- **`gori rename <agent> <new-name>`** renames an agent and keeps its old name reserved for its
  certificate. It also changes the rules of other agents and groups that name it exactly, unless
  `--keep-rules`, and warns about wildcard patterns that stop or start matching it. The registry
  has `rename()`, `renameEffects()` and `renameReferences()` for the same.
- New server events: `webSetup`, with the setup link, and `web`, for each setup, sign-in, failed
  sign-in, sign-out, agent added, removed or renamed, change of an agent's networks, rules, limits
  or admin rights, and group changed or deleted.
- A new dependency, `qrcode-generator`, without dependencies of its own, draws the setup QR code.

## 0.3.0

Added:

- **PROXY protocol support:** `gori serve --proxy-protocol` (the server's `proxyProtocol` option)
  accepts connections from a proxy that sends a PROXY protocol header, version 1 or 2, such as
  nginx with `proxy_protocol on;`. Without it, such connections failed in the TLS handshake. The
  server then requires the header on every connection, and logs why when one is missing.
- The server's `connect` event has the client's `address`, and `gori serve` logs it as `from=`.
  With `--proxy-protocol`, it is the address from the header.

## 0.2.0

Breaking:

- **The default registry is now `~/.gori/registry.json`,** instead of `gori-registry.json` in the
  current folder. `$GORI_REGISTRY` and `--registry` still take precedence. This applies to the CLI,
  `gori serve`, `PubsubServer` and `new Registry()`. A new registry folder is created readable by
  its owner only. The CLI warns when it finds a `gori-registry.json` in the current folder,
  because that file is now ignored. To keep using one, move it to `~/.gori/registry.json`, or pass
  `--registry gori-registry.json`.

Added:

- `gori service install`: runs the server as a systemd service that starts at boot, as the current
  user. It takes the same options as `gori serve`, checks them first, and uses `sudo` only where
  needed. `gori service uninstall`, `status` and `print` go with it.

## 0.1.0

First release.

- `PubsubServer` and `PubsubClient`: topic pub/sub, direct messages and RPC over WebSockets with
  mutual TLS. Clients are authorized by certificate fingerprint, in a registry file.
- Networks, inboxes, discovery with JSON Schemas, streamed progress, cancellation and deadlines.
- Per-agent permissions (`publish`, `subscribe`, `call`, `send`, `from`) and groups.
- Loop protection with trace headers and a hop limit, and per-agent rate limits.
- Admins can manage their network over the network through the built-in `gori` agent.
- Resource limits against misbehaving clients: frame depth, slow consumers, subscription and
  open-request caps, advertisement size.
- Certificate expiry checks on both sides.
- Wire protocol version 1, negotiated with the `v` query parameter, and specified in
  `docs/PROTOCOL.md`.
- The `gori` CLI: certificates, registration, `rekey` for certificate rotation, rules, groups,
  admins, limits, and `serve`.
- Documentation: a getting-started tutorial, the API reference, an operations guide and a
  troubleshooting guide, and the protocol specification.

Known limitations:

- **Not load-tested yet.** Throughput, memory over long uptimes and behavior with thousands of
  agents haven't been measured.
- **One server, no persistence.** Delivery is at most once.
- **The server is Node.js only.** Clients exist for Node.js and Python.
