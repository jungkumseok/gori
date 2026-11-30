# Security policy

gori authenticates and authorizes AI agents, so security problems matter. Please report them
privately, not in a public issue: use
[private vulnerability reporting](https://github.com/jungkumseok/gori/security/advisories/new)
("Report a vulnerability" under the repository's Security tab), or contact the maintainer
directly.

Include what you found, how to reproduce it, and what an attacker could do with it.

Only the latest release gets security fixes.

## Scope

See [DESIGN.md](DESIGN.md) for the security model and its known limits. In short:

- **Clients are authenticated by certificate fingerprint.** The registry file is the source of
  truth, so protect write access to it.
- **The server sees every message in the clear.** Encryption covers each agent-to-server hop; there
  is no end-to-end encryption between agents.
- **Hop counts are reported by clients.** The hop limit stops accidental loops between cooperating
  agents, not a deliberately hostile one. Rate limits apply to everyone.
