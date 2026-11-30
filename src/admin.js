'use strict';

const P = require('./protocol');
const { Registry } = require('./registry');
const { ACTION_KINDS, RULE_KINDS, exceeds, unionRules } = require('./permissions');
const { compileSchema } = require('./schema');

/**
 * The server agent: a built-in agent, named "gori", in every network. Agents registered as admins
 * call it to manage the registry over the network, for the network they are connected to.
 *
 * An admin may hold the private key of any agent it registers, so whatever that agent can do, the
 * admin can do. The guards keep an admin from gaining anything through the agents it manages:
 *
 * - Scope: an admin sees and changes only the agents in its own network. Rules, groups and limits
 *   apply in every network, so it may only change them for agents that are in no other network.
 *   Unregistering removes the agent from this network only. Agents of other networks can only be
 *   added offline.
 * - Admins: the admin flag is granted offline only, and admins (the caller included) are changed
 *   offline only.
 * - Cap: after a change, an agent may not publish, subscribe, call or send anything that neither
 *   the admin nor the agent itself could before; its rate limit may not exceed both of theirs; its
 *   own `from` rule may only narrow; and no agent's `from` rule may newly accept it unless it
 *   accepts the admin. New agents start from a copy of the admin's own rules and limits, and may
 *   only join groups the admin is in.
 * - Names: a name that belonged to a removed agent can't be given to another certificate.
 *
 * Every change is checked on a fresh copy of the registry file, then saved and applied at once.
 */
class ServerAgent {
  constructor(server, id) {
    this.server = server;
    this.id = id;
    this.name = P.SERVER_AGENT_NAME;
    /** What call rules are matched against: `gori:<method>`. */
    this.entry = { fingerprint: id, name: this.name, networks: [], groups: [] };
    this.methods = Object.entries(METHODS).map(([name, { description, input, output }]) => ({ name, description, input, output }));
    this._validators = new Map(
      Object.entries(METHODS).map(([name, { input }]) => [name, input === undefined ? null : compileSchema(input)]),
    );
  }

  /** Whether a message addressed to `to` is for the server agent. */
  isTarget(to) {
    return to === this.name || P.normalizeFingerprint(to) === this.id;
  }

  description(network) {
    return `The gori server. Admins call it to manage the agents registered in network "${network}".`;
  }

  /** Handles a request from an admin's connection. Returns the reply, or throws an AdminError. */
  call(conn, method, body) {
    const spec = METHODS[method];
    if (!spec) throw new AdminError('METHOD_NOT_FOUND', `no handler for method "${method}"`);
    const input = body ?? {};
    const errors = this._validators.get(method)?.(input);
    if (errors) throw new AdminError('INVALID_INPUT', `invalid input for "${method}": ${errors.join('; ')}`, errors);

    // A scratch copy: nothing takes effect unless every check passes and it is saved. The lock
    // keeps a CLI command from changing the file in between; the wait is short, since it blocks
    // the server.
    const registry = new Registry(this.server.registry.file);
    let op;
    let result;
    try {
      registry.withLock(
        () => {
          try {
            registry.load();
          } catch (err) {
            throw new AdminError('REGISTRY_ERROR', `cannot read the registry: ${err.message}`);
          }
          const caller = registry.get(conn.id);
          if (!caller?.admin || !caller.networks.includes(conn.network)) {
            throw new AdminError('FORBIDDEN', `"${conn.name}" is not an admin`);
          }
          op = new Operation(this, registry, caller, conn.network);
          try {
            result = spec.run(op, input);
          } catch (err) {
            if (err instanceof AdminError) throw err;
            throw new AdminError('BAD_REQUEST', err.message);
          }
          if (op.changed.size > 0) registry.save();
        },
        { timeout: 250 },
      );
    } catch (err) {
      if (err.code === 'REGISTRY_LOCKED') throw new AdminError('REGISTRY_BUSY', 'the registry is being changed; try again');
      throw err;
    }
    if (op.changed.size > 0) {
      this.server.reloadRegistry();
      this.server.emit('registryChange', {
        by: { id: conn.id, name: conn.name },
        network: conn.network,
        method,
        agents: [...op.changed],
      });
    }
    return result;
  }
}

/** One request: the scratch registry, the admin making it, and the checks. */
class Operation {
  constructor(agent, registry, caller, network) {
    this.agent = agent;
    this.registry = registry;
    this.caller = caller;
    this.network = network;
    this.changed = new Set(); // names of the agents changed
  }

  /** The agent named `target` in this network. */
  find(target) {
    const entry = this.registry.resolve(target);
    if (!entry || !entry.networks.includes(this.network)) {
      throw new AdminError('NOT_FOUND', `no agent "${target}" in network "${this.network}"`);
    }
    return entry;
  }

  /** The agent named `target`, if this admin may change its rules, groups and limits. */
  findManageable(target) {
    const entry = this.find(target);
    this.checkNotAdmin(entry);
    if (entry.networks.some((network) => network !== this.network)) {
      throw new AdminError(
        'FORBIDDEN',
        `"${entry.name}" is also in other networks, where its rules apply too; change it offline`,
      );
    }
    return entry;
  }

  checkNotAdmin(entry) {
    if (entry.admin) throw new AdminError('FORBIDDEN', `"${entry.name}" is an admin; admins can only be changed offline`);
  }

  /** What an agent can do now, to compare against after a change. */
  snapshot(entry) {
    return {
      rules: this.registry.policy(entry.fingerprint).rules,
      limits: this.limitsOf(entry),
      acceptedBy: new Set(this.fromRules().filter((other) => other.policy.accepts(entry)).map((other) => other.fingerprint)),
    };
  }

  /** Throws unless the agent, as changed, stays within what the admin or the agent itself could do. */
  checkCap(entry, before = null) {
    const caller = this.caller;
    const rules = this.registry.policy(entry.fingerprint).rules;
    const callerRules = this.registry.policy(caller.fingerprint).rules;
    const kind = exceeds(rules, before ? unionRules(callerRules, before.rules) : callerRules);
    if (kind) {
      throw new AdminError('FORBIDDEN', `"${entry.name}" may not ${VERBS[kind]} more than you may (rule "${kind}")`);
    }

    // Loosening an existing agent's "from" rule would let the admin (or anyone) reach it.
    if (before && exceeds(rules, before.rules, ['from'])) {
      throw new AdminError('FORBIDDEN', `the "from" rule of "${entry.name}" can only be narrowed over the network`);
    }

    const limits = this.limitsOf(entry);
    const cap = this.limitsOf(caller);
    const rate = Math.max(cap.rate, before?.limits.rate ?? 0);
    const burst = Math.max(cap.burst, before?.limits.burst ?? 0);
    if (limits.rate > rate || limits.burst > burst) {
      throw new AdminError('FORBIDDEN', `"${entry.name}" may not have a higher rate limit than you`);
    }

    for (const other of this.fromRules()) {
      if (other.fingerprint === entry.fingerprint || other.fingerprint === caller.fingerprint) continue;
      if (!other.policy.accepts(entry) || other.policy.accepts(caller) || before?.acceptedBy.has(other.fingerprint)) continue;
      throw new AdminError(
        'FORBIDDEN',
        `"${other.name}" would accept calls and messages from "${entry.name}", but not from you (its "from" rule)`,
      );
    }
  }

  /** The agents in this network that restrict who may reach them. */
  fromRules() {
    return this.registry
      .list()
      .filter((entry) => entry.networks.includes(this.network))
      .map((entry) => ({ ...entry, policy: this.registry.policy(entry.fingerprint) }))
      .filter((entry) => entry.policy.rules.from !== undefined);
  }

  limitsOf(entry) {
    const limits = entry.limits ?? this.agent.server.options.rateLimit;
    return limits || { rate: Infinity, burst: Infinity };
  }

  describe(entry) {
    const policy = this.registry.policy(entry.fingerprint);
    const limits = this.limitsOf(entry);
    return {
      id: entry.fingerprint,
      name: entry.name,
      online: this.agent.server._isOnline(this.network, entry.fingerprint),
      admin: entry.admin === true,
      groups: entry.groups,
      allow: entry.allow ?? {},
      rules: policy.rules,
      limits: Number.isFinite(limits.rate) ? limits : null,
      registeredBy: entry.registeredBy,
      manageable: !entry.admin && entry.networks.every((network) => network === this.network),
    };
  }

  /** Applies `change` to a manageable agent and checks the result against the cap. */
  update(target, change) {
    const entry = this.findManageable(target);
    const before = this.snapshot(entry);
    change(entry);
    this.checkCap(this.registry.get(entry.fingerprint), before);
    this.changed.add(entry.name);
    return this.describe(this.registry.get(entry.fingerprint));
  }
}

const VERBS = { publish: 'publish', subscribe: 'subscribe', call: 'call', send: 'message' };

const AGENT = { type: 'string', minLength: 1, description: 'An agent name or fingerprint' };
const PATTERNS = { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 } };
const RULES = {
  type: 'object',
  description: 'Allowlists by kind. A kind that is left out is unrestricted; [] allows nothing.',
  properties: Object.fromEntries(RULE_KINDS.map((kind) => [kind, PATTERNS])),
  additionalProperties: false,
};
const LIMITS = {
  type: 'object',
  properties: {
    rate: { type: 'number', exclusiveMinimum: 0, description: 'Events and requests per second' },
    burst: { type: 'integer', minimum: 1 },
  },
  required: ['rate', 'burst'],
  additionalProperties: false,
};
const AGENT_INFO = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    online: { type: 'boolean' },
    admin: { type: 'boolean' },
    groups: { type: 'array', items: { type: 'string' } },
    allow: { ...RULES, description: "The agent's own rules" },
    rules: { ...RULES, description: 'The effective rules: its own merged with its groups\'' },
    limits: { anyOf: [LIMITS, { type: 'null' }], description: 'The effective rate limit; null when unlimited' },
    registeredBy: { type: 'string', description: 'The fingerprint of the admin that registered it, if one did' },
    manageable: { type: 'boolean', description: 'Whether you may change its rules, groups and limits' },
  },
};
const GROUP_CHANGE = {
  type: 'object',
  properties: { group: { type: 'string', minLength: 1 }, agents: { type: 'array', items: AGENT, minItems: 1 } },
  required: ['group', 'agents'],
  additionalProperties: false,
};

const METHODS = {
  register: {
    description:
      'Register an agent in this network, from its certificate (PEM) or its SHA-256 fingerprint. ' +
      'Unless "allow" or "limits" say otherwise, it gets a copy of your own rules and rate limit, and it can never get ' +
      'more than you have. It may only join groups you are in. A certificate registered in another network, or a ' +
      'name that belonged to a removed agent, can only be used offline.',
    input: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 64, description: 'A unique name: letters, digits, ".", "_" and "-"' },
        cert: { type: 'string', minLength: 1, description: "The agent's certificate in PEM format" },
        fingerprint: { type: 'string', minLength: 1, description: "Or the SHA-256 fingerprint of the agent's certificate" },
        groups: { type: 'array', items: { type: 'string', minLength: 1 } },
        allow: { ...RULES, description: 'Rules that replace the copy of yours, kind by kind' },
        limits: LIMITS,
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: AGENT_INFO,
    run(op, { name, cert, fingerprint, groups = [], allow, limits }) {
      const { registry, caller, network } = op;
      if ((cert === undefined) === (fingerprint === undefined)) {
        throw new AdminError('INVALID_INPUT', 'give either "cert" or "fingerprint"');
      }
      let fp;
      if (cert !== undefined) {
        let validity;
        try {
          fp = P.fingerprintFromPem(cert);
          validity = P.certValidity(cert);
        } catch {
          throw new AdminError('INVALID_INPUT', '"cert" is not a PEM certificate');
        }
        if (P.checkValidity(validity) === 'CERT_EXPIRED') {
          throw new AdminError('CERT_EXPIRED', `this certificate expired at ${new Date(validity.notAfter).toISOString()}`);
        }
      } else {
        fp = P.normalizeFingerprint(fingerprint);
        if (!fp) throw new AdminError('INVALID_INPUT', '"fingerprint" is not a SHA-256 fingerprint');
      }
      if (fp === op.agent.id) throw new AdminError('FORBIDDEN', 'that is the server\'s own certificate');

      const existing = registry.get(fp);
      if (existing?.networks.includes(network)) {
        throw new AdminError('ALREADY_REGISTERED', `this certificate is already registered as "${existing.name}"`);
      }
      if (existing) {
        // Its rules would follow it here, and its own network's admins would lose control of it.
        throw new AdminError('ALREADY_REGISTERED', 'this certificate is registered in another network; add it to this one offline');
      }
      const retired = registry.retired(name);
      if (retired && retired.fingerprint !== fp) {
        // Agents that address the name would reach the new certificate instead.
        throw new AdminError('FORBIDDEN', `the name "${name}" belonged to another certificate; it can only be reused offline`);
      }

      for (const group of groups) {
        if (!caller.groups.includes(group)) {
          throw new AdminError('FORBIDDEN', `you can only add agents to groups you are in, and you are not in "${group}"`);
        }
      }
      registry.add({ fingerprint: fp, name, networks: [network], groups, registeredBy: caller.fingerprint });
      // Start from a copy of the admin's own permissions; the requested rules replace them kind by kind.
      const own = registry.policy(caller.fingerprint).rules;
      for (const kind of ACTION_KINDS) {
        const patterns = allow?.[kind] ?? own[kind];
        if (patterns !== undefined) registry.allow(fp, kind, patterns, { replace: true });
      }
      if (allow?.from !== undefined) registry.allow(fp, 'from', allow.from, { replace: true });
      registry.setLimits(fp, limits ?? caller.limits ?? null);
      op.checkCap(registry.get(fp));
      op.changed.add(name);
      return op.describe(registry.get(fp));
    },
  },

  unregister: {
    description:
      'Remove an agent from this network. Its connections to this network are closed. An agent in no other network ' +
      'is removed from the registry.',
    input: { type: 'object', properties: { agent: AGENT }, required: ['agent'], additionalProperties: false },
    output: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        deleted: { type: 'boolean', description: 'Whether it was removed from the registry altogether' },
      },
    },
    run(op, { agent }) {
      const entry = op.find(agent);
      op.checkNotAdmin(entry);
      const deleted = op.registry.removeNetwork(entry.fingerprint, op.network);
      op.changed.add(entry.name);
      return { id: entry.fingerprint, name: entry.name, deleted };
    },
  },

  list: {
    description: 'List the agents registered in this network.',
    output: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          online: { type: 'boolean' },
          admin: { type: 'boolean' },
          groups: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    run(op) {
      return op.registry
        .list()
        .filter((entry) => entry.networks.includes(op.network))
        .map(({ fingerprint, name, admin, groups }) => ({
          id: fingerprint,
          name,
          online: op.agent.server._isOnline(op.network, fingerprint),
          admin: admin === true,
          groups,
        }));
    },
  },

  show: {
    description: "Show an agent's groups, rules, effective permissions and rate limit.",
    input: { type: 'object', properties: { agent: AGENT }, required: ['agent'], additionalProperties: false },
    output: AGENT_INFO,
    run(op, { agent }) {
      return op.describe(op.find(agent));
    },
  },

  'group.join': {
    description: 'Add agents to a group. You can only add agents to groups you are in.',
    input: GROUP_CHANGE,
    output: { type: 'array', items: AGENT_INFO },
    run(op, { group, agents }) {
      if (!op.caller.groups.includes(group)) {
        throw new AdminError('FORBIDDEN', `you can only add agents to groups you are in, and you are not in "${group}"`);
      }
      return agents.map((agent) => op.update(agent, (entry) => op.registry.join(group, [entry.fingerprint])));
    },
  },

  'group.leave': {
    description: 'Remove agents from a group.',
    input: GROUP_CHANGE,
    output: { type: 'array', items: AGENT_INFO },
    run(op, { group, agents }) {
      return agents.map((agent) => op.update(agent, (entry) => op.registry.leave(group, [entry.fingerprint])));
    },
  },

  allow: {
    description:
      'Add patterns to one of an agent\'s rules, or replace the rule with "replace". "patterns": null removes the rule ' +
      '(unrestricted). Kinds: publish and subscribe (topic patterns), call ("<agent>:<method>"), send (agents), and ' +
      'from (agents allowed to call or message this one). "*" is a wildcard; "@group" matches the members of a group.',
    input: {
      type: 'object',
      properties: {
        agent: AGENT,
        kind: { enum: RULE_KINDS },
        patterns: { anyOf: [PATTERNS, { type: 'null' }] },
        replace: { type: 'boolean' },
      },
      required: ['agent', 'kind', 'patterns'],
      additionalProperties: false,
    },
    output: AGENT_INFO,
    run(op, { agent, kind, patterns, replace = false }) {
      return op.update(agent, (entry) => op.registry.allow(entry.fingerprint, kind, patterns, { replace }));
    },
  },

  disallow: {
    description: "Remove patterns from one of an agent's rules. Removing the last pattern leaves a rule that allows nothing.",
    input: {
      type: 'object',
      properties: { agent: AGENT, kind: { enum: RULE_KINDS }, patterns: PATTERNS },
      required: ['agent', 'kind', 'patterns'],
      additionalProperties: false,
    },
    output: AGENT_INFO,
    run(op, { agent, kind, patterns }) {
      return op.update(agent, (entry) => op.registry.disallow(entry.fingerprint, kind, patterns));
    },
  },

  limit: {
    description: "Set an agent's rate limit for events and requests, or null for the server default.",
    input: {
      type: 'object',
      properties: { agent: AGENT, limits: { anyOf: [LIMITS, { type: 'null' }] } },
      required: ['agent', 'limits'],
      additionalProperties: false,
    },
    output: AGENT_INFO,
    run(op, { agent, limits }) {
      return op.update(agent, (entry) => op.registry.setLimits(entry.fingerprint, limits));
    },
  },
};

class AdminError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

module.exports = { ServerAgent, AdminError };
