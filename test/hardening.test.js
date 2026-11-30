'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { LimitError, compileSchema } = require('../src');
const { startFixture, waitFor, sleep } = require('./helpers');

let fx;
before(async () => {
  fx = await startFixture({ maxBufferedBytes: 256 * 1024, maxSubscriptions: 3, maxOpenRequests: 2 });
});
after(() => fx.stop());
afterEach(async () => {
  await fx.closeClients();
  await fx.resetRegistry();
});

/** Sends a raw frame and resolves with the next error frame the server answers with. */
function rawError(client, text) {
  return new Promise((resolve) => {
    const onMessage = (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type !== 'error') return;
      client._ws.off('message', onMessage);
      resolve(frame);
    };
    client._ws.on('message', onMessage);
    client._ws.send(text);
  });
}

describe('malformed frames', () => {
  it('refuses deeply nested frames without crashing', async () => {
    const alice = await fx.connect('alice');
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    for (const text of [`{"type":"agents","ref":${deep}}`, `{"type":${deep}}`, `{"type":"pub","header":{"id":"x","topic":"t"},"body":${deep}}`]) {
      const frame = await rawError(alice, text);
      assert.equal(frame.code, 'BAD_FRAME');
    }
    assert.ok(Array.isArray(await alice.agents()));
  });

  it('refuses refs and types that are not short strings', async () => {
    const alice = await fx.connect('alice');
    assert.equal((await rawError(alice, '{"type":"agents","ref":{"a":1}}')).code, 'BAD_FRAME');
    assert.equal((await rawError(alice, `{"type":"agents","ref":"${'x'.repeat(200)}"}`)).code, 'BAD_FRAME');
    assert.match((await rawError(alice, `{"type":"${'y'.repeat(500)}"}`)).message, /^unknown frame type "y{64}"$/);
    assert.equal((await rawError(alice, '[1]')).code, 'BAD_FRAME');
  });

  it('keeps the client alive whatever the server sends', async () => {
    const alice = await fx.connect('alice');
    const errors = [];
    alice.on('error', (err) => errors.push(err));
    const fake = (text) => alice._ws.emit('message', Buffer.from(text));
    fake('null');
    fake('{"type":"msg","header":{"kind":"request","id":"r1","method":"m"}}');
    fake('{"type":"msg","header":{"kind":"request","id":"r1","method":"m","from":"x"}}');
    fake('{"type":"msg","header":null}');
    fake(`{"type":"msg","body":${'['.repeat(10_000) + ']'.repeat(10_000)}}`);
    assert.ok(alice.connected);
    assert.ok(Array.isArray(await alice.agents()));
  });
});

describe('resource limits', () => {
  it('drops a consumer that stops reading', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    await dave.subscribe('big', () => {});
    dave._ws._socket.pause(); // dave stops reading
    const denied = once(fx.server, 'denied');
    const closed = once(dave, 'disconnect');
    const chunk = 'x'.repeat(100_000);
    for (let i = 0; i < 90 && dave.connected; i++) {
      alice.publish('big', chunk);
      await sleep(1);
    }
    const [event] = await denied;
    assert.deepEqual([event.name, event.code], ['dave', 'SLOW_CONSUMER']);
    dave._ws?._socket?.resume();
    await closed;
  });

  it('caps subscriptions per connection', async () => {
    const alice = await fx.connect('alice');
    for (const topic of ['a', 'b', 'c']) await alice.subscribe(topic, () => {});
    await alice.subscribe('a', () => {}); // a second handler is not a new subscription
    await alice.subscribe(alice.inbox, () => {}); // the inbox doesn't count
    await assert.rejects(alice.subscribe('d', () => {}), (err) => err instanceof LimitError && err.code === 'SUBSCRIPTION_LIMIT');
  });

  it('rate-limits advertisements and directory queries', async () => {
    await fx.updateRegistry((r) => r.setLimits('alice', { rate: 1, burst: 2 }));
    const alice = await fx.connect('alice');
    await alice.agents();
    await alice.agents();
    await assert.rejects(alice.agents(), (err) => err instanceof LimitError && err.code === 'RATE_LIMITED');
  });

  it('caps the size of an advertisement', async () => {
    const alice = await fx.connect('alice');
    const huge = { description: 'x'.repeat(4000) };
    assert.throws(() => {
      for (let i = 0; i < 100; i++) alice.handle(`m${i}`, huge, () => {});
    }, /at most 262144 bytes/);
    const methods = Array.from({ length: 100 }, (_, i) => ({ name: `m${i}`, description: 'x'.repeat(4000) }));
    const frame = await rawError(alice, JSON.stringify({ type: 'advertise', ref: 'r', methods }));
    assert.match(frame.message, /at most 262144 bytes/);
  });

  it('caps the requests an agent may have waiting', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const release = [];
    dave.handle('slow', () => new Promise((resolve) => release.push(resolve)));
    const first = [alice.request('dave', 'slow'), alice.request('dave', 'slow')];
    await assert.rejects(alice.request('dave', 'slow'), (err) => err instanceof LimitError && err.code === 'REQUEST_LIMIT');
    await waitFor(() => release.length === 2);
    release.forEach((resolve) => resolve('done'));
    assert.deepEqual(await Promise.all(first), ['done', 'done']);
    // Answered requests no longer count.
    const again = alice.request('dave', 'slow');
    await waitFor(() => release.length === 3);
    release[2]('again');
    assert.equal(await again, 'again');
  });
});

describe('replies, progress and cancels', () => {
  it('only routes them along an open request', async () => {
    const bob = await fx.connect('bob', { network: 'research' });
    const dave = await fx.connect('dave');
    let delivered = 0;
    dave._ws.on('message', (data) => {
      if (JSON.parse(data.toString()).type === 'msg') delivered++;
    });
    for (const kind of ['reply', 'progress', 'cancel']) {
      for (let i = 0; i < 20; i++) {
        bob._ws.send(JSON.stringify({ type: 'pub', header: { id: `${kind}${i}`, kind, to: 'dave', requestId: 'made-up' }, body: 'spam' }));
      }
    }
    await sleep(100);
    assert.equal(delivered, 0);
  });

  it('stops routing progress once the request is answered', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let ctxOfRequest;
    dave.handle('work', (_body, ctx) => {
      ctxOfRequest = ctx;
      return 'ok';
    });
    const chunks = [];
    assert.equal(await alice.request('dave', 'work', null, { onProgress: (c) => chunks.push(c) }), 'ok');
    // A late progress update for the finished request is not delivered.
    dave._ws.send(JSON.stringify({ type: 'pub', header: { id: 'late', kind: 'progress', to: alice.id, requestId: ctxOfRequest.header.id }, body: 1 }));
    let late = false;
    alice._ws.on('message', (data) => {
      if (JSON.parse(data.toString()).type === 'msg') late = true;
    });
    await sleep(50);
    assert.equal(late, false);
  });
});

describe('schemas', () => {
  it('rejects an invalid pattern when the schema is compiled', () => {
    assert.throws(() => compileSchema({ type: 'string', pattern: '\\_' }), /invalid schema pattern/);
    const validate = compileSchema({ properties: { a: { pattern: '^x' } } });
    assert.equal(validate({ a: 'xy' }), null);
    assert.deepEqual(validate({ a: 'y' }), ['$.a: must match ^x']);
  });
});
