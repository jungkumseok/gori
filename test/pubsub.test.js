'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const {
  AuthError,
  CloseCode,
  NotConnectedError,
  RemoteError,
  Registry,
  TimeoutError,
  UnreachableError,
  fingerprintFromPem,
  inboxOf,
} = require('../src');
const { startFixture, nextMessage, waitFor, sleep } = require('./helpers');

let fx;
before(async () => {
  fx = await startFixture();
});
after(() => fx.stop());
afterEach(() => fx.closeClients());

describe('authentication', () => {
  it('accepts a registered client and reports its identity', async () => {
    const alice = await fx.connect('alice');
    assert.equal(alice.id, fx.certs.alice.fingerprint);
    assert.equal(alice.name, 'alice');
    assert.equal(alice.network, 'research');
    assert.equal(alice.inbox, inboxOf(fx.certs.alice.fingerprint));
  });

  it('rejects an unregistered certificate', async () => {
    await assert.rejects(fx.connect('mallory'), (err) => err instanceof AuthError && err.code === 'UNREGISTERED');
  });

  it('requires a network when the client has several', async () => {
    await assert.rejects(fx.connect('bob'), (err) => err instanceof AuthError && err.code === 'NETWORK_REQUIRED');
    const bob = await fx.connect('bob', { network: 'ops' });
    assert.equal(bob.network, 'ops');
  });

  it('rejects a network the client is not a member of', async () => {
    await assert.rejects(
      fx.connect('alice', { network: 'ops' }),
      (err) => err instanceof AuthError && err.code === 'NETWORK_FORBIDDEN',
    );
  });

  it('pins the server certificate by fingerprint', async () => {
    const pinned = fingerprintFromPem(fs.readFileSync(fx.serverCert.certPath));
    const ok = await fx.connect('alice', { ca: undefined, serverFingerprint: pinned });
    assert.ok(ok.connected);
    await ok.close();
    await assert.rejects(
      fx.connect('alice', { ca: undefined, serverFingerprint: 'ab'.repeat(32) }),
      (err) => err.code === 'SERVER_FINGERPRINT_MISMATCH',
    );
  });

  it('refuses an untrusted server certificate without ca or pin', async () => {
    await assert.rejects(fx.connect('alice', { ca: undefined }));
  });
});

describe('pub/sub', () => {
  it('delivers to subscribers in the same network with a server-stamped header', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const received = nextMessage(dave, 'news');
    await sleep(20);
    alice.publish('news', { headline: 'hello' });
    const { body, header } = await received;
    assert.deepEqual(body, { headline: 'hello' });
    assert.equal(header.topic, 'news');
    assert.equal(header.kind, 'event');
    assert.equal(header.network, 'research');
    assert.deepEqual(header.from, { id: alice.id, name: 'alice' });
    assert.equal(typeof header.id, 'string');
    assert.equal(typeof header.timestamp, 'number');
  });

  it('isolates networks', async () => {
    const alice = await fx.connect('alice'); // research
    const carol = await fx.connect('carol'); // ops
    const bob = await fx.connect('bob', { network: 'ops' });
    const leaked = [];
    await alice.subscribe('news', (body) => leaked.push(body));
    const received = nextMessage(bob, 'news');
    await sleep(20);
    carol.publish('news', 'ops only');
    assert.equal((await received).body, 'ops only');
    await sleep(50);
    assert.deepEqual(leaked, []);
  });

  it('does not echo own publications unless asked to', async () => {
    const alice = await fx.connect('alice');
    const echoing = await fx.connect('dave', { echo: true });
    const own = [];
    await alice.subscribe('t', (body) => own.push(body));
    const echoed = nextMessage(echoing, 't');
    await sleep(20);
    alice.publish('t', 1);
    echoing.publish('t', 2);
    assert.equal((await echoed).body, 1);
    await waitFor(() => own.length === 1);
    await sleep(30);
    assert.deepEqual(own, [2]);
  });

  it('unsubscribes', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const got = [];
    const unsubscribe = await dave.subscribe('t', (body) => got.push(body));
    await unsubscribe();
    alice.publish('t', 'x');
    await sleep(50);
    assert.deepEqual(got, []);
  });

  it('rejects reserved topics and foreign inboxes', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    await assert.rejects(alice.subscribe(dave.inbox, () => {}), TypeError);
    assert.throws(() => alice.publish('_secret', 1), TypeError);
    // Bypass client-side checks to make sure the server enforces them too.
    const errors = [];
    alice.on('error', (err) => errors.push(err.code));
    alice._ws.send(JSON.stringify({ type: 'sub', ref: 'r1', topic: dave.inbox }));
    alice._ws.send(JSON.stringify({ type: 'pub', header: { id: 'p1', topic: dave.inbox }, body: 1 }));
    await waitFor(() => errors.length === 2);
    assert.deepEqual(errors, ['FORBIDDEN', 'BAD_TOPIC']);
  });

  it('ignores a spoofed sender', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const received = nextMessage(dave, 't');
    await sleep(20);
    alice._ws.send(
      JSON.stringify({
        type: 'pub',
        header: { id: 'x', topic: 't', from: { id: dave.id, name: 'dave' }, network: 'ops' },
        body: 1,
      }),
    );
    const { header } = await received;
    assert.equal(header.from.name, 'alice');
    assert.equal(header.network, 'research');
  });

  it('throws when publishing while disconnected', () => {
    const alice = fx.client('alice');
    assert.throws(() => alice.publish('t', 1), NotConnectedError);
  });
});

describe('direct messages', () => {
  it('delivers to the inbox by name and by fingerprint', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const got = [];
    await dave.subscribe(dave.inbox, (body, header) => got.push([body, header.from.name, header.to]));
    await alice.send('dave', 'by name');
    await alice.send(dave.id, 'by fingerprint');
    await waitFor(() => got.length === 2);
    assert.deepEqual(got, [
      ['by name', 'alice', dave.id],
      ['by fingerprint', 'alice', dave.id],
    ]);
  });

  it('rejects unknown, offline and other-network targets', async () => {
    const alice = await fx.connect('alice');
    await fx.connect('carol'); // online, but in ops
    await assert.rejects(alice.send('nobody', 1), UnreachableError);
    await assert.rejects(alice.send('dave', 1), UnreachableError); // offline
    await assert.rejects(alice.send('carol', 1), UnreachableError);
  });
});

describe('request/response', () => {
  it('calls a handler on the target agent', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('add', async ({ a, b }, ctx) => ({ sum: a + b, caller: ctx.from.name }));
    assert.deepEqual(await alice.request('dave', 'add', { a: 2, b: 3 }), { sum: 5, caller: 'alice' });
    assert.deepEqual(await alice.request(dave.id, 'add', { a: 1, b: 1 }), { sum: 2, caller: 'alice' });
  });

  it('runs concurrent requests independently', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('echo', async (body) => {
      await sleep(Math.random() * 20);
      return body;
    });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => alice.request('dave', 'echo', i)));
    assert.deepEqual(results, Array.from({ length: 20 }, (_, i) => i));
  });

  it('maps undefined results to null', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('noop', () => {});
    assert.equal(await alice.request('dave', 'noop'), null);
  });

  it('propagates handler errors', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('fail', () => {
      throw Object.assign(new Error('bad input'), { code: 'BAD_INPUT' });
    });
    await assert.rejects(
      alice.request('dave', 'fail', {}),
      (err) => err instanceof RemoteError && err.code === 'BAD_INPUT' && err.message === 'bad input' && err.method === 'fail',
    );
  });

  it('rejects unknown methods', async () => {
    const alice = await fx.connect('alice');
    await fx.connect('dave');
    await assert.rejects(
      alice.request('dave', 'missing'),
      (err) => err instanceof RemoteError && err.code === 'METHOD_NOT_FOUND',
    );
  });

  it('fails fast when the target is unreachable', async () => {
    const alice = await fx.connect('alice');
    await assert.rejects(alice.request('dave', 'add', {}, { timeout: 5000 }), UnreachableError);
  });

  it('times out', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('slow', () => sleep(500));
    await assert.rejects(alice.request('dave', 'slow', null, { timeout: 50 }), TimeoutError);
  });

  it('can be aborted', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('slow', () => sleep(500));
    const controller = new AbortController();
    const pending = alice.request('dave', 'slow', null, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  });

  it('ignores replies from agents other than the target', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let requestId;
    dave.handle('slow', async (_body, ctx) => {
      requestId = ctx.header.id;
      await sleep(100);
      return 'genuine';
    });
    const bob = await fx.connect('bob', { network: 'research' });
    const pending = alice.request('dave', 'slow');
    await waitFor(() => requestId);
    bob._ws.send(
      JSON.stringify({ type: 'pub', header: { id: 'forged', kind: 'reply', to: 'alice', requestId }, body: 'forged' }),
    );
    assert.equal(await pending, 'genuine');
  });

  it('rejects duplicate handlers', async () => {
    const dave = await fx.connect('dave');
    const remove = dave.handle('m', () => 1);
    assert.throws(() => dave.handle('m', () => 2));
    remove();
    dave.handle('m', () => 2);
  });
});

describe('connection lifecycle', () => {
  it('supersedes an older connection with the same identity and network', async () => {
    const first = await fx.connect('alice');
    const closed = once(first, 'close');
    const second = await fx.connect('alice');
    const [{ code }] = await closed;
    assert.equal(code, CloseCode.SUPERSEDED);
    assert.equal(first.connected, false);
    assert.equal(second.connected, true);
  });

  it('reconnects and restores subscriptions', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const got = [];
    await dave.subscribe('t', (body) => got.push(body));
    const reconnected = once(dave, 'connect');
    for (const conn of fx.server._conns) if (conn.id === dave.id) conn.ws.terminate();
    await reconnected;
    await sleep(20);
    alice.publish('t', 'after reconnect');
    await waitFor(() => got.length === 1);
    assert.deepEqual(got, ['after reconnect']);
  });

  it('disconnects a client removed from the registry', async () => {
    const dave = await fx.connect('dave');
    const closed = once(dave, 'close');
    const registry = new Registry(fx.registryPath).load();
    const removed = registry.remove('dave');
    registry.save();
    try {
      const [{ code }] = await closed;
      assert.equal(code, CloseCode.REVOKED);
      await assert.rejects(fx.connect('dave'), (err) => err.code === 'UNREGISTERED');
    } finally {
      registry.add(removed);
      registry.save();
      await waitFor(() => fx.server.registry.get(removed.fingerprint));
    }
  });

  it('rejects pending requests when closed', async () => {
    const alice = await fx.connect('alice', { reconnect: false });
    const dave = await fx.connect('dave');
    dave.handle('slow', () => sleep(500));
    const pending = alice.request('dave', 'slow');
    await sleep(20);
    await alice.close();
    await assert.rejects(pending, { code: 'CONNECTION_CLOSED' });
  });
});
