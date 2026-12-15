'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Registry } = require('../src');
const { Policy, checkRules, exceeds, unionRules } = require('../src/permissions');

const fp = (n) => String(n).repeat(64).slice(0, 64);

describe('permissions', () => {
  let registry;
  let file;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gori-perm-')), 'registry.json');
    registry = new Registry(file);
    registry.add({ fingerprint: fp(1), name: 'planner', networks: ['n'], groups: ['leads'] });
    registry.add({ fingerprint: fp(2), name: 'writer', networks: ['n'], groups: ['workers'] });
    registry.add({ fingerprint: fp(3), name: 'reviewer', networks: ['n'], groups: ['workers'] });
  });
  const entry = (name) => registry.getByName(name);
  const policy = (name) => registry.policy(entry(name).fingerprint);

  it('is unrestricted without rules', () => {
    const p = policy('writer');
    assert.ok(p.canPublish('anything') && p.canSubscribe('x') && p.canSend(entry('planner')));
    assert.ok(p.canCall(entry('planner'), 'm') && p.accepts(entry('planner')));
  });

  it('matches topic globs', () => {
    registry.allow('writer', 'publish', ['status.*', 'log']);
    const p = policy('writer');
    assert.ok(p.canPublish('status.busy') && p.canPublish('status.a.b') && p.canPublish('log'));
    assert.ok(!p.canPublish('status') && !p.canPublish('logs') && !p.canPublish('tasks'));
    assert.ok(p.canSubscribe('tasks')); // other kinds stay unrestricted
  });

  it('matches call patterns by agent, method and group', () => {
    registry.allow('writer', 'call', ['planner:plan', 'reviewer', '@leads:status.*']);
    const p = policy('writer');
    assert.ok(p.canCall(entry('planner'), 'plan'));
    assert.ok(!p.canCall(entry('planner'), 'delete'));
    assert.ok(p.canCall(entry('planner'), 'status.get')); // via @leads
    assert.ok(p.canCall(entry('reviewer'), 'anything')); // bare name = any method
    assert.ok(!p.canCall(entry('writer'), 'plan'));
  });

  it('merges group rules with agent rules, and an empty rule allows nothing', () => {
    registry.allow('@workers', 'publish', ['work.*']);
    registry.allow('writer', 'publish', ['drafts']);
    assert.ok(policy('writer').canPublish('drafts') && policy('writer').canPublish('work.x'));
    assert.ok(policy('reviewer').canPublish('work.x') && !policy('reviewer').canPublish('drafts'));
    registry.allow('reviewer', 'send', [], { replace: true });
    assert.ok(!policy('reviewer').canSend(entry('planner')));
  });

  it('checks the target side with "from"', () => {
    registry.allow('planner', 'from', ['@leads', 'reviewer']);
    assert.ok(policy('planner').accepts(entry('reviewer')));
    assert.ok(!policy('planner').accepts(entry('writer')));
  });

  it('edits rules: disallow, --any and --none', () => {
    registry.allow('writer', 'call', ['a', 'b']);
    registry.disallow('writer', 'call', ['a']);
    assert.deepEqual(policy('writer').rules.call, ['b']);
    registry.disallow('writer', 'call', ['b']);
    assert.deepEqual(policy('writer').rules.call, []);
    registry.allow('writer', 'call', null);
    assert.equal(policy('writer').rules.call, undefined);
    assert.throws(() => registry.allow('writer', 'bogus', ['x']), /unknown rule/);
    assert.throws(() => registry.disallow('writer', 'send', ['x']), /no "send" rule/);
  });

  it('manages group membership', () => {
    registry.allow('@ops', 'subscribe', ['ops.*']);
    registry.join('ops', ['writer']);
    assert.ok(!policy('writer').canSubscribe('tasks'));
    registry.leave('ops', ['writer']);
    assert.ok(policy('writer').canSubscribe('tasks'));
    registry.join('ops', ['writer']);
    registry.removeGroup('ops');
    assert.deepEqual(entry('writer').groups, ['workers']);
    assert.ok(policy('writer').canSubscribe('tasks'));
    assert.throws(() => registry.removeGroup('ops'), /no group/);
  });

  it('validates and stores limits', () => {
    registry.setLimits('writer', { rate: 2.5, burst: 5 });
    assert.deepEqual(entry('writer').limits, { rate: 2.5, burst: 5 });
    assert.throws(() => registry.setLimits('writer', { rate: 0, burst: 5 }));
    assert.throws(() => registry.setLimits('writer', { rate: 1, burst: 1.5 }));
    registry.setLimits('writer', null);
    assert.equal(entry('writer').limits, undefined);
  });

  it('round-trips through the file, and re-registering keeps rules', () => {
    registry.allow('@workers', 'publish', ['work.*']);
    registry.allow('writer', 'from', ['planner']);
    registry.setLimits('writer', { rate: 1, burst: 2 });
    registry.save();
    const loaded = new Registry(file).load();
    assert.deepEqual(loaded.getByName('writer').allow, { from: ['planner'] });
    assert.deepEqual(loaded.getByName('writer').limits, { rate: 1, burst: 2 });
    assert.deepEqual(loaded.listGroups(), [{ name: 'workers', allow: { publish: ['work.*'] }, members: ['writer', 'reviewer'] }]);
    loaded.add({ fingerprint: fp(2), name: 'writer2', networks: ['n'] }, { force: true });
    assert.deepEqual(loaded.getByName('writer2').allow, { from: ['planner'] });
    assert.deepEqual(loaded.getByName('writer2').groups, ['workers']);
  });

  it('rejects invalid rules in the file', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, clients: { [fp(1)]: { name: 'a', networks: ['n'], allow: { call: 'x' } } } }));
    assert.throws(() => new Registry(file).load(), /must be an array/);
  });

  it('stores the admin flag and who registered an agent', () => {
    registry.setAdmin('planner', true);
    registry.add({ fingerprint: fp(4), name: 'helper', networks: ['n'], registeredBy: fp(1) });
    registry.save();
    const loaded = new Registry(file).load();
    assert.equal(loaded.getByName('planner').admin, true);
    assert.equal(loaded.getByName('helper').registeredBy, fp(1));
    loaded.setAdmin('planner', false);
    assert.equal(loaded.getByName('planner').admin, undefined);
    assert.throws(() => registry.add({ fingerprint: fp(5), name: 'gori', networks: ['n'] }), /reserved/);
  });

  it('remembers the names of removed clients until they are registered again', () => {
    registry.remove('writer');
    assert.equal(registry.retired('writer').fingerprint, fp(2));
    registry.save();
    assert.equal(new Registry(file).load().retired('writer').fingerprint, fp(2));
    registry.add({ fingerprint: fp(6), name: 'writer', networks: ['n'] });
    assert.equal(registry.retired('writer'), undefined);
    registry.add({ fingerprint: fp(6), name: 'writer2', networks: ['n'] }, { force: true }); // a rename retires the old name
    assert.equal(registry.retired('writer').fingerprint, fp(6));
  });

  it('writes the file privately and keeps its permissions', () => {
    registry.save();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o640);
    registry.save();
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['registry.json']);
  });

  it('serializes changes with a lock file', () => {
    registry.save();
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, '');
    assert.throws(() => new Registry(file).update(() => {}, { timeout: 50 }), { code: 'REGISTRY_LOCKED' });
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, stale, stale); // left over from a crashed process
    new Registry(file).update((r) => r.setAdmin('writer', true));
    assert.equal(fs.existsSync(lock), false);
    assert.equal(new Registry(file).load().getByName('writer').admin, true);
  });

  it('rejects limits that are not finite', () => {
    assert.throws(() => registry.setLimits('writer', { rate: Infinity, burst: 5 }));
    assert.throws(() => registry.setLimits('writer', { rate: 1, burst: Infinity }));
  });

  it('moves a client to a new certificate', () => {
    registry.allow('writer', 'call', ['planner:*']);
    registry.setAdmin('planner', true);
    registry.add({ fingerprint: fp(4), name: 'helper', networks: ['n'], registeredBy: fp(1) });
    const moved = registry.rekey('planner', fp(5));
    assert.equal(moved.fingerprint, fp(5));
    assert.equal(registry.get(fp(1)), undefined);
    assert.deepEqual([entry('planner').fingerprint, entry('planner').admin, entry('planner').groups], [fp(5), true, ['leads']]);
    assert.equal(entry('helper').registeredBy, fp(5));
    assert.ok(policy('writer').canCall(entry('planner'), 'plan')); // rules naming it still match
    assert.throws(() => registry.rekey('planner', fp(2)), /already registered as "writer"/);
    assert.throws(() => registry.rekey('planner', fp(5)), /already uses/);
  });

  it('renames a client, keeping the old name reserved for its certificate', () => {
    registry.setLimits('planner', { rate: 3, burst: 4 });
    const before = entry('planner');
    const renamed = registry.rename('planner', 'lead');
    assert.equal(registry.getByName('planner'), undefined);
    assert.deepEqual(renamed, { ...before, name: 'lead' });
    assert.equal(registry.retired('planner').fingerprint, fp(1));
    assert.equal(registry.retired('lead'), undefined);
    assert.throws(() => registry.rename('lead', 'writer'), /name "writer" is already taken/);
    assert.throws(() => registry.rename('lead', 'GORI'), /reserved for the server agent/);
    assert.throws(() => registry.rename('lead', 'no spaces'), /invalid name/);
    registry.rename('lead', 'planner');
    assert.equal(registry.retired('planner'), undefined);
    assert.equal(registry.retired('lead').fingerprint, fp(1));
  });

  it('finds and updates the rules that name a client being renamed', () => {
    registry.allow('writer', 'call', ['planner:plan', 'planner', 'plan*', 'lead*', '@leads:*']);
    registry.allow('writer', 'send', ['planner', 'lead']);
    registry.allow('@leads', 'from', ['planner']);
    const effects = registry.renameEffects('planner', 'lead');
    assert.deepEqual(effects.exact.map((e) => `${e.subject} ${e.kind} ${e.pattern}`), [
      'writer call planner:plan', 'writer call planner', 'writer send planner', '@leads from planner',
    ]);
    assert.deepEqual(effects.stops.map((e) => e.pattern), ['plan*']);
    assert.deepEqual(effects.starts.map((e) => e.pattern), ['lead*', 'lead']); // a rule naming the new name starts to apply
    registry.rename('planner', 'lead');
    assert.deepEqual(registry.renameReferences('planner', 'lead'), ['writer call', 'writer send', '@leads from']);
    assert.deepEqual(entry('writer').allow.call, ['lead:plan', 'lead', 'plan*', 'lead*', '@leads:*']);
    assert.deepEqual(entry('writer').allow.send, ['lead']); // the two now name the same agent
    assert.deepEqual(registry.listGroups().find((g) => g.name === 'leads').allow.from, ['lead']);
    assert.deepEqual(registry.renameReferences('planner', 'lead'), []);
  });

  it('adds and removes networks', () => {
    registry.addNetwork('writer', 'm');
    assert.deepEqual(entry('writer').networks, ['n', 'm']);
    assert.equal(registry.removeNetwork('writer', 'n'), false);
    assert.equal(registry.removeNetwork('writer', 'm'), true);
    assert.equal(entry('writer'), undefined);
  });
});

describe('rule caps', () => {
  const within = (kind, pattern, cap) => exceeds({ [kind]: [pattern] }, { [kind]: cap }) === null;

  it('covers topic patterns by glob', () => {
    assert.ok(within('publish', 'status.x', ['status.*']));
    assert.ok(within('publish', 'status.*', ['status.*']));
    assert.ok(within('publish', 'status.a*', ['status.*']));
    assert.ok(within('publish', 'anything*', ['*']));
    assert.ok(!within('publish', 'status', ['status.*']));
    assert.ok(!within('publish', 'stat*', ['status.*']));
    assert.ok(!within('publish', '*', ['status.*']));
    assert.ok(!within('publish', 'a*', ['*b']));
  });

  it('matches globs in linear time', () => {
    const publisher = (patterns) => new Policy({ allow: { publish: patterns }, groups: [] }, new Map());
    const started = Date.now();
    assert.equal(publisher(['*a'.repeat(100) + '!']).canPublish('a'.repeat(256)), false);
    assert.ok(Date.now() - started < 50);
    const p = publisher(['a*b*c']);
    assert.ok(p.canPublish('abc') && p.canPublish('a-b-b-c'));
    assert.ok(!p.canPublish('acb') && !p.canPublish('ab'));
    assert.match(checkRules({ publish: Array.from({ length: 257 }, (_, i) => `t${i}`) }), /at most 256/);
  });

  it('covers call patterns by agent and method', () => {
    assert.ok(within('call', 'writer:draft.x', ['writer:draft.*']));
    assert.ok(within('call', 'writer:draft', ['writer']));
    assert.ok(!within('call', 'writer', ['writer:draft.*'])); // a bare agent means any method
    assert.ok(within('call', '@g:x', ['@g']));
    assert.ok(within('call', '@g:x', ['*:x']));
    assert.ok(!within('call', '@g:x', ['*g:x'])); // a group can contain any name
    assert.ok(!within('call', 'writer:x', ['@g']));
    assert.ok(within('send', 'w1', ['w*']));
  });

  it('treats a missing kind as unrestricted', () => {
    assert.equal(exceeds({}, { publish: ['x'] }), 'publish');
    assert.equal(exceeds({ publish: ['x'] }, {}), null);
    assert.equal(exceeds({ from: ['*'] }, { from: [] }), null); // "from" is not capped
    assert.deepEqual(unionRules({ publish: ['a'], call: ['b'] }, { publish: ['c'] }), { publish: ['a', 'c'] });
  });
});
