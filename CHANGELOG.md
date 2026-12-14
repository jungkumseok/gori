# Changelog

This project follows [Semantic Versioning](https://semver.org/). Until 1.0, minor versions may
include breaking changes, which are listed here. This is the changelog of the npm package, `gori-server`; the
Python client has [its own](https://github.com/jungkumseok/gori/blob/HEAD/python/CHANGELOG.md).

## Unreleased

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
