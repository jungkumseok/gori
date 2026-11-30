'use strict';

const { describe, it, before, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { AuthError, PubsubClient, PubsubServer, RemoteError, fingerprintFromPem } = require('../src');
const { startFixture } = require('./helpers');

const DAY = 86_400_000;

let fx;
before(async () => {
  fx = await startFixture({ heartbeatInterval: 50 });
});
after(() => fx.stop());
afterEach(async () => {
  mock.timers.reset();
  await fx.closeClients();
  await fx.resetRegistry();
});

/** Moves gori's clock (Date) to `offset` ms from now. TLS keeps using the real time. */
function shiftClock(offset) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + offset });
}

const authCode = (code) => (err) => err instanceof AuthError && err.code === code;

describe('certificate expiry', () => {
  it('refuses a client certificate that has expired or is not valid yet', async () => {
    shiftClock(400 * DAY); // the fixture's certificates are valid for 365 days
    await assert.rejects(fx.connect('alice'), authCode('CERT_EXPIRED'));
    shiftClock(-DAY);
    await assert.rejects(fx.connect('alice'), authCode('CERT_NOT_YET_VALID'));
    shiftClock(-60_000); // within the allowance for clock skew
    await fx.connect('alice');
  });

  it('closes a connection when its certificate expires, without reconnecting', async () => {
    const alice = await fx.connect('alice');
    const denied = once(fx.server, 'denied');
    const closed = once(alice, 'close');
    shiftClock(400 * DAY);
    assert.equal((await closed)[0].code, 4001);
    assert.equal((await denied)[0].code, 'CERT_EXPIRED');
  });

  it('can be turned off', async () => {
    const server = new PubsubServer({
      cert: fs.readFileSync(fx.serverCert.certPath),
      key: fs.readFileSync(fx.serverCert.keyPath),
      port: 0,
      host: '127.0.0.1',
      registryPath: fx.registryPath,
      checkExpiry: false,
    });
    const { port } = await server.listen();
    try {
      shiftClock(400 * DAY);
      const alice = await fx.client('alice', { url: `wss://localhost:${port}` }).connect();
      await alice.close();
    } finally {
      await server.close();
    }
  });

  it('checks a pinned server certificate', async () => {
    const serverFingerprint = fingerprintFromPem(fs.readFileSync(fx.serverCert.certPath));
    const pinned = () =>
      new PubsubClient({
        url: `wss://localhost:${fx.port}`,
        cert: fs.readFileSync(fx.certs.alice.certPath),
        key: fs.readFileSync(fx.certs.alice.keyPath),
        serverFingerprint,
        reconnect: false,
      });
    await (await pinned().connect()).close();
    // The server's own check would refuse alice too, so turn it off to see the client's.
    fx.server.options.checkExpiry = false;
    try {
      shiftClock(400 * DAY);
      await assert.rejects(pinned().connect(), authCode('SERVER_CERT_EXPIRED'));
    } finally {
      fx.server.options.checkExpiry = true;
    }
  });

  it("refuses to register an expired certificate through the server agent", async () => {
    await fx.updateRegistry((r) => r.setAdmin('alice', true));
    const alice = await fx.connect('alice');
    fx.server.options.checkExpiry = false;
    try {
      shiftClock(400 * DAY);
      const err = await alice.request('gori', 'register', { name: 'm', cert: fs.readFileSync(fx.certs.mallory.certPath, 'utf8') }).catch((e) => e);
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'CERT_EXPIRED');
    } finally {
      fx.server.options.checkExpiry = true;
    }
  });
});
