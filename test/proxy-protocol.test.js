'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { parseProxyHeader, ProxyProtocolError } = require('../src/proxy-protocol');
const { startFixture, nextMessage } = require('./helpers');

const v1 = (line) => Buffer.from(`${line}\r\n`);

/** A v2 PROXY header with command PROXY (or LOCAL) for a TCP connection. */
function v2({ local = false, family = 'ipv4', source, sourcePort = 0 } = {}) {
  const signature = Buffer.from('0d0a0d0a000d0a515549540a', 'hex');
  let body = Buffer.alloc(0);
  let fam = 0;
  if (!local && family === 'ipv4') {
    fam = 0x11;
    body = Buffer.alloc(12);
    Buffer.from(source.split('.').map(Number)).copy(body, 0);
    body.writeUInt16BE(sourcePort, 8);
    body.writeUInt16BE(443, 10);
  } else if (!local && family === 'ipv6') {
    fam = 0x21;
    body = Buffer.alloc(36);
    Buffer.from(source, 'hex').copy(body, 0);
    body.writeUInt16BE(sourcePort, 32);
    body.writeUInt16BE(443, 34);
  }
  const head = Buffer.from([local ? 0x20 : 0x21, fam, 0, 0]);
  head.writeUInt16BE(body.length, 2);
  return Buffer.concat([signature, head, body]);
}

describe('parseProxyHeader', () => {
  it('reads version 1 headers', () => {
    const tcp4 = v1('PROXY TCP4 203.0.113.7 10.0.0.1 51234 443');
    assert.deepEqual(parseProxyHeader(Buffer.concat([tcp4, Buffer.from([0x16, 3, 1])])), {
      source: { address: '203.0.113.7', port: 51234 },
      length: tcp4.length,
    });
    assert.deepEqual(parseProxyHeader(v1('PROXY TCP6 2001:db8::7 2001:db8::1 51234 443')).source, { address: '2001:db8::7', port: 51234 });
    assert.equal(parseProxyHeader(v1('PROXY UNKNOWN')).source, null);
  });

  it('reads version 2 headers', () => {
    assert.deepEqual(parseProxyHeader(v2({ source: '198.51.100.9', sourcePort: 40000 })).source, { address: '198.51.100.9', port: 40000 });
    const ipv6 = v2({ family: 'ipv6', source: '20010db8000000000000000000000007', sourcePort: 40000 });
    assert.deepEqual(parseProxyHeader(ipv6), { source: { address: '2001:db8::7', port: 40000 }, length: ipv6.length });
    assert.equal(parseProxyHeader(v2({ local: true })).source, null);
  });

  it('asks for more bytes while a header is incomplete', () => {
    const header = v1('PROXY TCP4 203.0.113.7 10.0.0.1 51234 443');
    for (let i = 0; i < header.length; i++) assert.equal(parseProxyHeader(header.subarray(0, i)), null, `at ${i} bytes`);
    const binary = v2({ source: '198.51.100.9' });
    for (let i = 0; i < binary.length; i++) assert.equal(parseProxyHeader(binary.subarray(0, i)), null, `at ${i} bytes`);
  });

  it('rejects what is not a valid header', () => {
    const invalid = (buf, message) => assert.throws(() => parseProxyHeader(buf), (err) => err instanceof ProxyProtocolError && message.test(err.message));
    invalid(Buffer.from([0x16, 3, 1, 0, 0]), /got a TLS handshake/);
    invalid(Buffer.from('GET / HTTP/1.1\r\n'), /expected a PROXY protocol header/);
    invalid(Buffer.from('PROXZ'), /expected a PROXY protocol header/);
    invalid(Buffer.from(`PROXY TCP4 ${'1'.repeat(120)}`), /too long/);
    invalid(v1('PROXY TCP4 203.0.113.7 10.0.0.1 51234'), /malformed/);
    invalid(v1('PROXY TCP4 2001:db8::7 10.0.0.1 51234 443'), /malformed/);
    invalid(v1('PROXY TCP4 203.0.113.7 10.0.0.1 99999 443'), /malformed/);
    invalid(v1('PROXY UDP4 203.0.113.7 10.0.0.1 1 443'), /malformed/);
    const badVersion = v2({ source: '198.51.100.9' });
    badVersion[12] = 0x31;
    invalid(badVersion, /unsupported/);
  });
});

/**
 * A TCP proxy in front of `port` that sends `header` first, in the same write as the client's
 * first bytes, as a proxy may.
 */
async function startProxy(port, header) {
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => sockets.delete(s));
    }
    client.once('data', (chunk) => {
      upstream.write(Buffer.concat([header, chunk]));
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    port: proxy.address().port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => proxy.close(resolve));
    },
  };
}

describe('server with proxyProtocol', () => {
  let fx;
  const errors = [];
  before(async () => {
    fx = await startFixture({ proxyProtocol: true, proxyHeaderTimeout: 300 });
    fx.server.on('error', (err) => errors.push(err));
  });
  after(() => fx.stop());

  async function connectThrough(header, name = 'alice') {
    const proxy = await startProxy(fx.port, header);
    const connected = once(fx.server, 'connect');
    const client = await fx.connect(name, { url: `wss://localhost:${proxy.port}` });
    const [event] = await connected;
    return { client, event, proxy };
  }

  it('takes the client address from a version 1 header', async () => {
    const { client, event, proxy } = await connectThrough(v1('PROXY TCP4 203.0.113.7 10.0.0.1 51234 443'));
    assert.equal(event.name, 'alice');
    assert.equal(event.address, '203.0.113.7');
    // Messages flow as usual, here to a second agent through the same proxy.
    const dave = await fx.connect('dave', { url: `wss://localhost:${proxy.port}` });
    const received = nextMessage(dave, 'news');
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.publish('news', { hello: 'through the proxy' });
    assert.deepEqual((await received).body, { hello: 'through the proxy' });
    await fx.closeClients();
    await proxy.close();
  });

  it('takes the client address from a version 2 header', async () => {
    const { event, proxy } = await connectThrough(v2({ family: 'ipv6', source: '20010db8000000000000000000000007', sourcePort: 1 }), 'carol');
    assert.equal(event.address, '2001:db8::7');
    await fx.closeClients();
    await proxy.close();
  });

  it("uses the proxy's address when the header carries none", async () => {
    const { event, proxy } = await connectThrough(v2({ local: true }));
    assert.equal(event.address, '127.0.0.1');
    await fx.closeClients();
    await proxy.close();
  });

  it('drops connections without a header, and says why', async () => {
    errors.length = 0;
    await assert.rejects(fx.connect('alice', { reconnect: false }));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /^dropped a connection from 127\.0\.0\.1: expected a PROXY protocol header, got a TLS handshake/);
  });

  it('drops connections that send no header in time', async () => {
    errors.length = 0;
    const socket = net.connect(fx.port, '127.0.0.1');
    await once(socket, 'close');
    assert.match(errors[0].message, /no PROXY protocol header within the time limit/);
  });
});

describe('server without proxyProtocol', () => {
  it("reports the peer's address", async () => {
    const fx = await startFixture();
    try {
      const connected = once(fx.server, 'connect');
      await fx.connect('alice');
      assert.equal((await connected)[0].address, '127.0.0.1');
    } finally {
      await fx.stop();
    }
  });
});

describe('closing a server with proxyProtocol', () => {
  it('does not wait for a connection still sending its header', async () => {
    const fx = await startFixture({ proxyProtocol: true });
    const socket = net.connect(fx.port, '127.0.0.1');
    await once(socket, 'connect');
    const started = Date.now();
    await fx.stop();
    assert.ok(Date.now() - started < 2000);
  });
});
