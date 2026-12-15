#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { parseArgs } = require('node:util');
const { PubsubServer } = require('../src/server');
const { Registry, defaultRegistryPath } = require('../src/registry');
const { generateCert } = require('../src/certs');
const P = require('../src/protocol');
const { RULE_KINDS } = require('../src/permissions');
const Service = require('../src/service');
const WebAuth = require('../src/web/auth');

const USAGE = `Usage: gori <command> [options]

Commands:
  register <cert.pem | fingerprint> --name <name> --network <net> [--network <net> ...] [--group <group> ...] [--admin] [--force]
      Authorize a client certificate for one or more networks. --admin lets it manage the agents of
      its network over the network, through the server agent "gori".
  unregister <name | fingerprint | cert.pem>
      Revoke a client. Connected sessions are dropped.
  rekey <name> <new-cert.pem | fingerprint>
      Move a client to a new certificate, keeping its name, networks, groups, rules and limits.
      Sessions using the old certificate are dropped.
  rename <name | fingerprint> <new-name> [--keep-rules]
      Rename a client, keeping everything else; its old name stays reserved for its certificate.
      Rules of other clients and groups that name it are changed to the new name, unless
      --keep-rules. Wildcard patterns are not changed; it warns about those that stop or start
      matching it.
  list [--json]
      Show registered clients and groups.
  show <name | fingerprint>
      Show a client's groups, rules, effective permissions and limits.

Permissions (allowlists; see README):
  allow <name | @group> <kind> <pattern> [<pattern> ...] [--replace]
  allow <name | @group> <kind> --any | --none
      Add patterns to a rule. --any removes the rule (unrestricted), --none allows nothing.
      kind: publish | subscribe (topics), call (<agent>:<method>), send (agents), from (agents
      allowed to call or message this one). Agent patterns can be names or @group; * is a wildcard.
  disallow <name | @group> <kind> <pattern> [<pattern> ...]
      Remove patterns from a rule.
  group join <group> <name> [<name> ...]
  group leave <group> <name> [<name> ...]
  group remove <group>
      Manage group membership. A group needs no definition; "allow @group" gives it rules.
  admin grant <name>
  admin revoke <name>
      Grant or revoke the admin privilege. Only possible offline.
  limit <name> --rate <messages/s> --burst <n>
  limit <name> --default
      Set or clear a client's rate limit for events and requests.
  fingerprint <cert.pem>
      Print the SHA-256 fingerprint of a certificate.
  gen-cert <out-prefix> [--cn <name>] [--san DNS:localhost,IP:127.0.0.1] [--days 365]
      Create a self-signed certificate (<prefix>.pem, <prefix>-key.pem) with openssl.
  serve --cert <server.pem> --key <server-key.pem> [--ca <ca.pem> [--require-ca]] [--host <host>] [--port 8443]
        [--max-hops 8] [--rate 50 --burst 100] [--allow-expired] [--proxy-protocol] [--web]
      Run the pub/sub server. --rate and --burst set the default rate limit per agent.
      --allow-expired accepts client certificates outside their validity period.
      --proxy-protocol expects a PROXY protocol header from a proxy in front (nginx: proxy_protocol on;)
      on every connection, and logs the client addresses it carries.
      --web also serves a web page on the same port, for an admin who signs in with a password and
      an authenticator app. The first time, the server logs a one-time link for setting them up.
  service install <serve options> [--service gori] [--force]
  service uninstall | status [--service gori]
  service print <serve options>
      Run the server as a systemd service that starts at boot, as the current user (Linux).
      Run it as your normal user; it uses sudo where needed. install takes the same options as
      serve, and running it again replaces them. print shows the unit file without installing.
  web set-password
      Change the web admin's password. Asks for it twice, or reads one line from stdin.
  web reset
      Remove the web admin's password, authenticator and sign-ins. A server running with --web
      then logs a new setup link.

Common options:
  --registry <file>   Registry file (default: $GORI_REGISTRY, otherwise ~/.gori/registry.json)
  -h, --help          Show this help
`;

const OPTIONS = {
  registry: { type: 'string' },
  name: { type: 'string' },
  network: { type: 'string', multiple: true },
  force: { type: 'boolean' },
  'keep-rules': { type: 'boolean' },
  admin: { type: 'boolean' },
  group: { type: 'string', multiple: true },
  replace: { type: 'boolean' },
  any: { type: 'boolean' },
  none: { type: 'boolean' },
  rate: { type: 'string' },
  burst: { type: 'string' },
  default: { type: 'boolean' },
  json: { type: 'boolean' },
  cn: { type: 'string' },
  san: { type: 'string' },
  days: { type: 'string' },
  cert: { type: 'string' },
  key: { type: 'string' },
  ca: { type: 'string' },
  'require-ca': { type: 'boolean' },
  'allow-expired': { type: 'boolean' },
  'proxy-protocol': { type: 'boolean' },
  web: { type: 'boolean' },
  'max-hops': { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  service: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

const COMMANDS = {
  register,
  unregister,
  rekey,
  rename,
  list,
  show,
  allow,
  disallow,
  group,
  admin,
  limit,
  fingerprint,
  'gen-cert': genCert,
  serve,
  service,
  web,
};

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return;
  }
  const run = COMMANDS[command];
  if (!run) throw new UsageError(`unknown command "${command}"`);
  await run(args, values);
}

function register([certOrFingerprint], opts) {
  if (!certOrFingerprint) throw new UsageError('register needs a certificate file or fingerprint');
  if (!opts.name) throw new UsageError('register needs --name');
  if (!opts.network?.length) throw new UsageError('register needs at least one --network');
  const fingerprint = readFingerprint(certOrFingerprint);
  const entry = editRegistry(opts, (registry) =>
    registry.add(
      { fingerprint, name: opts.name, networks: opts.network, groups: opts.group, admin: opts.admin || undefined },
      { force: opts.force },
    ),
  );
  const role = entry.admin ? ' as an admin' : '';
  console.log(`registered "${entry.name}" (${entry.fingerprint})${role} in: ${entry.networks.join(', ')}`);
  if (!P.normalizeFingerprint(certOrFingerprint)) warnAboutValidity(fs.readFileSync(certOrFingerprint));
}

function unregister([target], opts) {
  if (!target) throw new UsageError('unregister needs a name, fingerprint or certificate file');
  const key = fs.existsSync(target) ? readFingerprint(target) : target;
  const entry = editRegistry(opts, (registry) => {
    const removed = registry.remove(key);
    if (!removed) throw new Error(`no registered client matches "${target}"`);
    return removed;
  });
  console.log(`unregistered "${entry.name}" (${entry.fingerprint})`);
}

function rekey([target, certOrFingerprint], opts) {
  if (!target || !certOrFingerprint) throw new UsageError('rekey needs a client name and a new certificate file or fingerprint');
  const fingerprint = readFingerprint(certOrFingerprint);
  const entry = editRegistry(opts, (registry) => registry.rekey(target, fingerprint));
  console.log(`"${entry.name}" now uses certificate ${entry.fingerprint}`);
  if (!P.normalizeFingerprint(certOrFingerprint)) warnAboutValidity(fs.readFileSync(certOrFingerprint));
}

function rename([target, name], opts) {
  if (!target || !name) throw new UsageError('rename needs a client name or fingerprint and a new name');
  const { from, effects, updated } = editRegistry(opts, (registry) => {
    const entry = registry.resolve(target);
    if (!entry) throw new Error(`no registered client matches "${target}"`);
    if (entry.name === name) throw new Error(`"${name}" already has that name`);
    const before = entry.name;
    const found = registry.renameEffects(before, name);
    registry.rename(entry.fingerprint, name);
    return { from: before, effects: found, updated: opts['keep-rules'] ? [] : registry.renameReferences(before, name) };
  });
  const show = (items) => items.map(({ subject, kind, pattern }) => `  ${subject} ${kind} ${pattern}`).join('\n');
  console.log(`renamed "${from}" to "${name}"`);
  if (updated.length) console.log(`updated rules that named it: ${updated.join(', ')}`);
  if (opts['keep-rules'] && effects.exact.length) {
    console.error(`warning: these rules still name "${from}", and no longer apply to it:\n${show(effects.exact)}`);
  }
  if (effects.stops.length) {
    console.error(`warning: these patterns match "${from}" but not "${name}", and no longer apply to it:\n${show(effects.stops)}`);
  }
  if (effects.starts.length) console.error(`warning: these patterns now apply to it:\n${show(effects.starts)}`);
}

function list(_args, opts) {
  const registry = openRegistry(opts);
  const entries = registry.list();
  const groups = registry.listGroups();
  if (opts.json) {
    console.log(JSON.stringify({ clients: entries, groups }, null, 2));
    return;
  }
  if (entries.length === 0) console.log('no registered clients');
  for (const { name, fingerprint, networks, groups: memberOf, allow, admin } of entries) {
    const extras = [
      admin ? 'admin' : '',
      memberOf.length > 0 ? `groups=${memberOf.join(',')}` : '',
      allow ? 'rules' : '',
    ].filter(Boolean);
    console.log([name, fingerprint, networks.join(','), ...extras].join('\t'));
  }
  for (const { name, members, allow } of groups) {
    console.log(`@${name}\tmembers=${members.join(',') || '-'}\t${JSON.stringify(allow)}`);
  }
}

function show([target], opts) {
  if (!target) throw new UsageError('show needs a name or fingerprint');
  const registry = openRegistry(opts);
  const entry = registry.resolve(target);
  if (!entry) throw new Error(`no registered client matches "${target}"`);
  const { rules } = registry.policy(entry.fingerprint);
  console.log(`name:        ${entry.name}`);
  console.log(`fingerprint: ${entry.fingerprint}`);
  console.log(`networks:    ${entry.networks.join(', ')}`);
  console.log(`admin:       ${entry.admin ? 'yes' : 'no'}`);
  console.log(`groups:      ${entry.groups.join(', ') || '-'}`);
  if (entry.registeredBy) {
    const by = registry.get(entry.registeredBy);
    console.log(`registered:  by ${by ? `"${by.name}" (${entry.registeredBy})` : entry.registeredBy}`);
  }
  console.log(`limits:      ${entry.limits ? `${entry.limits.rate}/s, burst ${entry.limits.burst}` : 'server default'}`);
  console.log('effective permissions:');
  for (const kind of RULE_KINDS) {
    const patterns = rules[kind];
    console.log(`  ${kind.padEnd(10)} ${patterns === undefined ? '(any)' : patterns.join(' ') || '(none)'}`);
  }
}

function allow([subject, kind, ...patterns], opts) {
  if (!subject || !kind) throw new UsageError('allow needs <name | @group> <kind> and patterns, --any or --none');
  if (!opts.any && !opts.none && patterns.length === 0) throw new UsageError('allow needs patterns, --any or --none');
  editRegistry(opts, (registry) => {
    if (opts.any) registry.allow(subject, kind, null);
    else if (opts.none) registry.allow(subject, kind, [], { replace: true });
    else registry.allow(subject, kind, patterns, { replace: opts.replace });
  });
  console.log(`updated ${kind} rule of ${subject}`);
}

function disallow([subject, kind, ...patterns], opts) {
  if (!subject || !kind || patterns.length === 0) throw new UsageError('disallow needs <name | @group> <kind> <pattern...>');
  editRegistry(opts, (registry) => registry.disallow(subject, kind, patterns));
  console.log(`updated ${kind} rule of ${subject}`);
}

function group([action, name, ...members], opts) {
  if (!name) throw new UsageError('group needs join | leave | remove and a group name');
  if (action !== 'join' && action !== 'leave' && action !== 'remove') throw new UsageError(`unknown group action "${action}"`);
  if (action !== 'remove' && members.length === 0) throw new UsageError(`group ${action} needs at least one client`);
  editRegistry(opts, (registry) => (action === 'remove' ? registry.removeGroup(name) : registry[action](name, members)));
  console.log(`group ${name}: ${action} done`);
}

function admin([action, target], opts) {
  if ((action !== 'grant' && action !== 'revoke') || !target) throw new UsageError('admin needs grant | revoke and a client name');
  editRegistry(opts, (registry) => registry.setAdmin(target, action === 'grant'));
  console.log(`${target} is ${action === 'grant' ? 'now' : 'no longer'} an admin`);
}

function limit([target], opts) {
  if (!target) throw new UsageError('limit needs a client name');
  if (!opts.default && (!opts.rate || !opts.burst)) throw new UsageError('limit needs --rate and --burst, or --default');
  const limits = opts.default ? null : { rate: Number(opts.rate), burst: Number(opts.burst) };
  editRegistry(opts, (registry) => registry.setLimits(target, limits));
  console.log(`updated limits of ${target}`);
}

function fingerprint([certPath]) {
  if (!certPath) throw new UsageError('fingerprint needs a certificate file');
  console.log(P.fingerprintFromPem(fs.readFileSync(certPath)));
}

function genCert([prefix], opts) {
  if (!prefix) throw new UsageError('gen-cert needs an output prefix');
  const result = generateCert(prefix, {
    commonName: opts.cn || path.basename(prefix),
    subjectAltNames: opts.san ? opts.san.split(',') : [],
    days: opts.days ? Number(opts.days) : 365,
  });
  console.log(`certificate: ${result.certPath}`);
  console.log(`private key: ${result.keyPath}`);
  console.log(`fingerprint: ${result.fingerprint}`);
}

/** Checks the options of `serve`, which `service install` shares, and returns the parsed numbers. */
function serveConfig(opts, command) {
  if (!opts.cert || !opts.key) throw new UsageError(`${command} needs --cert and --key`);
  if (Boolean(opts.rate) !== Boolean(opts.burst)) throw new UsageError(`${command} needs both --rate and --burst, or neither`);
  const rateLimit = opts.rate ? { rate: Number(opts.rate), burst: Number(opts.burst) } : undefined;
  if (rateLimit && !(Number.isFinite(rateLimit.rate) && rateLimit.rate > 0 && Number.isSafeInteger(rateLimit.burst) && rateLimit.burst > 0)) {
    throw new UsageError('--rate must be a positive number and --burst a positive integer');
  }
  const maxHops = opts['max-hops'] === undefined ? undefined : Number(opts['max-hops']);
  if (maxHops !== undefined && !(Number.isSafeInteger(maxHops) && maxHops >= 0)) throw new UsageError('--max-hops must be a non-negative integer');
  const port = opts.port === undefined ? 8443 : Number(opts.port);
  if (!(Number.isSafeInteger(port) && port >= 0 && port <= 65535)) throw new UsageError('--port must be a port number');
  return { rateLimit, maxHops, port };
}

async function serve(_args, opts) {
  const { rateLimit, maxHops, port: listenPort } = serveConfig(opts, 'serve');
  const server = new PubsubServer({
    cert: fs.readFileSync(opts.cert),
    key: fs.readFileSync(opts.key),
    ca: opts.ca ? fs.readFileSync(opts.ca) : undefined,
    requireCA: Boolean(opts['require-ca']),
    checkExpiry: !opts['allow-expired'],
    proxyProtocol: Boolean(opts['proxy-protocol']),
    web: Boolean(opts.web),
    ...(rateLimit && { rateLimit }),
    ...(maxHops !== undefined && { maxHops }),
    host: opts.host,
    port: listenPort,
    registryPath: registryPath(opts),
  });
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  server.on('connect', ({ name, network, certExpiresAt, address }) =>
    log(`connect ${name} network=${network} from=${address} cert-expires=${new Date(certExpiresAt).toISOString()}`),
  );
  server.on('disconnect', ({ name, network, code }) => log(`disconnect ${name} network=${network} code=${code}`));
  server.on('registryReload', () => log('registry reloaded'));
  server.on('registryChange', ({ by, network, method, agents }) =>
    log(`registry ${method} by ${by.name} network=${network}: ${agents.join(', ')}`),
  );
  server.on('denied', ({ name, network, code, message }) => log(`denied ${name} network=${network} ${code}: ${message}`));
  server.on('error', (err) => log(`error: ${err.message}`));
  server.on('webSetup', ({ url }) => log(`web setup: open ${url} to set up the web admin's password and authenticator`));
  server.on('web', ({ type, address, reason, detail }) => {
    const failed = type.endsWith('-failed');
    const more = failed ? reason : detail;
    log(`web ${failed ? `${type.slice(0, -7)} failed` : type} from=${address}${more ? `: ${more}` : ''}`);
  });
  const { address, port } = await server.listen();
  const host = address.includes(':') ? `[${address}]` : address;
  const extras = [opts['proxy-protocol'] && 'expecting PROXY protocol', opts.web && 'with web page'].filter(Boolean);
  log(`listening on wss://${host}:${port} (registry: ${server.registry.file}${extras.map((e) => `, ${e}`).join('')})`);
  process.on('SIGHUP', () => server.reloadRegistry());
  const stop = () => {
    log('shutting down');
    server.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function service([action], opts) {
  const name = opts.service || 'gori';
  if (action === 'uninstall') return Service.uninstall({ service: name, force: opts.force });
  if (action === 'status') return Service.status({ service: name });
  if (action !== 'install' && action !== 'print') throw new UsageError('service needs install, uninstall, status or print');

  const { port } = serveConfig(opts, `service ${action}`);
  if (port === 0) throw new UsageError(`service ${action} needs a fixed --port`);
  // Check now what the server checks when it starts, rather than leave it in a restart loop.
  const files = { cert: path.resolve(opts.cert), key: path.resolve(opts.key), ca: opts.ca && path.resolve(opts.ca) };
  const cert = fs.readFileSync(files.cert);
  try {
    tls.createSecureContext({ cert, key: fs.readFileSync(files.key), ca: files.ca && fs.readFileSync(files.ca) });
  } catch (err) {
    throw new Error(`the server certificate, key or CA can't be used: ${err.message}`);
  }
  const registry = path.resolve(registryPath(opts));
  new Registry(registry).load();

  const serveArgs = ['--cert', files.cert, '--key', files.key];
  if (files.ca) serveArgs.push('--ca', files.ca);
  if (opts['require-ca']) serveArgs.push('--require-ca');
  if (opts.host) serveArgs.push('--host', opts.host);
  serveArgs.push('--port', String(port));
  if (opts['max-hops'] !== undefined) serveArgs.push('--max-hops', opts['max-hops']);
  if (opts.rate) serveArgs.push('--rate', opts.rate, '--burst', opts.burst);
  if (opts['allow-expired']) serveArgs.push('--allow-expired');
  if (opts['proxy-protocol']) serveArgs.push('--proxy-protocol');
  if (opts.web) serveArgs.push('--web');
  const unit = Service.renderUnit({
    user: os.userInfo().username,
    node: process.execPath, // absolute, so the service doesn't depend on PATH (or nvm)
    script: fs.realpathSync(__filename),
    serveArgs,
    registry,
    port,
    files: Object.values(files).filter(Boolean),
  });
  if (action === 'print') {
    process.stdout.write(unit);
    return;
  }
  const validity = P.certValidity(cert);
  if (P.checkValidity(validity)) console.error('warning: the server certificate is not valid now; agents will refuse to connect');
  else if (validity.notAfter - Date.now() < 30 * 86_400_000) console.error(`warning: the server certificate expires soon, at ${new Date(validity.notAfter).toISOString()}`);
  Service.install({ service: name, unit, registry, force: opts.force });
}

async function web([action], opts) {
  const dir = path.dirname(path.resolve(registryPath(opts)));
  if (action === 'reset') {
    const removed = WebAuth.resetAuth(dir);
    if (!removed.length) {
      console.log(`The web admin isn't set up (no web-*.json files in ${dir}); nothing to remove.`);
      return;
    }
    for (const file of removed) console.log(`removed ${file}`);
    console.log('A server running with --web now logs a new setup link; others log one when started with --web.');
    return;
  }
  if (action === 'set-password') {
    const file = await WebAuth.setPassword(dir, await readNewPassword());
    console.log(`Password changed in ${file}. It applies to the next sign-in; existing sign-ins stay valid.`);
    return;
  }
  throw new UsageError('web needs set-password or reset');
}

/** Asks for a new password twice without echoing it; reads one line when stdin isn't a terminal. */
async function readNewPassword() {
  const readline = require('node:readline/promises');
  const { Writable } = require('node:stream');
  const tty = Boolean(process.stdin.isTTY);
  // readline echoes what's typed to its output, so give it one that can be muted.
  let muted = false;
  const output = new Writable({ write: (chunk, _enc, cb) => (muted || process.stdout.write(chunk), cb()) });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: tty });
  rl.on('SIGINT', () => {
    process.stdout.write('\nCancelled; nothing changed.\n');
    process.exit(130);
  });
  const ask = async (prompt) => {
    if (tty) process.stdout.write(prompt);
    muted = true;
    try {
      return await rl.question('');
    } finally {
      muted = false;
      if (tty) process.stdout.write('\n');
    }
  };
  try {
    const password = await ask('New password: ');
    if (tty && (await ask('Repeat it: ')) !== password) throw new Error('the passwords did not match; nothing changed');
    return password;
  } catch (err) {
    throw err.code === 'ABORT_ERR' ? new Error('cancelled; nothing changed') : err;
  } finally {
    rl.close();
  }
}

/** Prints a certificate's expiry, with a warning when it can't connect now or will soon stop. */
function warnAboutValidity(pem) {
  const validity = P.certValidity(pem);
  const until = new Date(validity.notAfter).toISOString();
  const invalid = P.checkValidity(validity);
  if (invalid === 'CERT_EXPIRED') console.error(`warning: this certificate expired at ${until}; the server will refuse it`);
  else if (invalid) console.error(`warning: this certificate is not valid until ${new Date(validity.notBefore).toISOString()}`);
  else if (validity.notAfter - Date.now() < 30 * 86_400_000) console.error(`warning: this certificate expires soon, at ${until}`);
  else console.log(`certificate valid until ${until}`);
}

/**
 * The registry file to use. Before 0.2, the default was gori-registry.json in the current folder;
 * warns about one left there, which would otherwise be silently ignored.
 */
function registryPath(opts) {
  if (opts.registry) return opts.registry;
  const file = defaultRegistryPath();
  if (!process.env.GORI_REGISTRY && fs.existsSync('gori-registry.json') && path.resolve('gori-registry.json') !== path.resolve(file)) {
    console.error(
      `warning: ignoring gori-registry.json in this folder; the default registry is now ${file}.\n` +
        `  Move it there, or pass --registry gori-registry.json to keep using it.`,
    );
  }
  return file;
}

function openRegistry(opts) {
  return new Registry(registryPath(opts)).load();
}

/** Loads, changes and saves the registry under its lock, so a running server's changes aren't lost. */
function editRegistry(opts, change) {
  return new Registry(registryPath(opts)).update(change);
}

function readFingerprint(value) {
  const fp = P.normalizeFingerprint(value);
  if (fp) return fp;
  return P.fingerprintFromPem(fs.readFileSync(value));
}

class UsageError extends Error {}

main(process.argv.slice(2)).catch((err) => {
  console.error(`gori: ${err.message}`);
  if (err instanceof UsageError) console.error('Run "gori --help" for usage.');
  process.exit(1);
});
