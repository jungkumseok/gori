# Changelog

This is the changelog of the Python client. It follows [Semantic Versioning](https://semver.org/);
until 1.0, minor versions may include breaking changes, which are listed here.

## 0.1.0

First release.

- `gori.Client`, an asyncio client for gori servers: topic pub/sub, direct messages, and RPC
  with streamed progress, cancellation and deadlines.
- Request handlers with JSON Schema input validation, advertised for discovery.
- Trace propagation through nested calls, with `contextvars`.
- Automatic reconnection, with subscriptions and advertisements restored.
- Server verification by CA or by pinned fingerprint, with a validity check of pinned
  certificates.
- Speaks wire protocol version 1, and works with servers from the npm package `gori-server` 0.1.0.
- Tested against the Node.js server and client. CI runs the tests on Python 3.10 to 3.13.
