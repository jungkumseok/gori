'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { AuthError, ForbiddenError, Registry, RemoteError } = require('../src');
const { startFixture, sleep } = require('./helpers');

let fx;
before(async () => {
  fx = await startFixture();
});
after(() => fx.stop());
afterEach(async () => {
  await fx.closeClients();
  await fx.resetRegistry();
});

const fp = (n) => String(n).repeat(64).slice(0, 64);

/** Asserts that a call to the server agent was answered with an error reply with this code. */
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    assert.equal(err.code, code, err.message);
    return true;
  });
}

/** Connects alice as an admin. */
async function connectAdmin(edit = () => {}) {
  await fx.updateRegistry((r) => {
    r.setAdmin('alice', true);
    edit(r);
  });
  return fx.connect('alice');
}

const malloryPem = () => fs.readFileSync(fx.certs.mallory.certPath, 'utf8');
const onDisk = () => new Registry(fx.registryPath).load();

describe('server agent', () => {
  it('only answers admins, and only admins see it', async () => {
    const dave = await fx.connect('dave');
    await assert.rejects(dave.request('gori', 'list'), ForbiddenError);
    assert.ok(!(await dave.agents()).some((a) => a.name === 'gori'));

    const alice = await connectAdmin();
    const [gori] = await alice.agents();
    assert.equal(gori.name, 'gori');
    assert.equal(gori.online, true);
    assert.ok(gori.methods.some((m) => m.name === 'register' && m.input && m.description));
    const names = (await alice.request('gori', 'list')).map((a) => a.name);
    assert.deepEqual(names.sort(), ['alice', 'bob', 'dave']);
  });

  it('can be narrowed with call rules', async () => {
    const alice = await connectAdmin((r) => r.allow('alice', 'call', ['gori:list', 'gori:show', 'dave']));
    const [gori] = await alice.agents();
    assert.deepEqual(gori.methods.map((m) => m.name), ['list', 'show']);
    await alice.request('gori', 'show', { agent: 'dave' });
    await assert.rejects(alice.request('gori', 'register', { name: 'x', fingerprint: fp(1) }), ForbiddenError);
  });

  it('stops answering an admin whose privilege is revoked offline', async () => {
    const alice = await connectAdmin();
    await alice.request('gori', 'list');
    await fx.updateRegistry((r) => r.setAdmin('alice', false));
    await assert.rejects(alice.request('gori', 'list'), ForbiddenError);
  });

  it('validates its input', async () => {
    const alice = await connectAdmin();
    const err = await alice.request('gori', 'register', { cert: 'x' }).catch((e) => e);
    assert.equal(err.code, 'INVALID_INPUT');
    assert.deepEqual(err.details, ['$: missing required property "name"']);
    await rejectsWith(alice.request('gori', 'register', { name: 'x', cert: malloryPem(), fingerprint: fp(1) }), 'INVALID_INPUT');
    await rejectsWith(alice.request('gori', 'register', { name: 'x', cert: 'not a cert' }), 'INVALID_INPUT');
    await rejectsWith(alice.request('gori', 'register', { name: 'gori', fingerprint: fp(1) }), 'BAD_REQUEST');
    await rejectsWith(alice.request('gori', 'nope'), 'METHOD_NOT_FOUND');
  });
});

describe('registering over the network', () => {
  it('registers an agent that can then connect to this network only', async () => {
    const alice = await connectAdmin();
    const changed = once(fx.server, 'registryChange');
    const info = await alice.request('gori', 'register', { name: 'mallory', cert: malloryPem() });
    assert.deepEqual([info.name, info.id, info.admin, info.registeredBy], ['mallory', fx.certs.mallory.fingerprint, false, alice.id]);
    const [event] = await changed;
    assert.deepEqual(event, { by: { id: alice.id, name: 'alice' }, network: 'research', method: 'register', agents: ['mallory'] });
    assert.equal(onDisk().getByName('mallory').registeredBy, alice.id);

    const mallory = await fx.connect('mallory');
    assert.equal(mallory.network, 'research');
    await assert.rejects(fx.client('mallory', { network: 'ops' }).connect(), (err) => err instanceof AuthError && err.code === 'NETWORK_FORBIDDEN');
  });

  it("gives new agents a copy of the admin's rules and limits, and no more", async () => {
    const alice = await connectAdmin((r) => {
      r.allow('alice', 'publish', ['status.*']);
      r.setLimits('alice', { rate: 5, burst: 10 });
    });
    const info = await alice.request('gori', 'register', { name: 'mallory', cert: malloryPem() });
    assert.deepEqual(info.rules, { publish: ['status.*'] });
    assert.deepEqual(info.limits, { rate: 5, burst: 10 });

    const mallory = await fx.connect('mallory');
    const errors = [];
    mallory.on('error', (err) => errors.push(err.code));
    mallory.publish('tasks', 1);
    await sleep(50);
    assert.deepEqual(errors, ['FORBIDDEN']);

    const register = (name, n, extra) => alice.request('gori', 'register', { name, fingerprint: fp(n), ...extra });
    await rejectsWith(register('wide', 1, { allow: { publish: ['*'] } }), 'FORBIDDEN');
    await rejectsWith(register('fast', 2, { limits: { rate: 100, burst: 10 } }), 'FORBIDDEN');
    const narrow = await register('narrow', 3, { allow: { publish: ['status.alice'], from: ['alice'] } });
    assert.deepEqual(narrow.rules, { publish: ['status.alice'], from: ['alice'] });
  });

  it('only adds new agents to groups the admin is in', async () => {
    const alice = await connectAdmin((r) => r.join('leads', ['alice']));
    await rejectsWith(alice.request('gori', 'register', { name: 'x', fingerprint: fp(1), groups: ['ops-team'] }), 'FORBIDDEN');
    const info = await alice.request('gori', 'register', { name: 'x', fingerprint: fp(1), groups: ['leads'] });
    assert.deepEqual(info.groups, ['leads']);
  });

  it("does not let a new agent through another agent's from rule", async () => {
    const alice = await connectAdmin((r) => r.allow('dave', 'from', ['m*']));
    await rejectsWith(alice.request('gori', 'register', { name: 'mallory', cert: malloryPem() }), 'FORBIDDEN');
    await alice.request('gori', 'register', { name: 'zed', cert: malloryPem() });
  });

  it('leaves certificates of other networks to offline registration', async () => {
    const alice = await connectAdmin();
    await rejectsWith(alice.request('gori', 'register', { name: 'carol', fingerprint: fx.certs.carol.fingerprint }), 'ALREADY_REGISTERED');
    await rejectsWith(alice.request('gori', 'register', { name: 'dave2', fingerprint: fx.certs.dave.fingerprint }), 'ALREADY_REGISTERED');
    assert.deepEqual(onDisk().getByName('carol').networks, ['ops']);
  });

  it("doesn't give a removed agent's name to another certificate", async () => {
    const alice = await connectAdmin();
    await alice.request('gori', 'unregister', { agent: 'dave' });
    await rejectsWith(alice.request('gori', 'register', { name: 'dave', cert: malloryPem() }), 'FORBIDDEN');
    // The same certificate may come back under its name…
    await alice.request('gori', 'register', { name: 'dave', fingerprint: fx.certs.dave.fingerprint });
    // …and the name can be reused offline.
    await alice.request('gori', 'unregister', { agent: 'dave' });
    await fx.updateRegistry((r) => r.add({ fingerprint: fx.certs.mallory.fingerprint, name: 'dave', networks: ['research'] }));
    assert.equal(onDisk().retired('dave'), undefined);
    await rejectsWith(alice.request('gori', 'register', { name: 'GORI', fingerprint: fp(7) }), 'BAD_REQUEST');
  });
});

describe('managing agents over the network', () => {
  it('unregisters an agent from this network only', async () => {
    const alice = await connectAdmin();
    const dave = await fx.connect('dave');
    const closed = once(dave, 'close');
    assert.deepEqual(await alice.request('gori', 'unregister', { agent: 'dave' }), {
      id: fx.certs.dave.fingerprint,
      name: 'dave',
      deleted: true,
    });
    assert.equal((await closed)[0].code, 4003);
    assert.equal(onDisk().getByName('dave'), undefined);

    assert.equal((await alice.request('gori', 'unregister', { agent: 'bob' })).deleted, false);
    assert.deepEqual(onDisk().getByName('bob').networks, ['ops']);
    await rejectsWith(alice.request('gori', 'unregister', { agent: 'carol' }), 'NOT_FOUND');
    await rejectsWith(alice.request('gori', 'unregister', { agent: 'alice' }), 'FORBIDDEN');
  });

  it('does not touch admins or agents shared with other networks', async () => {
    const alice = await connectAdmin((r) => r.setAdmin('dave', true));
    await rejectsWith(alice.request('gori', 'unregister', { agent: 'dave' }), 'FORBIDDEN');
    await rejectsWith(alice.request('gori', 'allow', { agent: 'dave', kind: 'publish', patterns: ['x'] }), 'FORBIDDEN');
    await rejectsWith(alice.request('gori', 'allow', { agent: 'bob', kind: 'publish', patterns: ['x'] }), 'FORBIDDEN');
    const bob = await alice.request('gori', 'show', { agent: 'bob' });
    assert.equal(bob.manageable, false);
  });

  it('edits rules within what the admin or the agent already had', async () => {
    const alice = await connectAdmin((r) => r.allow('alice', 'publish', ['status.*']));
    const allow = (patterns, replace = false) => alice.request('gori', 'allow', { agent: 'dave', kind: 'publish', patterns, replace });

    // dave is unrestricted, so narrowing him to something alice may not do is fine…
    assert.deepEqual((await allow(['tasks'], true)).rules.publish, ['tasks']);
    // …but adding what neither of them had is not.
    await rejectsWith(allow(['other']), 'FORBIDDEN');
    await rejectsWith(allow(null), 'FORBIDDEN');
    assert.deepEqual((await allow(['status.dave'])).rules.publish, ['tasks', 'status.dave']);
    const info = await alice.request('gori', 'disallow', { agent: 'dave', kind: 'publish', patterns: ['tasks'] });
    assert.deepEqual(info.rules.publish, ['status.dave']);

    // The change applies to the running server at once.
    assert.ok(!fx.server.registry.policy(fx.certs.dave.fingerprint).canPublish('tasks'));
  });

  it("only narrows an agent's from rule", async () => {
    const alice = await connectAdmin((r) => r.allow('dave', 'from', ['bob']));
    await rejectsWith(alice.request('gori', 'allow', { agent: 'dave', kind: 'from', patterns: null }), 'FORBIDDEN');
    await rejectsWith(alice.request('gori', 'allow', { agent: 'dave', kind: 'from', patterns: ['alice'] }), 'FORBIDDEN');
    const info = await alice.request('gori', 'allow', { agent: 'dave', kind: 'from', patterns: [], replace: true });
    assert.deepEqual(info.rules.from, []);
    // Joining a group whose from rule lets more agents in is a loosening too.
    await fx.updateRegistry((r) => {
      r.join('leads', ['alice']);
      r.allow('@leads', 'from', ['*']);
    });
    await rejectsWith(alice.request('gori', 'group.join', { group: 'leads', agents: ['dave'] }), 'FORBIDDEN');
  });

  it('edits groups and limits within the cap', async () => {
    const alice = await connectAdmin((r) => r.allow('@leads', 'subscribe', ['tasks.*']));
    await rejectsWith(alice.request('gori', 'group.join', { group: 'leads', agents: ['dave'] }), 'FORBIDDEN');
    await fx.updateRegistry((r) => r.join('leads', ['alice']));
    const [dave] = await alice.request('gori', 'group.join', { group: 'leads', agents: ['dave'] });
    assert.deepEqual(dave.groups, ['leads']);
    // Leaving would lift the group's subscribe rule, and leave dave with more than alice has.
    await rejectsWith(alice.request('gori', 'group.leave', { group: 'leads', agents: ['dave'] }), 'FORBIDDEN');
    await alice.request('gori', 'allow', { agent: 'dave', kind: 'subscribe', patterns: ['tasks.dave'] });
    assert.deepEqual((await alice.request('gori', 'group.leave', { group: 'leads', agents: ['dave'] }))[0].groups, []);

    await rejectsWith(alice.request('gori', 'limit', { agent: 'dave', limits: { rate: 1000, burst: 1000 } }), 'FORBIDDEN');
    const limited = await alice.request('gori', 'limit', { agent: 'dave', limits: { rate: 10, burst: 20 } });
    assert.deepEqual(limited.limits, { rate: 10, burst: 20 });
  });

  it('answers REGISTRY_BUSY while another process holds the registry lock', async () => {
    const alice = await connectAdmin();
    fs.writeFileSync(`${fx.registryPath}.lock`, '');
    try {
      await rejectsWith(alice.request('gori', 'unregister', { agent: 'dave' }), 'REGISTRY_BUSY');
    } finally {
      fs.rmSync(`${fx.registryPath}.lock`);
    }
    assert.ok(onDisk().getByName('dave'));
  });

  it('applies all of a request or none of it', async () => {
    const alice = await connectAdmin((r) => r.join('leads', ['alice']));
    await rejectsWith(alice.request('gori', 'group.join', { group: 'leads', agents: ['dave', 'bob'] }), 'FORBIDDEN');
    assert.deepEqual(onDisk().getByName('dave').groups, []);
  });
});
