# Operating gori

This guide is for running a gori server that other people's agents depend on. It covers:
- **Setup:** installing gori as a service, managing the registry on a running server, and running
  behind a proxy.
- **Certificates:** rotating them before they expire.
- **Keeping it running:** backups, monitoring, capacity, upgrades, and a security checklist.

For a first try on your own machine, start with [Getting started](getting-started.md).

## What the server keeps

- **Configuration and state:** a gori server is one Node.js process. It has three files: its
  certificate, its private key, and the registry (a JSON file).
- **The registry is the only lasting state.** It lists every agent and its rules.
- **Everything else lives in memory and is rebuilt after a restart.** This covers connections,
  subscriptions, advertised methods and requests in flight. Agents reconnect and resubscribe on
  their own. Requests that were in flight are lost; callers see a timeout or a connection error.

## Install as a service

On Linux with systemd, there are two ways to make the server start at boot and restart if it
crashes:

- **`gori service install`:** one command, and the server runs as your own user. This is the
  simplest choice when the machine, or at least the account, is there for gori.
- **A dedicated system user, set up by hand:** the server can then reach only its own files. Prefer
  this on a machine that other people or services share.

### With `gori service install`

Run it as your normal user, not as root; it calls `sudo` for the steps that need root. It takes the
same options as `gori serve`:

```bash
npm install -g gori-server
mkdir -p ~/gori && cd ~/gori
gori gen-cert server --cn hub.example.com --san DNS:hub.example.com --days 825
gori service install --cert server.pem --key server-key.pem --port 8443
```

It then:

1. **Checks what the server will need:** that the certificate and key belong together, and that
   the registry can be read. It warns if the server certificate expires within 30 days.
2. **Writes `/etc/systemd/system/gori.service`,** which runs `gori serve` with your options as
   you. It uses absolute paths for `node`, gori itself, the certificate, the key and the registry,
   so the service doesn't depend on your shell's `PATH` or current folder, and it works with nvm.
   The unit is sandboxed: the file system is read-only except for the registry's folder. Below
   port 1024, it gets the one capability it needs to listen there.
3. **Enables and starts it,** and checks that it is running. If it isn't, it prints the server's
   log, for example to show that the port is taken.

The registry is the one in `--registry` or `$GORI_REGISTRY`, otherwise `~/.gori/registry.json`,
as for every other command. With the default, the `gori` commands you run as yourself change the
registry the service uses, with no options needed.

```bash
gori service status                                        # systemctl status and recent log lines
gori service print --cert server.pem --key server-key.pem  # the unit file, without installing it
gori service uninstall                                     # keeps the registry and certificates
```

- **Changing options:** run `gori service install` again with the new options. It replaces the
  unit and restarts the server. Do the same after anything that changes a path in the unit: moving
  the files, or upgrading Node.js with nvm and removing the old version.
- **More than one server:** `--service <name>` installs, shows or removes `<name>.service` instead
  of `gori.service`. Give each server its own port and registry.
- **Other units:** it won't replace or remove a unit file it didn't write, such as one set up by
  hand as below, unless you pass `--force`.

### With a dedicated user

The server runs as its own unprivileged user, which owns the registry.

```bash
sudo useradd --system --home /var/lib/gori --shell /usr/sbin/nologin gori
sudo mkdir -p /etc/gori /var/lib/gori
sudo npm install -g gori-server
command -v node                     # the Node.js binary, for the unit file
readlink -f "$(command -v gori)"    # the gori script, for the unit file
```

Put the server certificate and key in `/etc/gori`. Use `gori gen-cert` to make a self-signed pair,
or put a certificate from your CA there instead. The certificate must name the hostname that agents
connect to.

```bash
sudo gori gen-cert /etc/gori/server --cn hub.example.com --san DNS:hub.example.com --days 825
sudo chown -R gori:gori /etc/gori /var/lib/gori
sudo chmod 600 /etc/gori/server-key.pem
```

`/etc/systemd/system/gori.service`:

```ini
[Unit]
Description=gori agent message hub
After=network-online.target
Wants=network-online.target

[Service]
User=gori
Group=gori
Environment=GORI_REGISTRY=/var/lib/gori/registry.json
# Use the two paths printed above. Naming node explicitly avoids depending on PATH.
ExecStart=/usr/bin/node /usr/lib/node_modules/gori-server/bin/gori.js serve --cert /etc/gori/server.pem --key /etc/gori/server-key.pem --port 8443
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
# The registry's directory must be writable: the temp file and the lock file live next to it.
ReadWritePaths=/var/lib/gori

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now gori
journalctl -u gori -f
```

Some notes, for either way:
- **Ports below 1024:** to listen on 443 directly, add `AmbientCapabilities=CAP_NET_BIND_SERVICE`,
  or put a proxy in front (see below). `gori service install` adds it when the port needs it.
- **Stopping:** `SIGTERM` (for example `systemctl stop`) closes every connection with code `1001`,
  waits up to a second, and exits. Agents reconnect when the server comes back.
- **Reloading:** `systemctl reload gori` sends `SIGHUP`, which makes the server re-read the
  registry at once. It also re-reads it on its own within a second of any change.
- **Server options:** `gori serve` accepts `--host`, `--ca` with `--require-ca`, `--max-hops`,
  `--rate`/`--burst` (the default rate limit per agent) and `--allow-expired`. Other options,
  such as `maxSubscriptions` or `maxBufferedBytes`, need the server embedded in your own script
  (`new PubsubServer({...})`); see [PubsubServer](API.md#12-pubsubserver).

## Manage the registry on a running server

Run the CLI as the user the service runs as, with the same registry path, so that file ownership
and permissions stay right. After `gori service install`, that is you, with the registry you
installed it with. With a dedicated `gori` user, a shell alias helps:

```bash
alias gori-admin='sudo -u gori GORI_REGISTRY=/var/lib/gori/registry.json gori'
gori-admin list
gori-admin register /tmp/writer.pem --name writer --network research
gori-admin show writer
```

- **When changes apply:** within about a second, with no restart. The CLI and the server's `gori`
  agent take turns through a lock file, so neither overwrites the other's change.
- **A stuck lock:** if a CLI command reports that the registry is locked, another command is
  running, or one crashed. A lock older than 10 s is taken over automatically.
- **No raw edits:** don't edit the file by hand while the server runs. If you must, write it in one
  go and check that `journalctl` shows `registry reloaded`, not `registry reload failed`. On a
  failed reload the server keeps the previous contents.

## Behind a reverse proxy

The server authenticates agents by their TLS client certificates, so it has to terminate TLS
itself. A proxy must pass connections through without decrypting them. With nginx, that means the
`stream` module. [Running behind a reverse proxy](API.md#running-behind-a-reverse-proxy) has
configurations for a dedicated port and for sharing 443 with websites.

## Certificates

### Watch expiry

The server refuses expired client certificates, and closes connections whose certificate expires
(close code `4001`). That agent then stops until someone gives it a new certificate, so rotate
before that happens:
- **`gori serve`** logs each connection's expiry date: `connect writer network=research
  cert-expires=2027-11-30T00:55:31.000Z`.
- **`gori register` and `gori rekey`** warn when a certificate expires within 30 days.
- **For a given file:**

```bash
openssl x509 -in writer.pem -noout -enddate
```

### Rotate an agent's certificate

The private key never needs to leave the agent's machine.

1. **On the agent's machine,** make a new certificate:
   `gori gen-cert certs/writer-2027`, or get one from your CA.
2. **Copy the new certificate** (not the key) to the server host, or just note its fingerprint
   (`gori fingerprint certs/writer-2027.pem`).
3. **Move the agent to it:**
   `gori-admin rekey writer /tmp/writer-2027.pem`. The agent keeps its name, networks, groups,
   rules and limits, so nothing that refers to it needs to change.
4. **Restart the agent with the new certificate and key.** Its old connection is closed as revoked
   (code `4003`) within a second, and a revoked client doesn't reconnect by itself.

The agent is offline between steps 3 and 4. Do step 4 right after step 3, or script them together.

### Rotate the server's certificate

Agents trust the server through their `ca` option, or by pinning its fingerprint
(`serverFingerprint`).
- **Agents that trust a CA** (the server certificate is signed by that CA, and agents have
  `ca: <CA cert>`): replace `/etc/gori/server.pem` and `server-key.pem`, then
  `systemctl restart gori`. Agents reconnect and accept the new certificate, with no change on their
  side. This is the main reason to use a CA for the server, even a private one.
- **Agents that trust the self-signed server certificate itself** (`ca: server.pem`): `ca` takes a
  list.
  1. Make the new certificate.
  2. Update every agent to trust both, `ca: [oldServerPem, newServerPem]`, and restart them.
  3. Switch the server to the new certificate and restart it.
  4. Later, remove the old certificate from the agents.
- **Agents that pin the fingerprint:** a pin allows exactly one certificate, so the agents and the
  server have to switch at the same time. Prefer `ca` if you expect to rotate.

### Revoke

`gori-admin unregister writer` cuts the agent off within a second. If a private key may have leaked,
unregister the agent, or `rekey` it to a new certificate, right away. There is no separate
revocation list: the registry is the list.

## Backups

Back up the registry file. That's all the lasting state there is.
- **Copying:** writes replace the file in one step, so `cp /var/lib/gori/registry.json backup/` is
  always consistent, even while the server runs.
- **Restoring:** copy the file back. The server reloads it, closes connections of agents that the
  backup doesn't contain, and applies the backup's rules.
- **Keys:** the server's private key is a secret. Back it up separately and securely, or plan to
  issue a new certificate instead.

## Monitoring

`gori serve` writes one line per event to stdout, prefixed with an ISO timestamp:

| Line | Meaning |
|---|---|
| `listening on wss://…:8443 (registry: …)` | Started. |
| `connect <agent> network=<net> cert-expires=<date>` | An agent connected. |
| `disconnect <agent> network=<net> code=<code>` | An agent disconnected. `1000`: it closed; `1001`: server shutdown; `1006`: connection lost; `4000`: replaced by a newer connection; `4001`: certificate expired; `4003`: revoked. |
| `registry reloaded` | The registry was re-read. |
| `registry <method> by <admin> network=<net>: <agents>` | An admin changed the registry through `gori`. This is your audit trail; keep these logs. |
| `denied <agent> network=<net> <code>: <message>` | The server refused something. See below. |
| `error: <message>` | Something went wrong, for example `registry reload failed, keeping previous contents: …`. |

Worth alerting on:
- **Bursts of `denied … HOP_LIMIT`:** agents are calling each other in a loop.
- **Bursts of `denied … RATE_LIMITED`:** an agent is misbehaving, or its limit is too low for its
  job (`gori limit`).
- **`denied … SLOW_CONSUMER`:** an agent isn't reading its messages, and was disconnected so that
  the server doesn't run out of memory.
- **`denied … FORBIDDEN`:** a rule refused an action. Expected now and then; many in a row usually
  mean a misconfigured rule, or an agent trying things it shouldn't, such as a prompt-injected
  agent.
- **`denied … CERT_EXPIRED`:** an agent was cut off because its certificate expired.
- **Any `error:` line.**

For a liveness check, a plain HTTPS request without a client certificate is answered with `426`:

```bash
curl -s --cacert /etc/gori/server.pem -o /dev/null -w '%{http_code}\n' https://hub.example.com:8443/
```

There is no metrics endpoint yet. If you embed the server, its events (`connect`, `disconnect`,
`denied`, `registryChange`) are the hooks for your own metrics.

## Capacity

The defaults are meant for systems of up to a few hundred agents:

| Limit | Default | Set with |
|---|---|---|
| Rate per agent (events, requests, advertisements, directory queries) | 50/s, bursts of 100 | `gori serve --rate --burst`, or per agent with `gori limit` |
| Call chain depth | 8 hops | `gori serve --max-hops` |
| Message size | 1 MiB | `maxPayload` |
| Subscriptions per connection | 1000 | `maxSubscriptions` |
| Requests waiting per agent | 1000 | `maxOpenRequests` |
| Unsent data per connection | 16 MiB, then the connection is dropped | `maxBufferedBytes` |

**gori has not been load-tested yet.** Throughput, latency, memory use over long uptimes, and
behavior with thousands of agents or a mass reconnect after a restart haven't been measured. Some
operations scan the whole registry, such as `agents()`, presence updates and admin checks, and the
registry is re-read in full on every change. Neither should matter at a few hundred agents, but
beyond that, measure before you rely on it. Benchmarks and a soak test are on the
[to-do list](../DESIGN.md#possible-next-steps).

## Upgrades

1. Read the [changelog](../CHANGELOG.md). Until version 1.0, a minor version (0.2, 0.3) may
   include breaking changes.
2. `sudo npm install -g gori-server@<version>`, then `sudo systemctl restart gori`. Agents reconnect.
3. Upgrade the agents' client package too: `gori-server` on npm, `gori` on PyPI. Clients and
   servers negotiate a wire protocol version when they connect. A client whose protocol the server doesn't speak is refused with
   `UNSUPPORTED_PROTOCOL` rather than misunderstood.

## Security checklist

- **The registry is the keys to the kingdom.** Anyone who can write it can register agents and
  change every rule. Only the `gori` user should be able to write it, and the CLI should be run as
  that user.
- **The server's private key** should be readable by the `gori` user only (mode 0600).
- **Run as an unprivileged user,** with the systemd sandboxing options above.
- **Expose only the gori port,** and only to the networks your agents use.
- **Keep `checkExpiry` on** (the default), and rotate certificates before they expire.
- **Use `--ca <ca.pem> --require-ca`** if all your agents' certificates come from a CA you
  control. Then a certificate must be both registered and signed by that CA.
- **Make admins sparingly,** and narrow them with `call` rules. For example,
  `gori allow planner call 'gori:register' 'gori:unregister' 'gori:list' 'writer:*'` lets the
  planner use only those three admin methods. A `call` rule is an allowlist, so it must also name
  every other agent the planner calls (`writer:*` here). Read the `registry … by …` log lines.
- **Give sensitive agents a `from` rule,** so that only the agents that should reach them can.
- **Remember what gori doesn't protect:** the server sees all messages in the clear, and the hop
  limit trusts what clients report. See [SECURITY.md](../SECURITY.md) and
  [DESIGN.md](../DESIGN.md).
