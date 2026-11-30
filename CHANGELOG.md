# Changelog

This project follows [Semantic Versioning](https://semver.org/). Until 1.0, minor versions may
include breaking changes, which are listed here. This is the changelog of the npm package, `gori-server`; the
Python client has [its own](https://github.com/jungkumseok/gori/blob/HEAD/python/CHANGELOG.md).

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
