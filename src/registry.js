'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const P = require('./protocol');
const { RULE_KINDS, AGENT_KINDS, Policy, checkRules, glob, agentPattern, renamePattern } = require('./permissions');

const REGISTRY_VERSION = 1;
/** A lock file older than this is left over from a crashed process, and is taken over. */
const STALE_LOCK_MS = 10_000;

/** The registry file used when none is given: $GORI_REGISTRY, otherwise ~/.gori/registry.json. */
function defaultRegistryPath() {
  return process.env.GORI_REGISTRY || path.join(os.homedir(), '.gori', 'registry.json');
}

/**
 * The authorized clients, stored as plaintext JSON:
 *
 *   {
 *     "version": 1,
 *     "groups": { "<group>": { "allow": { … } } },
 *     "clients": {
 *       "<fingerprint>": {
 *         "name": "...", "networks": ["..."], "registeredAt": "...",
 *         "groups": ["..."], "allow": { … }, "limits": { "rate": 10, "burst": 20 },
 *         "admin": true, "registeredBy": "<fingerprint>"
 *       }
 *     },
 *     "retired": { "<name>": { "fingerprint": "...", "retiredAt": "..." } }
 *   }
 *
 * `groups`, `allow`, `limits`, `admin` and `registeredBy` are optional; see permissions.js for
 * the rule format. `admin` lets the agent manage its network through the server agent (see
 * admin.js); `registeredBy` records the admin that registered it that way. `retired` remembers
 * the names of removed clients, so that an admin can't give a name to a different certificate
 * over the network; registering it offline reuses it.
 *
 * The CLI writes the file, and so does the server when an admin changes the registry. The
 * server reloads the file when it changes.
 */
class Registry {
  constructor(file = defaultRegistryPath()) {
    this.file = path.resolve(file);
    this._clients = new Map(); // fingerprint -> entry
    this._names = new Map(); // name -> fingerprint
    this._groups = new Map(); // group -> { allow }
    this._retired = new Map(); // name -> { fingerprint, retiredAt } of a removed client
    this._policies = new Map(); // fingerprint -> Policy, built on demand
  }

  /** Reads the file. A missing file is an empty registry. On error, the previous contents are kept. */
  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      raw = null;
    }
    const clients = new Map();
    const names = new Map();
    const groups = new Map();
    const retired = new Map();
    if (raw !== null) {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !data.clients || typeof data.clients !== 'object') {
        throw new Error(`invalid registry file ${this.file}: missing "clients"`);
      }
      for (const [name, value] of Object.entries(data.groups ?? {})) {
        groups.set(name, makeGroup(name, value));
      }
      for (const [fingerprint, value] of Object.entries(data.clients)) {
        const entry = makeEntry({ fingerprint, ...value });
        if (names.has(entry.name)) throw new Error(`invalid registry file ${this.file}: duplicate name "${entry.name}"`);
        clients.set(entry.fingerprint, entry);
        names.set(entry.name, entry.fingerprint);
      }
      for (const [name, value] of Object.entries(data.retired ?? {})) {
        const fingerprint = P.normalizeFingerprint(value?.fingerprint);
        if (!fingerprint) throw new Error(`invalid registry file ${this.file}: retired name "${name}" needs a fingerprint`);
        retired.set(name, { fingerprint, retiredAt: value.retiredAt });
      }
    }
    this._clients = clients;
    this._names = names;
    this._groups = groups;
    this._retired = retired;
    this._policies.clear();
    return this;
  }

  /** Writes the file atomically (temp file + rename). */
  save() {
    const groups = {};
    for (const [name, { allow }] of this._groups) groups[name] = { allow };
    const clients = {};
    for (const entry of this._clients.values()) {
      clients[entry.fingerprint] = {
        name: entry.name,
        networks: entry.networks,
        registeredAt: entry.registeredAt,
        registeredBy: entry.registeredBy,
        admin: entry.admin,
        groups: entry.groups.length > 0 ? entry.groups : undefined,
        allow: entry.allow,
        limits: entry.limits,
      };
    }
    const data = {
      version: REGISTRY_VERSION,
      groups: this._groups.size > 0 ? groups : undefined,
      clients,
      retired: this._retired.size > 0 ? Object.fromEntries(this._retired) : undefined,
    };
    const json = JSON.stringify(data, null, 2) + '\n';
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    // Keep the file's permissions; a new file is readable by its owner only.
    let mode = 0o600;
    try {
      mode = fs.statSync(this.file).mode & 0o777;
    } catch {}
    // A fresh, unguessable name opened with "wx" can't be a planted file or symlink.
    const tmp = `${this.file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      fs.fchmodSync(fd, mode);
      fs.writeSync(fd, json);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {}
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  /**
   * Runs `fn` while holding the registry's lock file, so that the CLI and the server never
   * overwrite each other's changes: load, change and save inside it. Waits up to `timeout` ms
   * for another process to finish, then throws an error with code "REGISTRY_LOCKED".
   */
  withLock(fn, { timeout = 5_000 } = {}) {
    const lock = `${this.file}.lock`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx', 0o600));
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released in the meantime
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`the registry ${this.file} is locked by another process (${lock})`), {
          code: 'REGISTRY_LOCKED',
        });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    try {
      return fn(this);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }

  /** Loads the file, applies `change`, and saves it, under the lock. Returns what `change` returns. */
  update(change, options) {
    return this.withLock(() => {
      this.load();
      const result = change(this);
      this.save();
      return result;
    }, options);
  }

  get(fingerprint) {
    return this._clients.get(fingerprint);
  }

  getByName(name) {
    const fingerprint = this._names.get(name);
    return fingerprint === undefined ? undefined : this._clients.get(fingerprint);
  }

  /** Looks up a client by name or fingerprint. */
  resolve(target) {
    const fingerprint = P.normalizeFingerprint(target);
    return fingerprint ? this.get(fingerprint) : this.getByName(target);
  }

  list() {
    return [...this._clients.values()];
  }

  listGroups() {
    return [...this._groups].map(([name, { allow }]) => ({
      name,
      allow,
      members: this.list().filter((entry) => entry.groups.includes(name)).map((entry) => entry.name),
    }));
  }

  /** The effective permissions of a client (its own rules merged with its groups'). */
  policy(fingerprint) {
    let policy = this._policies.get(fingerprint);
    if (!policy) {
      const entry = this.get(fingerprint);
      if (!entry) return undefined;
      policy = new Policy(entry, this._groups);
      this._policies.set(fingerprint, policy);
    }
    return policy;
  }

  /**
   * Registers a client. Re-registering a fingerprint with `force` keeps its groups, rules, limits
   * and admin flag unless they are given.
   */
  add({ fingerprint, name, networks, groups, admin, registeredBy }, { force = false } = {}) {
    const existing = this._clients.get(P.normalizeFingerprint(fingerprint));
    const entry = makeEntry({
      fingerprint,
      name,
      networks,
      registeredAt: new Date().toISOString(),
      registeredBy,
      admin: admin ?? existing?.admin,
      groups: groups ?? existing?.groups,
      allow: existing?.allow,
      limits: existing?.limits,
    });
    if (existing && !force) {
      throw new Error(`certificate ${entry.fingerprint} is already registered as "${existing.name}"`);
    }
    const owner = this._names.get(entry.name);
    if (owner !== undefined && owner !== entry.fingerprint) throw new Error(`name "${entry.name}" is already taken`);
    if (existing) {
      this._names.delete(existing.name);
      if (existing.name !== entry.name) this._retire(existing);
    }
    this._clients.set(entry.fingerprint, entry);
    this._names.set(entry.name, entry.fingerprint);
    this._retired.delete(entry.name);
    this._policies.clear();
    return entry;
  }

  /** Removes a client by name or fingerprint. Returns the removed entry, or undefined. */
  remove(target) {
    const entry = this.resolve(target);
    if (!entry) return undefined;
    this._clients.delete(entry.fingerprint);
    this._names.delete(entry.name);
    this._retire(entry);
    this._policies.clear();
    return entry;
  }

  /**
   * Renames a client, keeping everything else. Its old name stays reserved for its certificate,
   * like a removed client's, so it can't be handed to another certificate by an admin agent.
   * Rules that name it are not changed.
   */
  rename(target, name) {
    const entry = this._mustResolve(target);
    if (name === entry.name) return entry;
    const renamed = makeEntry({ ...entry, name });
    const owner = this._names.get(name);
    if (owner !== undefined) throw new Error(`name "${name}" is already taken`);
    this._names.delete(entry.name);
    this._retire(entry);
    this._names.set(name, entry.fingerprint);
    this._retired.delete(name);
    this._clients.set(entry.fingerprint, renamed);
    this._policies.clear();
    return renamed;
  }

  /**
   * How renaming agent `from` to `to` bears on the rules of agents and groups, which match agents
   * by name: `exact` patterns name `from`; `stops` are wildcards that match `from` but not `to`;
   * `starts` are wildcards that match `to` but not `from`. Each item is { subject, kind, pattern },
   * where subject is an agent's name or "@group".
   */
  renameEffects(from, to) {
    const effects = { exact: [], stops: [], starts: [] };
    for (const { subject, allow } of this._ruleSubjects()) {
      for (const kind of AGENT_KINDS) {
        for (const pattern of allow[kind] ?? []) {
          const agent = agentPattern(kind, pattern);
          if (agent.startsWith('@')) continue;
          const item = { subject, kind, pattern };
          const before = glob(agent)(from);
          const after = glob(agent)(to);
          if (agent === from) effects.exact.push(item);
          else if (before && !after) effects.stops.push(item);
          else if (!before && after) effects.starts.push(item);
        }
      }
    }
    return effects;
  }

  /**
   * Changes the rule patterns, of agents and groups, that name agent `from` exactly to name `to`,
   * as after a rename. Wildcards are left alone. Returns the changed rules as "<subject> <kind>".
   */
  renameReferences(from, to) {
    const changed = [];
    for (const { subject, target, allow } of this._ruleSubjects()) {
      for (const kind of AGENT_KINDS) {
        const patterns = allow[kind];
        if (!patterns) continue;
        const next = [...new Set(patterns.map((p) => renamePattern(kind, p, from, to)))];
        if (next.length === patterns.length && next.every((p, i) => p === patterns[i])) continue;
        this.allow(target, kind, next, { replace: true });
        changed.push(`${subject} ${kind}`);
      }
    }
    return changed;
  }

  _ruleSubjects() {
    return [
      ...this.list().map((e) => ({ subject: e.name, target: e.fingerprint, allow: e.allow ?? {} })),
      ...[...this._groups].map(([name, { allow }]) => ({ subject: `@${name}`, target: `@${name}`, allow })),
    ];
  }

  /** The retired name's last certificate, if `name` belonged to a removed client. */
  retired(name) {
    return this._retired.get(name);
  }

  _retire(entry) {
    this._retired.set(entry.name, { fingerprint: entry.fingerprint, retiredAt: new Date().toISOString() });
  }

  /**
   * Moves a client to a new certificate, keeping its name, networks, groups, rules, limits and
   * admin flag. Connections made with the old certificate are closed on the next reload.
   */
  rekey(target, fingerprint) {
    const entry = this._mustResolve(target);
    const fp = P.normalizeFingerprint(fingerprint);
    if (!fp) throw new Error(`invalid fingerprint "${fingerprint}"`);
    if (fp === entry.fingerprint) throw new Error(`"${entry.name}" already uses certificate ${fp}`);
    const owner = this._clients.get(fp);
    if (owner) throw new Error(`certificate ${fp} is already registered as "${owner.name}"`);
    const moved = { ...entry, fingerprint: fp, registeredAt: new Date().toISOString() };
    this._clients.delete(entry.fingerprint);
    this._clients.set(fp, moved);
    this._names.set(moved.name, fp);
    // Agents this one registered as an admin still point at it.
    for (const other of this._clients.values()) {
      if (other.registeredBy === entry.fingerprint) other.registeredBy = fp;
    }
    this._policies.clear();
    return moved;
  }

  /** Adds a client to a network. */
  addNetwork(target, network) {
    const entry = this._mustResolve(target);
    const error = P.checkNetwork(network);
    if (error) throw new Error(error);
    if (!entry.networks.includes(network)) entry.networks = [...entry.networks, network];
  }

  /** Removes a client from a network, and from the registry if it was its last one. Returns true if the client was removed. */
  removeNetwork(target, network) {
    const entry = this._mustResolve(target);
    entry.networks = entry.networks.filter((name) => name !== network);
    if (entry.networks.length > 0) return false;
    this.remove(entry.fingerprint);
    return true;
  }

  /** Grants or revokes the admin privilege. */
  setAdmin(target, admin) {
    const entry = this._mustResolve(target);
    entry.admin = admin ? true : undefined;
  }

  /**
   * Adds patterns to a rule of an agent (name or fingerprint) or a group (`@name`).
   * `patterns: null` removes the rule (unrestricted); `[]` with `replace` allows nothing.
   */
  allow(subject, kind, patterns, { replace = false } = {}) {
    if (!RULE_KINDS.includes(kind)) throw new Error(`unknown rule "${kind}" (expected one of ${RULE_KINDS.join(', ')})`);
    this._updateRules(subject, (allow) => {
      if (patterns === null) delete allow[kind];
      else allow[kind] = [...new Set([...(replace ? [] : allow[kind] ?? []), ...patterns])];
    });
  }

  /** Removes patterns from a rule. Removing the last pattern leaves an empty rule, which allows nothing. */
  disallow(subject, kind, patterns) {
    if (!RULE_KINDS.includes(kind)) throw new Error(`unknown rule "${kind}" (expected one of ${RULE_KINDS.join(', ')})`);
    this._updateRules(subject, (allow) => {
      if (allow[kind] === undefined) throw new Error(`${subject} has no "${kind}" rule`);
      allow[kind] = allow[kind].filter((pattern) => !patterns.includes(pattern));
    });
  }

  /** Adds agents to a group. Groups need no definition; a group without rules is just a label. */
  join(group, targets) {
    checkGroupName(group);
    for (const target of targets) {
      const entry = this._mustResolve(target);
      if (!entry.groups.includes(group)) entry.groups = [...entry.groups, group];
    }
    this._policies.clear();
  }

  leave(group, targets) {
    for (const target of targets) {
      const entry = this._mustResolve(target);
      entry.groups = entry.groups.filter((name) => name !== group);
    }
    this._policies.clear();
  }

  /** Deletes a group's rules and removes every agent from it. */
  removeGroup(group) {
    let found = this._groups.delete(group);
    for (const entry of this._clients.values()) {
      if (!entry.groups.includes(group)) continue;
      entry.groups = entry.groups.filter((name) => name !== group);
      found = true;
    }
    if (!found) throw new Error(`no group "${group}"`);
    this._policies.clear();
  }

  /** Sets an agent's rate limit (`{ rate, burst }`), or clears it with null to use the server default. */
  setLimits(target, limits) {
    const entry = this._mustResolve(target);
    entry.limits = limits === null ? undefined : makeLimits(limits, entry.name);
  }

  _updateRules(subject, update) {
    if (subject.startsWith('@')) {
      const name = subject.slice(1);
      checkGroupName(name);
      const group = this._groups.get(name) ?? { allow: {} };
      const allow = { ...group.allow };
      update(allow);
      this._groups.set(name, makeGroup(name, { allow }));
    } else {
      const entry = this._mustResolve(subject);
      const allow = { ...entry.allow };
      update(allow);
      const error = checkRules(allow);
      if (error) throw new Error(`${entry.name}: ${error}`);
      entry.allow = Object.keys(allow).length > 0 ? allow : undefined;
    }
    this._policies.clear();
  }

  _mustResolve(target) {
    const entry = this.resolve(target);
    if (!entry) throw new Error(`no registered client matches "${target}"`);
    return entry;
  }
}

function checkGroupName(name) {
  const error = P.checkName(name);
  if (error) throw new Error(`invalid group name "${name}": ${error.replace(/^name/, 'group name')}`);
}

function makeGroup(name, value) {
  checkGroupName(name);
  const allow = value?.allow ?? {};
  const error = checkRules(allow);
  if (error) throw new Error(`group "${name}": ${error}`);
  return { allow };
}

function makeLimits(limits, name) {
  if (limits === undefined) return undefined;
  const { rate, burst } = limits ?? {};
  if (!(Number.isFinite(rate) && rate > 0) || !(Number.isSafeInteger(burst) && burst > 0)) {
    throw new Error(`client "${name}": limits must be { rate: <messages per second>, burst: <integer> }`);
  }
  return { rate, burst };
}

function makeEntry({ fingerprint, name, networks, registeredAt, registeredBy, admin, groups = [], allow, limits }) {
  const fp = P.normalizeFingerprint(fingerprint);
  if (!fp) throw new Error(`invalid fingerprint "${fingerprint}"`);
  const nameError = P.checkName(name);
  if (nameError) throw new Error(`invalid name "${name}": ${nameError}`);
  if (name.toLowerCase() === P.SERVER_AGENT_NAME) throw new Error(`invalid name "${name}": it is reserved for the server agent`);
  if (admin !== undefined && typeof admin !== 'boolean') throw new Error(`client "${name}": admin must be true or false`);
  if (registeredBy !== undefined && !P.isFingerprint(registeredBy)) {
    throw new Error(`client "${name}": registeredBy must be a fingerprint`);
  }
  if (!Array.isArray(networks) || networks.length === 0) {
    throw new Error(`client "${name}" must belong to at least one network`);
  }
  for (const network of networks) {
    const networkError = P.checkNetwork(network);
    if (networkError) throw new Error(`client "${name}": ${networkError}`);
  }
  if (!Array.isArray(groups)) throw new Error(`client "${name}": groups must be an array`);
  groups.forEach(checkGroupName);
  const rulesError = checkRules(allow);
  if (rulesError) throw new Error(`client "${name}": ${rulesError}`);
  return {
    fingerprint: fp,
    name,
    networks: [...new Set(networks)],
    registeredAt: typeof registeredAt === 'string' ? registeredAt : undefined,
    registeredBy,
    admin: admin === true ? true : undefined,
    groups: [...new Set(groups)],
    allow,
    limits: makeLimits(limits, name),
  };
}

module.exports = { Registry, defaultRegistryPath };
