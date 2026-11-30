'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { ForbiddenError, LimitError, RemoteError } = require('../src');
const { startFixture, nextMessage, waitFor, sleep } = require('./helpers');

const MAX_HOPS = 4;

let fx;
before(async () => {
  fx = await startFixture({ maxHops: MAX_HOPS });
});
after(() => fx.stop());
afterEach(async () => {
  await fx.closeClients();
  await fx.resetRegistry();
});

/** Collects the codes of errors the server reports to a client outside of a request. */
function errorCodes(client) {
  const codes = [];
  client.removeAllListeners('error');
  client.on('error', (err) => codes.push(err.code));
  return codes;
}

describe('permissions', () => {
  it('restricts publishing', async () => {
    await fx.updateRegistry((r) => r.allow('alice', 'publish', ['status.*']));
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const codes = errorCodes(alice);
    const received = nextMessage(dave, 'status.alice');
    const denied = once(fx.server, 'denied');
    await sleep(20);
    alice.publish('tasks', 1);
    alice.publish('status.alice', 2);
    assert.equal((await received).body, 2);
    const [event] = await denied;
    assert.deepEqual([event.name, event.code], ['alice', 'FORBIDDEN']);
    await waitFor(() => codes.length === 1);
    assert.deepEqual(codes, ['FORBIDDEN']);
  });

  it('restricts subscribing', async () => {
    await fx.updateRegistry((r) => r.allow('dave', 'subscribe', ['public.*']));
    const dave = await fx.connect('dave');
    await assert.rejects(dave.subscribe('secret', () => {}), ForbiddenError);
    await dave.subscribe('public.news', () => {});
    await dave.subscribe(dave.inbox, () => {}); // the inbox is always allowed
  });

  it('drops subscriptions that a registry change no longer allows', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const got = [];
    await dave.subscribe('secret', (body) => got.push(body));
    await fx.updateRegistry((r) => r.allow('dave', 'subscribe', ['public.*']));
    alice.publish('secret', 1);
    await sleep(50);
    assert.deepEqual(got, []);
  });

  it('restricts calls by agent and method', async () => {
    await fx.updateRegistry((r) => r.allow('alice', 'call', ['dave:read.*']));
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('read.file', () => 'contents');
    dave.handle('delete.file', () => 'gone');
    assert.equal(await alice.request('dave', 'read.file'), 'contents');
    await assert.rejects(alice.request('dave', 'delete.file'), ForbiddenError);
    // Forbidden is reported even when the target is offline, so it does not depend on timing.
    await assert.rejects(alice.request('bob', 'anything'), ForbiddenError);
  });

  it('lets an agent choose who may call or message it', async () => {
    await fx.updateRegistry((r) => {
      r.join('leads', ['alice']);
      r.allow('dave', 'from', ['@leads']);
    });
    const alice = await fx.connect('alice');
    const bob = await fx.connect('bob', { network: 'research' });
    const dave = await fx.connect('dave');
    dave.handle('run', () => 'ran');
    assert.equal(await alice.request('dave', 'run'), 'ran');
    await alice.send('dave', 'hi');
    await assert.rejects(bob.request('dave', 'run'), ForbiddenError);
    await assert.rejects(bob.send('dave', 'hi'), ForbiddenError);
  });

  it('restricts direct messages', async () => {
    await fx.updateRegistry((r) => r.allow('alice', 'send', ['bob']));
    const alice = await fx.connect('alice');
    await fx.connect('bob', { network: 'research' });
    await fx.connect('dave');
    await alice.send('bob', 'ok');
    await assert.rejects(alice.send('dave', 'no'), ForbiddenError);
  });

  it('only shows methods the viewer may call', async () => {
    await fx.updateRegistry((r) => r.allow('alice', 'call', ['dave:public.*']));
    const alice = await fx.connect('alice');
    const updates = [];
    alice.on('presence', ({ change, agent }) => {
      if (agent.name === 'dave' && change === 'update') updates.push(agent.methods.map((m) => m.name));
    });
    const bob = await fx.connect('bob', { network: 'research' });
    const dave = await fx.connect('dave');
    dave.handle('public.info', () => 1);
    dave.handle('admin.reset', () => 2);
    await waitFor(() => updates.length === 1);
    assert.deepEqual(updates, [['public.info']]);
    const seenBy = async (client) => (await client.agents()).find((a) => a.name === 'dave').methods.map((m) => m.name);
    assert.deepEqual(await seenBy(alice), ['public.info']);
    assert.deepEqual(await seenBy(bob), ['public.info', 'admin.reset']);
  });
});

describe('rate limits', () => {
  it('drops events and requests over the limit', async () => {
    await fx.updateRegistry((r) => r.setLimits('alice', { rate: 1, burst: 3 }));
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('m', () => 'ok');
    for (let i = 0; i < 3; i++) assert.equal(await alice.request('dave', 'm'), 'ok');
    await assert.rejects(alice.request('dave', 'm'), (err) => err instanceof LimitError && err.code === 'RATE_LIMITED');
    await sleep(1100);
    assert.equal(await alice.request('dave', 'm'), 'ok');
  });

  it('does not count replies and progress', async () => {
    await fx.updateRegistry((r) => r.setLimits('dave', { rate: 1, burst: 1 }));
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('chatty', (_body, ctx) => {
      for (let i = 0; i < 10; i++) ctx.progress(i);
      return 'done';
    });
    const chunks = [];
    assert.equal(await alice.request('dave', 'chatty', null, { onProgress: (c) => chunks.push(c) }), 'done');
    assert.equal(chunks.length, 10);
  });
});

describe('tracing and loop protection', () => {
  it('continues the trace through nested requests and events', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const bob = await fx.connect('bob', { network: 'research' });
    const seen = {};
    dave.handle('relay', async (body, ctx) => {
      seen.relay = ctx.header;
      dave.publish('audit', 'relaying');
      return bob.request('alice', 'leaf', body); // a different client continues the same trace
    });
    alice.handle('leaf', (body, ctx) => {
      seen.leaf = ctx.header;
      return body * 2;
    });
    const audit = nextMessage(alice, 'audit');
    await sleep(20);
    assert.equal(await alice.request('dave', 'relay', 21), 42);
    const { header: auditHeader } = await audit;

    assert.equal(seen.relay.hops, 0);
    assert.equal(seen.relay.traceId, seen.relay.id);
    assert.equal(seen.relay.parentId, undefined);
    assert.deepEqual([seen.leaf.traceId, seen.leaf.parentId, seen.leaf.hops], [seen.relay.traceId, seen.relay.id, 1]);
    assert.deepEqual([auditHeader.traceId, auditHeader.parentId, auditHeader.hops], [seen.relay.traceId, seen.relay.id, 1]);
  });

  it('stops a request loop at the hop limit', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let calls = 0;
    // Two agents that keep asking each other: a loop that would otherwise never end.
    dave.handle('ping', () => {
      calls++;
      return dave.request('alice', 'pong');
    });
    alice.handle('pong', () => {
      calls++;
      return alice.request('dave', 'ping');
    });
    const denied = once(fx.server, 'denied');
    await assert.rejects(alice.request('dave', 'ping'), (err) => err instanceof RemoteError && err.code === 'HOP_LIMIT');
    assert.equal(calls, MAX_HOPS + 1);
    assert.equal((await denied)[0].code, 'HOP_LIMIT');
  });

  it('stops an event loop at the hop limit', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let deliveries = 0;
    await alice.subscribe('ping', () => {
      deliveries++;
      alice.publish('pong', null);
    });
    await dave.subscribe('pong', () => {
      deliveries++;
      dave.publish('ping', null);
    });
    dave.publish('ping', null);
    await sleep(200);
    assert.equal(deliveries, MAX_HOPS + 1);
  });

  it('cancels nested requests when the outer request is cancelled', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const bob = await fx.connect('bob', { network: 'research' });
    let reason = null;
    let started = false;
    bob.handle('work', async (_body, ctx) => {
      started = true;
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
      reason = ctx.signal.reason;
    });
    dave.handle('delegate', () => dave.request('bob', 'work'));
    const controller = new AbortController();
    const pending = alice.request('dave', 'delegate', null, { signal: controller.signal });
    await waitFor(() => started);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await waitFor(() => reason);
    assert.equal(reason.code, 'CANCELLED');
  });

  it('caps nested timeouts at the outer deadline', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const bob = await fx.connect('bob', { network: 'research' });
    let nestedTimeout;
    bob.handle('work', (_body, ctx) => {
      nestedTimeout = ctx.header.timeout;
      return 'ok';
    });
    dave.handle('delegate', () => dave.request('bob', 'work', null, { timeout: 60_000 }));
    assert.equal(await alice.request('dave', 'delegate', null, { timeout: 500 }), 'ok');
    assert.ok(nestedTimeout > 0 && nestedTimeout <= 500, `nested timeout was ${nestedTimeout}`);
  });
});
