# Operating gori

This guide is for running a gori server that other people's agents depend on. It covers:
- **Setup:** installing gori as a service, managing the registry on a running server, running
  behind a proxy, and the web page.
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
- **Renaming an agent:** `gori-admin rename writer author`. Rules match agents by name, so it also
  changes rules of other agents and groups that name it exactly (`call writer:draft`,
  `send writer`), unless `--keep-rules`, and warns about wildcard patterns that stop or start
  matching it (`writ*`, `auth*`), which it leaves alone. A connected agent stays connected under
  its new name. The old name stays reserved for its certificate, so admin agents can't give it to
  another agent that old rules might still trust.
- **No raw edits:** don't edit the file by hand while the server runs. If you must, write it in one
  go and check that `journalctl` shows `registry reloaded`, not `registry reload failed`. On a
  failed reload the server keeps the previous contents.

## Behind a reverse proxy

gori identifies each agent by the client certificate inside its TLS connection, so the gori server
has to do the TLS itself. A proxy in front of it must pass the encrypted connection through
untouched. A proxy that decrypts it, such as an nginx `http` block with `proxy_pass`, hides the
certificate, and every agent is then refused with `NO_CLIENT_CERT`.

With nginx, passing connections through is the job of the `stream` module. Check that your nginx
has it with `nginx -V 2>&1 | grep -o with-stream`. On some distributions it is a separate package,
such as `libnginx-mod-stream`.

### Do you need a proxy?

Often not. If your agents can reach a port of their own, run gori there directly and open that
port in the firewall. Nothing else on the machine changes:

```bash
gori service install --cert server.pem --key server-key.pem --port 8443
```

A proxy is worth it when gori has to share port 443 with websites, for example because the agents
sit behind firewalls that only allow 443.

### Share port 443 with websites

Only one program can listen on 443, and the two kinds of traffic need different things from it:
your websites need nginx to decrypt them, and gori needs them left encrypted. So a `stream` block
takes over 443. It doesn't decrypt anything: it reads the hostname that the client asks for, which
TLS sends unencrypted at the start of the connection, and forwards the whole connection by it.
Connections for gori's hostname go to gori; everything else goes to nginx's own HTTPS server blocks,
which move from 443 to an internal port.

```
                           ┌─ hub.example.com ──▶ 127.0.0.1:8443   gori, which does TLS itself
client ──▶ :443  stream ───┤
          (reads hostname) └─ anything else ────▶ 127.0.0.1:8444   nginx https server blocks
                                                       └──▶ http://localhost:5000   a web app
```

The example assumes a web app on `localhost:5000`, served as `app.example.com`, and gori as
`hub.example.com`.

1. **Give gori its own hostname.** Add a DNS record for `hub.example.com` that points at the same
   machine as your websites.

2. **Run gori on a local port,** with a certificate for that hostname:

   ```bash
   gori gen-cert server --cn hub.example.com --san DNS:hub.example.com --days 825
   gori service install --cert server.pem --key server-key.pem --host 127.0.0.1 --port 8443
   ```

3. **Add the `stream` block** at the top level of `/etc/nginx/nginx.conf`, next to `http { … }`
   and not inside it. Files in `sites-enabled/` don't work for this, because they are included
   inside `http`.

   ```nginx
   stream {
       map $ssl_preread_server_name $backend {
           hub.example.com  127.0.0.1:8443;   # gori
           default          127.0.0.1:8444;   # nginx's own https server blocks
       }
       server {
           listen 443;
           listen [::]:443;
           ssl_preread on;
           proxy_pass $backend;
       }
   }
   ```

4. **Move every HTTPS server block off 443.** Each `listen 443 ssl` and `listen [::]:443 ssl`
   becomes `listen 127.0.0.1:8444 ssl`. That includes every site and any `default_server`.
   Nothing else in the block changes:

   ```nginx
   server {
       listen 127.0.0.1:8444 ssl;     # was: listen 443 ssl; listen [::]:443 ssl;
       server_name app.example.com;
       ssl_certificate     /etc/letsencrypt/live/app.example.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/app.example.com/privkey.pem;
       location / {
           proxy_pass http://localhost:5000;
       }
   }
   ```

5. **Check and apply:**

   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

6. **Test both:**

   ```bash
   curl -I https://app.example.com/        # the website, as before
   openssl s_client -connect hub.example.com:443 -servername hub.example.com </dev/null 2>/dev/null \
     | openssl x509 -noout -subject        # subject=CN = hub.example.com: gori's certificate
   ```

   Then connect an agent to `wss://hub.example.com`; the gori log shows `connect <name> …`.

Some things to know:

- **Agents must connect by hostname.** A connection to the IP address carries no hostname, so it
  goes to the default route, and the agent gets the website's certificate and fails.
- **Nothing else may listen on 443.** If `nginx -t` reports that 443 is already in use, a server
  block still listens on it. Tools that edit nginx's configuration, such
  as `certbot --nginx`, may add `listen 443 ssl` back when they set up a new site; move it again.
- **Your websites now see every visitor as `127.0.0.1`,** because the stream block makes the
  connection to them. If they need the real address, see
  [Real client addresses](#real-client-addresses).
- **Idle connections stay open.** The stream module's default `proxy_timeout` is 10 minutes, and
  the gori server pings every connection every 30 seconds.

### Real client addresses

With the setup above, your websites and gori see every connection as coming from `127.0.0.1`. To
pass the visitor's address on, the stream block can send a PROXY protocol header in front of each
connection. Turn it on for the whole stream block, and make every route accept it: gori with
`--proxy-protocol`, and each HTTPS server block with `proxy_protocol` on its `listen` line.

1. **Send the header** from the stream block of step 3:

   ```nginx
   stream {
       map $ssl_preread_server_name $backend {
           hub.example.com  127.0.0.1:8443;   # gori, with --proxy-protocol
           default          127.0.0.1:8444;   # nginx's own https server blocks
       }
       server {
           listen 443;
           listen [::]:443;
           ssl_preread on;
           proxy_protocol on;                 # every route must accept the header
           proxy_pass $backend;
       }
   }
   ```

2. **Have gori accept it.** Run the same `gori service install` command again, with
   `--proxy-protocol` added:

   ```bash
   gori service install --cert server.pem --key server-key.pem --host 127.0.0.1 --port 8443 --proxy-protocol
   ```

   The gori log then shows each agent's address: `connect writer network=research from=203.0.113.7 …`.

3. **Have each HTTPS server block accept it,** and take the address from it:

   ```nginx
   server {
       listen 127.0.0.1:8444 ssl proxy_protocol;
       set_real_ip_from 127.0.0.1;
       real_ip_header proxy_protocol;
       # ... as before. $remote_addr is now the visitor's address, for logs and for
       # proxy_set_header X-Real-IP $remote_addr;
   }
   ```

   A route that doesn't expect the header fails: nginx sends the header first, and the route
   reads it as a broken TLS handshake. If another program on the same stream block can't read
   PROXY headers, give it a route through an internal block that accepts the header and forwards
   the connection without it:

   ```nginx
   server {
       listen 127.0.0.1:9441 proxy_protocol;   # map its hostname here...
       proxy_pass 127.0.0.1:8441;              # ...and it gets the connection without the header
   }
   ```

4. **Check and apply** as in step 5, and test as in step 6. Change nginx and gori together:
   between the two, agents can't connect.

With `--proxy-protocol`, gori requires the header on every connection, so it accepts connections
only through nginx. An agent on the same machine also has to connect to `wss://hub.example.com`,
not to `127.0.0.1:8443`. A connection without the header is dropped, and gori logs why:

| gori log | Cause |
|---|---|
| `dropped a connection from 127.0.0.1: expected a PROXY protocol header, got a TLS handshake` | nginx doesn't send the header: `proxy_protocol on;` is missing, or the connection didn't come through nginx. |
| `dropped a connection from …: no PROXY protocol header within the time limit` | Something connected and sent nothing for 10 seconds. |

The opposite mistake, nginx sending the header to a gori without `--proxy-protocol`, shows up only
on the agent: `connect()` fails with a TLS error such as `ECONNRESET`, and openssl reports
`unexpected eof` or `wrong version number`.

The header is trusted as given, so run gori with `--proxy-protocol` on `127.0.0.1` only, where
nothing but nginx can reach it. The address it carries is only logged: gori identifies agents by
their certificate, never by address.

### What doesn't work

- **A proxy that decrypts the connection.** This includes nginx `http` blocks, a `location` on an
  existing site, and load balancers that terminate TLS. A proxy that decrypts and forwards the
  client certificate in a header is not supported either: gori would have to trust that header,
  and anything that reached gori without going through the proxy could then claim to be any agent.

## The web page

With `--web`, the server also serves a web page on its own port, for one admin who signs in with a
password and a code from an authenticator app. Agents connect as before; the server tells the two
apart by the WebSocket upgrade header.

The page lists every registered agent, and shows which are connected, in which networks, from
which address, and with which methods. It can add, remove and rename agents, change their networks, edit
their rules and limits, grant and revoke admin rights, and manage groups; see [Manage agents](#manage-agents). The web admin manages the whole server, like the CLI:
every network and every agent.

### Set it up

1. **Turn it on.** Add `--web` to the server's options, for a service by running
   `gori service install` again with the same options plus `--web`:

   ```bash
   gori service install --cert server.pem --key server-key.pem --host 127.0.0.1 --port 8443 --web
   ```

2. **Find the setup link.** Until the admin is set up, the server writes a one-time link to its log
   when it starts:

   ```bash
   journalctl -u gori | grep 'web setup'
   # web setup: open https://hub.example.com/#setup=3f2c… to set up the web admin's password and authenticator
   ```

   The host in the link is the first DNS name in the server's certificate. Behind a proxy that
   sends the PROXY protocol, the link leaves out the port, because browsers come in through the
   proxy's port 443; otherwise it has gori's own port. If browsers reach gori some other way,
   change the host and port and keep the `#setup=…` part.

3. **Open it,** scan the QR code with an authenticator app (Google Authenticator, 1Password,
   Authy, …), choose a password of at least 12 characters, and enter the app's code. You're then
   signed in, and the link stops working.

Until setup is done, only someone who can read the server's log can set it up, so whoever finds
the page first can't claim it. A restart makes a new link and invalidates the old one.

Browsers check the server certificate like any website. With a self-signed certificate from
`gori gen-cert`, they warn on every visit; a certificate from a public CA, such as Let's Encrypt,
for gori's hostname avoids that. Agents that trusted the self-signed certificate through `ca` then
need the new certificate's CA instead, which Node.js and Python already trust when `ca` is left out.

### Sign-in

- **Every sign-in needs both** the password and a current code from the app. A code works once.
- **A sign-in lasts 30 days,** in a cookie that only this server's page gets (`HttpOnly`, `Secure`,
  `SameSite=Strict`). Signing out ends it.
- **Failed attempts lock out the address they came from:** after 5 failures, for 1 second, then
  doubling up to an hour. A right password with a wrong code also counts towards a lockout of
  everyone after 3 failures, which survives restarts. So guessing passwords locks out only the
  guesser, and the 6-digit code can't be guessed even from many addresses.
- **Behind a proxy, use `--proxy-protocol`.** Without it, every browser seems to come from the
  proxy's address, so one person's failures lock everyone out.

The log records each step, with the browser's address:

```
web setup from=203.0.113.7
web login from=203.0.113.7
web login failed from=198.51.100.4: Wrong password or code
web logout from=203.0.113.7
```

### Manage agents

The list updates every few seconds. Filter it by network, and click an agent for its full
fingerprint, when and by whom it was registered, its permissions and rate limit, and, while it's
connected, its certificate's expiry and its methods.

- **Add agent** asks for a name, one or more networks, optional groups, and the agent's identity:
  its certificate file (the `.pem`, not the key), or its fingerprint
  (`gori fingerprint agent.pem` on the agent's machine). It's the web equivalent of
  `gori register`, and can also make the agent an admin. The page warns when the certificate has
  expired or expires within 30 days.
- **Remove** is `gori unregister`: the agent is disconnected right away, and its rules, groups and
  limits are deleted.
- **Edit rules and limits** sets the agent's own [permissions](../README.md#permissions): for each
  rule kind, *Anything* (no rule), *Only these* patterns, or *Nothing*, and its rate limit, custom
  or the server default. It's `gori allow` and `gori limit`. The agent's groups' rules show
  alongside, with what the agent may do in effect, since they add to its own. Changes apply at
  once, also to a connected agent: subscriptions that are no longer allowed are dropped.
- **Rename**, next to an agent's name in its details, is `gori rename`. Rules match agents by name,
  so the dialog lists the rules this affects, of every agent and group: those that name it exactly, which
  it changes to the new name unless you untick that, and wildcard patterns that would stop or start
  matching it, which it leaves alone. A connected agent stays connected and is seen under its new
  name at once. The old name stays reserved for its certificate, so admin agents can't give it to
  another agent that old rules might still trust.
- **Change**, next to *Networks* in an agent's details, sets the networks it belongs to, like
  re-registering it with `gori register … --force`, which keeps its groups, rules, limits and admin
  rights. It must keep at least one; to take an agent off the server, remove it. If it's connected in a network it leaves, the page warns first, and that
  connection is closed right away.
- **Make admin** and **Revoke**, next to *Admin* in an agent's details, are `gori admin grant` and
  `gori admin revoke`: an admin may manage the agents of its network over the network, through the
  `gori` server agent (see [Managing agents over the network](../README.md#managing-agents-over-the-network)).
  This applies at once, also to a connected agent.

**Groups**, the page's second view, lists each group with its members and rules.

- **New group** and **Edit** set a group's members, by clicking agents, and its rules, the same way
  as an agent's. It's `gori group join`/`leave` and `gori allow @group`. A group's rules add to each
  member's own; the agent's details show which rules come from which group.
- **Delete** is `gori group remove`: the group's rules are deleted and its members leave it. The
  agents stay registered.

A group exists while it has members or rules, so a group without rules is just a label, and the
registry gets no rules entry for it.

Changes from the page and the CLI go through the registry's lock file, so they never overwrite each other. If an agent or group was
changed some other way while its editor was open, saving is refused rather than undoing that
change. The log records each change:

```
web register from=203.0.113.7: "summarizer" (3f2c…) in research
web permissions from=203.0.113.7: "summarizer" subscribe: tasks.*; limits: 10/s, burst 20
web group from=203.0.113.7: @reviewers joined: critic summarizer; from: @leads
web remove-group from=203.0.113.7: @reviewers
web grant-admin from=203.0.113.7: "planner" (61d5…)
web networks from=203.0.113.7: "planner" added to: lab; removed from: research
web rename from=203.0.113.7: "critic" to "reviewer" (ec0c…); updated rules: planner call, planner send
web unregister from=203.0.113.7: "writer" (9a1b…)
```

### Change the password, or start over

Run these on the server, as the user the server runs as, with the same `--registry` (or
`$GORI_REGISTRY`) as the server. Neither needs a restart.

```bash
gori web set-password   # asks twice; existing sign-ins stay valid
gori web reset          # removes the password, the authenticator and all sign-ins
```

After `gori web reset`, the running server logs a new setup link. Use it to set up again, for
example after losing the phone with the authenticator app.

### Files

The admin is kept in three files next to the registry, readable by their owner only:

| File | Holds |
|---|---|
| `web-auth.json` | The password, hashed with scrypt, and the authenticator's secret. |
| `web-sessions.json` | One entry per sign-in, with a hash of its cookie, so the file can't be used to sign in. |
| `web-throttle.json` | The lockout of everyone, if there is one. |

`webDir` (programmatic use) puts them elsewhere. The authenticator's secret is stored as is,
because the server needs it to check codes: treat `web-auth.json` like the server's private key.

## Certificates

### Watch expiry

The server refuses expired client certificates, and closes connections whose certificate expires
(close code `4001`). That agent then stops until someone gives it a new certificate, so rotate
before that happens:
- **`gori serve`** logs each connection's expiry date: `connect writer network=research
  from=203.0.113.7 cert-expires=2027-11-30T00:55:31.000Z`.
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

Back up the registry file. With `--web`, also back up `web-auth.json` next to it, or set up the
web admin again after a restore; the other `web-*.json` files can be lost.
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
| `connect <agent> network=<net> from=<address> cert-expires=<date>` | An agent connected. |
| `disconnect <agent> network=<net> code=<code>` | An agent disconnected. `1000`: it closed; `1001`: server shutdown; `1006`: connection lost; `4000`: replaced by a newer connection; `4001`: certificate expired; `4003`: revoked. |
| `registry reloaded` | The registry was re-read. |
| `registry <method> by <admin> network=<net>: <agents>` | An admin changed the registry through `gori`. This is your audit trail; keep these logs. |
| `denied <agent> network=<net> <code>: <message>` | The server refused something. See below. |
| `web setup: open <link> …` | The web admin isn't set up; see [Set it up](#set-it-up). |
| `web setup from=<address>`, `web login from=<address>`, `web logout from=<address>` | The web admin set up, signed in or signed out. |
| `web register from=<address>: "<agent>" (<fingerprint>) in <networks>`, `web unregister from=<address>: …`, `web permissions from=<address>: "<agent>" <changes>`, `web group from=<address>: @<group> <changes>`, `web remove-group from=<address>: @<group>`, `web grant-admin from=<address>: "<agent>" (<fingerprint>)`, `web revoke-admin …`, `web networks from=<address>: "<agent>" <changes>`, `web rename from=<address>: "<old>" to "<new>" (<fingerprint>)[; updated rules: …]` | The web admin added, removed or renamed an agent, changed its networks, rules or limits, granted or revoked its admin rights, or changed or deleted a group. Like `registry … by …`, this is your audit trail. |
| `web login failed from=<address>: <reason>` | A failed sign-in. Many of them mean someone is guessing; see [Sign-in](#sign-in). |
| `error: <message>` | Something went wrong, for example `registry reload failed, keeping previous contents: …`, or with `--proxy-protocol`, `dropped a connection from …` (see [Real client addresses](#real-client-addresses)). |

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
- **With `--web`,** use a long password from a password manager, and treat `web-auth.json` like
  the server's private key. Watch for `web login failed` lines.
- **Give sensitive agents a `from` rule,** so that only the agents that should reach them can.
- **Remember what gori doesn't protect:** the server sees all messages in the clear, and the hop
  limit trusts what clients report. See [SECURITY.md](../SECURITY.md) and
  [DESIGN.md](../DESIGN.md).
