'use strict';

const crypto = require('node:crypto');
const P = require('../protocol');
const { Registry } = require('../registry');
const { RULE_KINDS } = require('../permissions');
const { version } = require('../../package.json');

// What the web page shows and changes: the registered agents, and which of them are connected.
// The web admin manages the whole server, like the CLI: any network, any agent.

class NetworkError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The registered agents with their live connections, and the networks they belong to. */
function snapshot(server) {
  const registry = server.registry;
  const connections = new Map(); // fingerprint -> [conn]
  for (const conn of server._conns) {
    if (conn.detached) continue;
    if (!connections.has(conn.id)) connections.set(conn.id, []);
    connections.get(conn.id).push(conn);
  }
  const nameOf = (fingerprint) => registry.get(fingerprint)?.name;
  const agents = registry.list().map((entry) => ({
    fingerprint: entry.fingerprint,
    name: entry.name,
    networks: entry.networks,
    groups: entry.groups,
    admin: entry.admin === true,
    registeredAt: entry.registeredAt ?? null,
    registeredBy: entry.registeredBy ? { fingerprint: entry.registeredBy, name: nameOf(entry.registeredBy) ?? null } : null,
    allow: ownRules(entry),
    limits: entry.limits ?? null,
    revision: revision(entry),
    connections: (connections.get(entry.fingerprint) ?? [])
      .map((conn) => ({
        network: conn.network,
        address: conn.address ?? null,
        connectedAt: conn.connectedAt,
        certExpiresAt: conn.certExpiresAt,
        description: conn.description ?? null,
        methods: conn.methods.map(({ name, description }) => ({ name, description: description ?? null })),
      }))
      .sort((a, b) => a.network.localeCompare(b.network)),
  }));
  agents.sort((a, b) => a.name.localeCompare(b.name));
  const networks = [...new Set(agents.flatMap((a) => a.networks))].sort().map((name) => ({
    name,
    agents: agents.filter((a) => a.networks.includes(name)).length,
    online: agents.filter((a) => a.connections.some((c) => c.network === name)).length,
  }));
  // Groups need no definition: one exists while it has rules or members.
  const groupNames = new Set([...registry.listGroups().map((g) => g.name), ...agents.flatMap((a) => a.groups)]);
  const groups = [...groupNames].sort().map((name) => {
    const { allow, members } = groupState(registry, name);
    return { name, allow, members, revision: groupRevision({ allow, members }) };
  });
  return {
    server: { hostname: server._hostname(), version, now: Date.now(), rateLimit: server.options.rateLimit || null },
    networks,
    groups,
    agents,
  };
}

/** An agent's or group's own rules, in the usual order of kinds. */
function ownRules({ allow }) {
  const rules = {};
  for (const kind of RULE_KINDS) if (allow?.[kind] !== undefined) rules[kind] = allow[kind];
  return rules;
}

/** A group's own rules, and the fingerprints of its members. */
function groupState(registry, name) {
  const defined = registry.listGroups().find((g) => g.name === name);
  const members = registry.list().filter((e) => e.groups.includes(name)).map((e) => e.fingerprint).sort();
  return { exists: Boolean(defined) || members.length > 0, allow: ownRules(defined ?? {}), members };
}

function groupRevision({ allow, members }) {
  return crypto.createHash('sha256').update(JSON.stringify({ allow, members })).digest('hex').slice(0, 16);
}

/** Identifies an agent's rules and limits, so that an edit made from a stale page is refused. */
function revision(entry) {
  const text = JSON.stringify({ allow: ownRules(entry), limits: entry.limits ?? null });
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Reads a fingerprint from a PEM certificate, or checks a typed one. Returns it with any warning about the certificate. */
function identify({ fingerprint, certificate }) {
  if (certificate !== undefined) {
    if (typeof certificate !== 'string') throw new NetworkError(400, 'The certificate must be text (PEM).');
    let x509;
    try {
      x509 = new crypto.X509Certificate(certificate);
    } catch {
      throw new NetworkError(400, 'That file is not a PEM certificate. Choose the agent’s certificate (for example agent.pem), not its key.');
    }
    const validity = P.certValidity(x509);
    const invalid = P.checkValidity(validity);
    const until = new Date(validity.notAfter).toISOString();
    let warning = null;
    if (invalid === 'CERT_EXPIRED') warning = `This certificate expired at ${until}; the server will refuse it.`;
    else if (invalid) warning = `This certificate is not valid until ${new Date(validity.notBefore).toISOString()}.`;
    else if (validity.notAfter - Date.now() < 30 * 86_400_000) warning = `This certificate expires soon, at ${until}.`;
    return { fingerprint: P.fingerprintFromDer(x509.raw), certExpiresAt: validity.notAfter, warning };
  }
  const fp = typeof fingerprint === 'string' ? P.normalizeFingerprint(fingerprint.trim()) : null;
  if (!fp) throw new NetworkError(400, 'Enter a SHA-256 fingerprint: 64 hex digits, with or without colons.');
  return { fingerprint: fp, certExpiresAt: null, warning: null };
}

/** Changes the registry file under its lock, then has the server apply the change. */
function edit(server, change) {
  const registry = new Registry(server.registry.file);
  let result;
  try {
    // The wait is short, since it blocks the server.
    registry.withLock(() => {
      registry.load();
      result = change(registry);
      registry.save();
    }, { timeout: 250 });
  } catch (err) {
    if (err instanceof NetworkError) throw err;
    if (err.code === 'REGISTRY_LOCKED') throw new NetworkError(409, 'The registry is being changed by someone else. Try again.');
    throw new NetworkError(400, sentence(err.message));
  }
  server.reloadRegistry();
  return result;
}

/** Registers an agent. Input: { name, networks, groups?, admin?, fingerprint | certificate }. */
function register(server, input) {
  const { name, networks, groups = [], admin = false } = input;
  if (typeof name !== 'string' || !name.trim()) throw new NetworkError(400, 'Enter a name.');
  if (!Array.isArray(networks) || networks.length === 0 || !networks.every((n) => typeof n === 'string')) {
    throw new NetworkError(400, 'Enter at least one network.');
  }
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string')) throw new NetworkError(400, 'Groups must be names.');
  if (typeof admin !== 'boolean') throw new NetworkError(400, 'admin must be true or false.');
  const id = identify(input);
  const entry = edit(server, (registry) => {
    const existing = registry.get(id.fingerprint);
    if (existing) throw new NetworkError(409, `This certificate is already registered, as “${existing.name}”.`);
    return registry.add({ fingerprint: id.fingerprint, name: name.trim(), networks, groups, admin: admin || undefined });
  });
  return { agent: { fingerprint: entry.fingerprint, name: entry.name, networks: entry.networks }, warning: id.warning };
}

/** Removes an agent by fingerprint; its connections are closed. */
function unregister(server, fingerprint) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new NetworkError(404, 'No such agent.');
  const entry = edit(server, (registry) => {
    const removed = registry.remove(fp);
    if (!removed) throw new NetworkError(404, 'No such agent. It may have been removed already.');
    return removed;
  });
  return { agent: { fingerprint: entry.fingerprint, name: entry.name, networks: entry.networks } };
}

/**
 * Replaces an agent's own rules and its rate limit. Input: { allow, limits, revision? }, where
 * `allow` maps each rule kind to its patterns (a kind left out has no rule; `[]` allows nothing),
 * `limits` is { rate, burst } or null for the server default, and `revision` is the one the page
 * showed: if the agent changed since, nothing is saved.
 */
function setPermissions(server, fingerprint, input) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new NetworkError(404, 'No such agent.');
  const allow = readRules(input.allow);
  const limits = readLimits(input.limits);
  return edit(server, (registry) => {
    const entry = registry.get(fp);
    if (!entry) throw new NetworkError(404, 'No such agent. It may have been removed.');
    if (input.revision !== undefined && input.revision !== revision(entry)) {
      throw new NetworkError(409, `“${entry.name}” was changed by someone else since you opened this. Close it and try again.`);
    }
    const before = { allow: ownRules(entry), limits: entry.limits ?? null };
    for (const kind of RULE_KINDS) registry.allow(fp, kind, allow[kind] ?? null, { replace: true });
    registry.setLimits(fp, limits);
    const changes = [];
    for (const kind of RULE_KINDS) {
      if (JSON.stringify(before.allow[kind]) !== JSON.stringify(allow[kind])) changes.push(`${kind}: ${describeRule(allow[kind])}`);
    }
    if (JSON.stringify(before.limits) !== JSON.stringify(limits)) {
      changes.push(`limits: ${limits ? `${limits.rate}/s, burst ${limits.burst}` : 'server default'}`);
    }
    return { agent: { fingerprint: fp, name: entry.name }, changes };
  });
}

/**
 * Creates or changes a group. Input: { allow, members, create?, revision? }, where `members` are
 * fingerprints and replace the current ones, and `allow` is as for setPermissions. With `create`,
 * a group of that name must not exist yet; without it, it must.
 */
function setGroup(server, name, input) {
  const error = typeof name === 'string' ? P.checkName(name) : 'name';
  if (error) throw new NetworkError(400, 'A group name is 1–64 letters, digits, dots, dashes or underscores, and starts with a letter or digit.');
  const allow = readRules(input.allow);
  const { members } = input;
  if (!Array.isArray(members) || !members.every((m) => typeof m === 'string' && P.normalizeFingerprint(m))) {
    throw new NetworkError(400, 'Members must be a list of agent fingerprints.');
  }
  const wanted = [...new Set(members.map((m) => P.normalizeFingerprint(m)))];
  return edit(server, (registry) => {
    const current = groupState(registry, name);
    if (input.create && current.exists) throw new NetworkError(409, `There is already a group “${name}”.`);
    if (!input.create && !current.exists) throw new NetworkError(404, 'No such group. It may have been removed.');
    if (input.revision !== undefined && input.revision !== groupRevision(current)) {
      throw new NetworkError(409, `@${name} was changed by someone else since you opened this. Close it and try again.`);
    }
    if (wanted.some((fp) => !registry.get(fp))) {
      throw new NetworkError(409, 'One of the members you chose is no longer registered. Close this and try again.');
    }
    const joined = wanted.filter((fp) => !current.members.includes(fp));
    const left = current.members.filter((fp) => !wanted.includes(fp));
    if (joined.length) registry.join(name, joined);
    if (left.length) registry.leave(name, left);
    const changes = [];
    const nameOf = (fp) => registry.get(fp).name;
    if (joined.length) changes.push(`joined: ${joined.map(nameOf).join(' ')}`);
    if (left.length) changes.push(`left: ${left.map(nameOf).join(' ')}`);
    // Only changed kinds are written, so a group that only labels its members gets no rules entry.
    for (const kind of RULE_KINDS) {
      if (JSON.stringify(current.allow[kind]) === JSON.stringify(allow[kind])) continue;
      registry.allow(`@${name}`, kind, allow[kind] ?? null, { replace: true });
      changes.push(`${kind}: ${describeRule(allow[kind])}`);
    }
    return { group: { name }, changes };
  });
}

/** Deletes a group's rules and takes every agent out of it. */
function removeGroup(server, name) {
  return edit(server, (registry) => {
    const current = typeof name === 'string' && groupState(registry, name);
    if (!current?.exists) throw new NetworkError(404, 'No such group. It may have been removed already.');
    registry.removeGroup(name);
    return { group: { name }, members: current.members.length };
  });
}

/**
 * Sets the networks an agent belongs to. Input: { networks }, one or more. Connections in a network
 * it leaves are closed when the server reloads the registry.
 */
function setNetworks(server, fingerprint, input) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new NetworkError(404, 'No such agent.');
  const { networks } = input;
  if (!Array.isArray(networks) || !networks.every((n) => typeof n === 'string')) throw new NetworkError(400, 'Networks must be a list of names.');
  const wanted = [...new Set(networks.map((n) => n.trim()).filter(Boolean))];
  if (wanted.length === 0) throw new NetworkError(400, 'Keep at least one network. To take the agent off the server, remove it instead.');
  for (const network of wanted) {
    const error = P.checkNetwork(network);
    if (error) throw new NetworkError(400, sentence(error));
  }
  return edit(server, (registry) => {
    const entry = registry.get(fp);
    if (!entry) throw new NetworkError(404, 'No such agent. It may have been removed.');
    const added = wanted.filter((n) => !entry.networks.includes(n));
    const removed = entry.networks.filter((n) => !wanted.includes(n));
    for (const n of added) registry.addNetwork(fp, n);
    for (const n of removed) registry.removeNetwork(fp, n);
    return { agent: { fingerprint: fp, name: entry.name, networks: registry.get(fp).networks }, added, removed };
  });
}

/**
 * Renames an agent. Input: { name, updateRules? }. With `updateRules`, rules of agents and groups
 * that name it exactly (`send`, `from`, and the agent part of `call`) are changed to the new name;
 * wildcard patterns are left alone.
 */
function rename(server, fingerprint, input) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new NetworkError(404, 'No such agent.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new NetworkError(400, 'Enter a name.');
  return edit(server, (registry) => {
    const entry = registry.get(fp);
    if (!entry) throw new NetworkError(404, 'No such agent. It may have been removed.');
    const from = entry.name;
    if (name === from) return { agent: { fingerprint: fp, name }, from, updated: [] };
    registry.rename(fp, name);
    const updated = input.updateRules === true ? registry.renameReferences(from, name) : [];
    return { agent: { fingerprint: fp, name }, from, updated };
  });
}

/** Grants or revokes an agent's admin rights. Returns whether anything changed. */
function setAdmin(server, fingerprint, input) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new NetworkError(404, 'No such agent.');
  if (typeof input.admin !== 'boolean') throw new NetworkError(400, 'admin must be true or false.');
  return edit(server, (registry) => {
    const entry = registry.get(fp);
    if (!entry) throw new NetworkError(404, 'No such agent. It may have been removed.');
    const changed = (entry.admin === true) !== input.admin;
    if (changed) registry.setAdmin(fp, input.admin);
    return { agent: { fingerprint: fp, name: entry.name, admin: input.admin }, changed };
  });
}

function describeRule(patterns) {
  if (patterns === undefined) return 'no rule';
  return patterns.length ? patterns.join(' ') : 'nothing';
}

function readRules(allow) {
  if (!allow || typeof allow !== 'object' || Array.isArray(allow)) throw new NetworkError(400, 'Rules must be an object of rule kinds.');
  const rules = {};
  for (const [kind, patterns] of Object.entries(allow)) {
    if (!RULE_KINDS.includes(kind)) throw new NetworkError(400, `Unknown rule “${kind}”. The rules are ${RULE_KINDS.join(', ')}.`);
    if (patterns === null) continue;
    if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === 'string')) {
      throw new NetworkError(400, `The ${kind} rule must be a list of patterns.`);
    }
    const list = [...new Set(patterns.map((p) => p.trim()).filter(Boolean))];
    if (list.length > 256) throw new NetworkError(400, `The ${kind} rule may have at most 256 patterns.`);
    const long = list.find((p) => p.length > 256);
    if (long) throw new NetworkError(400, `Patterns may be at most 256 characters; one in the ${kind} rule is ${long.length}.`);
    rules[kind] = list;
  }
  return rules;
}

function readLimits(limits) {
  if (limits === null || limits === undefined) return null;
  const { rate, burst } = limits;
  if (!(typeof rate === 'number' && Number.isFinite(rate) && rate > 0)) throw new NetworkError(400, 'Enter a rate above 0 messages per second.');
  if (!(Number.isSafeInteger(burst) && burst > 0)) throw new NetworkError(400, 'Enter a burst that is a whole number above 0.');
  return { rate, burst };
}

/** Registry messages are lowercase fragments ("name "x" is already taken"); the page shows sentences. */
function sentence(message) {
  const text = message.charAt(0).toUpperCase() + message.slice(1);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

module.exports = { snapshot, register, unregister, rename, setPermissions, setNetworks, setAdmin, setGroup, removeGroup, identify, NetworkError };
