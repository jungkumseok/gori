'use strict';

/**
 * Permission rules are allowlists, stored in the registry on agents and on groups:
 *
 *   "allow": {
 *     "publish":   ["tasks.*"],             topics the agent may publish to
 *     "subscribe": ["tasks.*", "status"],   topics the agent may subscribe to
 *     "call":      ["writer:draft", "@workers:*"],   <agent>:<method> the agent may request
 *     "send":      ["planner"],             agents the agent may direct-message
 *     "from":      ["planner", "@ops"]      agents allowed to call or message this agent
 *   }
 *
 * Patterns use `*` as a wildcard for any run of characters. Agent patterns match names, or
 * `@group` matches the members of a group. A `call` pattern without a `:` means any method.
 *
 * A rule kind that the agent and none of its groups define is unrestricted. Once any of them
 * defines it, only the union of their patterns is allowed (`[]` allows nothing).
 */

const RULE_KINDS = Object.freeze(['publish', 'subscribe', 'call', 'send', 'from']);
/** The kinds that limit what an agent may do, as opposed to `from`, which limits who may reach it. */
const ACTION_KINDS = Object.freeze(['publish', 'subscribe', 'call', 'send']);
const MAX_PATTERN_LENGTH = 256;
const MAX_PATTERNS = 256;

function checkRules(allow) {
  if (allow === undefined) return null;
  if (!allow || typeof allow !== 'object' || Array.isArray(allow)) return '"allow" must be an object';
  for (const [kind, patterns] of Object.entries(allow)) {
    if (!RULE_KINDS.includes(kind)) return `unknown rule "${kind}" (expected one of ${RULE_KINDS.join(', ')})`;
    if (!Array.isArray(patterns)) return `"allow.${kind}" must be an array of patterns`;
    if (patterns.length > MAX_PATTERNS) return `"allow.${kind}" may have at most ${MAX_PATTERNS} patterns`;
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
        return `"allow.${kind}" patterns must be non-empty strings of at most ${MAX_PATTERN_LENGTH} characters`;
      }
    }
  }
  return null;
}

/**
 * Compiles a `*` glob into a matcher. It uses no regular expressions, so no pattern can make it
 * backtrack: the literal parts between the stars must appear in order, the first at the start
 * and the last at the end. Matching each part at its leftmost position is correct when `*` is
 * the only wildcard.
 */
function glob(pattern) {
  if (pattern === '*') return () => true;
  const parts = pattern.split('*');
  if (parts.length === 1) return (value) => value === pattern;
  const first = parts[0];
  const last = parts[parts.length - 1];
  const middle = parts.slice(1, -1).filter((part) => part !== '');
  return (value) => {
    if (value.length < first.length + last.length || !value.startsWith(first) || !value.endsWith(last)) return false;
    const end = value.length - last.length;
    let at = first.length;
    for (const part of middle) {
      const found = value.indexOf(part, at);
      if (found === -1 || found + part.length > end) return false;
      at = found + part.length;
    }
    return true;
  };
}

/** Matches a registry entry by name glob, or by group membership for `@group`. */
function agentMatcher(pattern) {
  if (pattern.startsWith('@')) {
    const group = pattern.slice(1);
    return (entry) => entry.groups.includes(group);
  }
  const matchName = glob(pattern);
  return (entry) => matchName(entry.name);
}

function compileRule(kind, patterns) {
  switch (kind) {
    case 'publish':
    case 'subscribe':
      return patterns.map(glob);
    case 'send':
    case 'from':
      return patterns.map(agentMatcher);
    case 'call':
      return patterns.map((pattern) => {
        const [agent, method] = splitCall(pattern);
        const matchAgent = agentMatcher(agent);
        const matchMethod = glob(method);
        return (entry, name) => matchAgent(entry) && matchMethod(name);
      });
  }
}

/** Splits a call pattern into its agent and method parts. A bare agent means any method. */
function splitCall(pattern) {
  const colon = pattern.indexOf(':');
  return colon === -1 ? [pattern, '*'] : [pattern.slice(0, colon), pattern.slice(colon + 1)];
}

/**
 * Whether everything `pattern` matches is also matched by `cap`. Matching the cap glob against
 * the pattern's own text is sound: the cap's literal characters can never match a `*` in the
 * pattern, so each of those is absorbed by a wildcard of the cap. It is conservative, though: a
 * pattern that only several cap patterns cover together is not covered.
 */
function patternCovers(kind, cap, pattern) {
  if (kind === 'publish' || kind === 'subscribe') return glob(cap)(pattern);
  if (kind === 'call') {
    const [capAgent, capMethod] = splitCall(cap);
    const [agent, method] = splitCall(pattern);
    return agentCovers(capAgent, agent) && glob(capMethod)(method);
  }
  return agentCovers(cap, pattern);
}

function agentCovers(cap, pattern) {
  if (cap === '*' || cap === pattern) return true;
  // A group can contain any name, so only "*" or the same group covers it.
  if (cap.startsWith('@') || pattern.startsWith('@')) return false;
  return glob(cap)(pattern);
}

/**
 * The first of `kinds` in which `rules` allows something that `cap` does not, or null.
 * Both are effective rules (`Policy.rules`), where a missing kind is unrestricted.
 */
function exceeds(rules, cap, kinds = ACTION_KINDS) {
  for (const kind of kinds) {
    if (cap[kind] === undefined) continue;
    if (rules[kind] === undefined) return kind;
    if (!rules[kind].every((pattern) => cap[kind].some((c) => patternCovers(kind, c, pattern)))) return kind;
  }
  return null;
}

/** Rules that allow what either `a` or `b` allows. */
function unionRules(a, b) {
  const rules = {};
  for (const kind of RULE_KINDS) {
    if (a[kind] !== undefined && b[kind] !== undefined) rules[kind] = [...new Set([...a[kind], ...b[kind]])];
  }
  return rules;
}

/** The effective permissions of one agent: its own rules merged with those of its groups. */
class Policy {
  constructor(entry, groups) {
    this.rules = {}; // kind -> patterns, or undefined when unrestricted
    this._matchers = {};
    const sources = [entry.allow, ...entry.groups.map((name) => groups.get(name)?.allow)];
    for (const kind of RULE_KINDS) {
      const defined = sources.filter((allow) => allow?.[kind] !== undefined);
      if (defined.length === 0) continue;
      const patterns = [...new Set(defined.flatMap((allow) => allow[kind]))];
      this.rules[kind] = patterns;
      this._matchers[kind] = compileRule(kind, patterns);
    }
  }

  canPublish(topic) {
    return this._allows('publish', topic);
  }

  canSubscribe(topic) {
    return this._allows('subscribe', topic);
  }

  /** Whether this agent may request `method` from the target entry. */
  canCall(target, method) {
    return this._allows('call', target, method);
  }

  canSend(target) {
    return this._allows('send', target);
  }

  /** Whether this agent accepts requests and direct messages from the caller entry. */
  accepts(caller) {
    return this._allows('from', caller);
  }

  _allows(kind, ...args) {
    const matchers = this._matchers[kind];
    return !matchers || matchers.some((match) => match(...args));
  }
}

/** The kinds whose patterns name agents: `call` in its agent part, before any `:`. */
const AGENT_KINDS = Object.freeze(['call', 'send', 'from']);

/** The agent part of a `call`, `send` or `from` pattern. */
function agentPattern(kind, pattern) {
  return kind === 'call' ? splitCall(pattern)[0] : pattern;
}

/** A pattern with its agent part changed from `from` to `to`, if it names `from` exactly. */
function renamePattern(kind, pattern, from, to) {
  if (agentPattern(kind, pattern) !== from) return pattern;
  return kind === 'call' && pattern.includes(':') ? `${to}${pattern.slice(pattern.indexOf(':'))}` : to;
}

module.exports = { RULE_KINDS, ACTION_KINDS, AGENT_KINDS, Policy, checkRules, exceeds, unionRules, glob, agentPattern, renamePattern };
