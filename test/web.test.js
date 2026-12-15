'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const totp = require('../src/web/totp');
const { hashPassword, verifyPassword, validatePassword } = require('../src/web/password');
const { WebAuth, AuthError, setPassword, resetAuth, clientKey } = require('../src/web/auth');
const { startFixture } = require('./helpers');

const BIN = path.join(__dirname, '..', 'bin', 'gori.js');
const PASSWORD = 'correct horse battery';

/** The code an authenticator app shows for `secret`, `steps` periods from now. */
const codeFor = (secret, steps = 0) => totp.hotp(totp.base32Decode(secret), totp.currentCounter() + steps);
const meta = (ip = '203.0.113.7') => ({ ip, userAgent: 'test' });
const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gori-web-'));

describe('totp', () => {
  it('accepts the current code and one step either way, once', () => {
    const secret = totp.generateSecret();
    assert.equal(secret.length, 32);
    const now = totp.currentCounter();
    assert.equal(totp.verify(secret, codeFor(secret)), now);
    assert.equal(totp.verify(secret, codeFor(secret, -1)), now - 1);
    assert.equal(totp.verify(secret, codeFor(secret, 1)), now + 1);
    assert.equal(totp.verify(secret, codeFor(secret, 3)), null);
    assert.equal(totp.verify(secret, codeFor(secret), { lastCounter: now }), null, 'a used code is refused');
    assert.equal(totp.verify(secret, '12345'), null);
  });

  it('matches the RFC 6238 test vector', () => {
    const key = Buffer.from('12345678901234567890');
    assert.equal(totp.hotp(key, Math.floor(59 / 30)), '287082');
  });

  it('builds an otpauth URI', () => {
    assert.equal(
      totp.otpauthUri('ABC', { issuer: 'gori', account: 'hub.example.com' }),
      'otpauth://totp/gori:hub.example.com?secret=ABC&issuer=gori&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('password', () => {
  it('hashes and verifies', async () => {
    const stored = await hashPassword(PASSWORD);
    assert.equal(stored.alg, 'scrypt');
    assert.equal(await verifyPassword(stored, PASSWORD), true);
    assert.equal(await verifyPassword(stored, 'wrong password!'), false);
    assert.match(validatePassword('short'), /at least 12/);
    assert.equal(validatePassword(PASSWORD), null);
  });
});

describe('WebAuth', () => {
  let dir;
  beforeEach(() => (dir = tmpdir()));

  /** Sets up a WebAuth in `dir`; returns it, the session and the secret. */
  async function setUp(options = {}) {
    const auth = new WebAuth({ dir, account: 'hub.example.com', ...options });
    const { secret, qrSvg } = await auth.beginSetup(auth.setupToken, meta());
    assert.match(qrSvg, /^<svg /);
    const session = await auth.confirmSetup(auth.setupToken, { password: PASSWORD, code: codeFor(secret) }, meta());
    return { auth, session, secret };
  }

  it('needs the setup token, and is set up once', async () => {
    const auth = new WebAuth({ dir, account: 'hub.example.com' });
    assert.equal(auth.isConfigured(), false);
    assert.match(auth.setupToken, /^[0-9a-f]{32}$/);
    await assert.rejects(auth.beginSetup('wrong', meta()), (err) => err instanceof AuthError && err.status === 403);
    const { secret } = await auth.beginSetup(auth.setupToken, meta());
    assert.deepEqual((await auth.beginSetup(auth.setupToken, meta())).secret, secret, 'a reload keeps the same QR code');
    const token = auth.setupToken;
    await assert.rejects(auth.confirmSetup(token, { password: 'short', code: codeFor(secret) }, meta()), (err) => err.field === 'password');
    await assert.rejects(auth.confirmSetup(token, { password: PASSWORD, code: '000000' === codeFor(secret) ? '111111' : '000000' }, meta()), (err) => err.field === 'code');
    const session = await auth.confirmSetup(token, { password: PASSWORD, code: codeFor(secret) }, meta());
    assert.equal(auth.validateSession(session.token), true);
    assert.equal(auth.setupToken, null);
    await assert.rejects(auth.beginSetup(token, meta()), (err) => err.status === 409);

    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ['web-auth.json', 'web-sessions.json']);
    for (const file of files) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'web-sessions.json'), 'utf8'));
    assert.ok(!JSON.stringify(stored).includes(session.token), 'only a hash of the session token is stored');
  });

  it('signs in with password and code, once per code', async () => {
    const { auth, secret } = await setUp();
    const later = new WebAuth({ dir, account: 'hub.example.com' }); // as after a restart
    assert.equal(later.isConfigured(), true);
    await assert.rejects(later.login({ password: PASSWORD, code: codeFor(secret) }, meta()), /Wrong password or code/, 'the setup code is used');
    const session = await later.login({ password: PASSWORD, code: codeFor(secret, 1) }, meta());
    assert.equal(later.validateSession(session.token), true);
    await assert.rejects(later.login({ password: 'not the password', code: codeFor(secret, 1) }, meta()), /Wrong password or code/);
    later.logout(session.token);
    assert.equal(later.validateSession(session.token), false);
    assert.equal(auth.isConfigured(), true);
  });

  it('locks out a client after repeated failures', async () => {
    const { auth } = await setUp();
    for (let i = 0; i < 5; i++) await assert.rejects(auth.login({ password: 'not the password', code: '123456' }, meta()));
    await assert.rejects(auth.login({ password: 'not the password', code: '123456' }, meta()), (err) => err.status === 401 && err.retryAfterMs > 0);
    await assert.rejects(auth.login({ password: PASSWORD, code: '123456' }, meta()), (err) => err.status === 429);
    // Another address isn't affected by wrong passwords.
    await assert.rejects(auth.login({ password: 'not the password', code: '123456' }, meta('198.51.100.1')), (err) => err.status === 401);
  });

  it('locks out everyone after wrong codes with the right password', async () => {
    const { auth } = await setUp();
    const wrong = (ip) => auth.login({ password: PASSWORD, code: '999999' }, meta(ip)).catch((err) => err);
    for (let i = 0; i < 4; i++) await wrong(`198.51.100.${i}`);
    const err = await wrong('198.51.100.200');
    assert.equal(err.status, 429);
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'web-throttle.json'), 'utf8')).lockedUntil > Date.now());
  });

  it('expires sessions', async () => {
    const { auth, session } = await setUp({ sessionTtlMs: 30 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(auth.validateSession(session.token), false);
  });

  it('picks up set-password and reset while running', async () => {
    const tokens = [];
    const { auth, session, secret } = await setUp({ onSetupToken: (t) => tokens.push(t) });
    await assert.rejects(setPassword(dir, 'short'), /use at least 12 characters; nothing changed/);
    await setPassword(dir, 'a brand new password');
    auth.refresh();
    assert.equal(auth.validateSession(session.token), true, 'sign-ins survive a password change');
    await auth.login({ password: 'a brand new password', code: codeFor(secret, 1) }, meta());

    assert.equal(resetAuth(dir).length, 2);
    auth.refresh();
    assert.equal(auth.isConfigured(), false);
    assert.equal(auth.validateSession(session.token), false);
    assert.equal(tokens.length, 1);
    assert.equal(auth.setupToken, tokens[0]);
    await assert.rejects(setPassword(dir, 'a brand new password'), /not set up yet/);
  });

  it('groups IPv6 clients by /64', () => {
    assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(clientKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:db8:1:2::ffff'), '2001:db8:1:2::/64');
  });
});

/** Makes an HTTPS request to the fixture; resolves with { status, headers, body }. */
function request(port, method, urlPath, { body, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        rejectUnauthorized: false,
        headers: {
          host: `localhost:${port}`,
          ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }),
          ...(cookie && { cookie }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let parsed = text;
          if (/json/.test(res.headers['content-type'] ?? '')) parsed = JSON.parse(text);
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('server with web', () => {
  let fx;
  const setups = [];
  const events = [];
  before(async () => {
    const dir = tmpdir();
    fx = await startFixture({ web: true, webDir: dir });
    fx.server.on('web', (e) => events.push(e));
    fx.webDir = dir;
  });
  after(async () => {
    await fx.stop();
    fs.rmSync(fx.webDir, { recursive: true, force: true });
  });

  it('serves the page with strict headers', async () => {
    const res = await request(fx.port, 'GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.body, /<script type="module" src="app.js">/);
    assert.match(res.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    for (const file of ['/app.js', '/style.css', '/favicon.svg']) assert.equal((await request(fx.port, 'GET', file)).status, 200, file);
    assert.equal((await request(fx.port, 'GET', '/nope')).status, 404);
  });

  it('sets up, signs in and out over HTTP', async () => {
    const { port, server } = fx;
    assert.deepEqual((await request(port, 'GET', '/api/status')).body, { configured: false, authenticated: false });
    const token = server.web.setupToken;
    const begin = await request(port, 'POST', '/api/setup/begin', { body: { token } });
    assert.equal(begin.status, 200);
    assert.equal(begin.body.account, 'localhost', "the account is the server certificate's DNS name");

    const confirm = await request(port, 'POST', '/api/setup/confirm', {
      body: { token, password: PASSWORD, code: codeFor(begin.body.secret) },
    });
    assert.equal(confirm.status, 200);
    const setCookie = confirm.headers['set-cookie'][0];
    assert.match(setCookie, /^__Host-gori_session_[0-9a-f]{8}=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/);
    const cookie = setCookie.split(';')[0];
    assert.deepEqual((await request(port, 'GET', '/api/status', { cookie })).body, { configured: true, authenticated: true });
    assert.deepEqual(events.map((e) => e.type), ['setup']);
    assert.equal(events[0].address, '127.0.0.1');

    const wrong = await request(port, 'POST', '/api/login', { body: { password: 'not the password', code: '123456' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, 'Wrong password or code');
    assert.equal(events.at(-1).type, 'login-failed');

    const login = await request(port, 'POST', '/api/login', { body: { password: PASSWORD, code: codeFor(begin.body.secret, 1) } });
    assert.equal(login.status, 200);
    const cookie2 = login.headers['set-cookie'][0].split(';')[0];
    const logout = await request(port, 'POST', '/api/logout', { body: {}, cookie: cookie2 });
    assert.match(logout.headers['set-cookie'][0], /Max-Age=0$/);
    assert.deepEqual((await request(port, 'GET', '/api/status', { cookie: cookie2 })).body, { configured: true, authenticated: false });
    assert.deepEqual(events.map((e) => e.type), ['setup', 'login-failed', 'login', 'logout']);
  });

  it('refuses cross-origin and non-JSON requests', async () => {
    const crossOrigin = await request(fx.port, 'POST', '/api/login', { body: {}, headers: { origin: 'https://evil.example' } });
    assert.equal(crossOrigin.status, 403);
    const form = await request(fx.port, 'POST', '/api/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
  });

  it('still accepts agents on the same port', async () => {
    const alice = await fx.connect('alice');
    assert.equal(alice.name, 'alice');
    await fx.closeClients();
  });

  it('logs a new setup link after a reset', async () => {
    const announced = once(fx.server, 'webSetup');
    resetAuth(fx.webDir);
    await request(fx.port, 'GET', '/api/status');
    const [{ url, token }] = await announced;
    assert.equal(url, `https://localhost:${fx.port}/#setup=${token}`);
    setups.push(url);
  });
});

describe('server without web', () => {
  it('answers HTTP requests with 426', async () => {
    const fx = await startFixture();
    try {
      const res = await request(fx.port, 'GET', '/');
      assert.equal(res.status, 426);
      assert.equal(fx.server.web, undefined);
    } finally {
      await fx.stop();
    }
  });
});

describe('gori web', () => {
  let dir;
  let registryPath;
  before(() => {
    dir = tmpdir();
    registryPath = path.join(dir, 'registry.json');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const gori = (args, input) =>
    new Promise((resolve) => {
      const child = execFile(process.execPath, [BIN, ...args, '--registry', registryPath], (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      );
      child.stdin.end(input);
    });

  it('serve --web logs the setup link', async () => {
    const certs = path.join(dir, 'server');
    require('../src').generateCert(certs, { commonName: 'hub.example.com', subjectAltNames: ['DNS:hub.example.com'] });
    const child = spawn(process.execPath, [BIN, 'serve', '--cert', `${certs}.pem`, '--key', `${certs}-key.pem`,
      '--host', '127.0.0.1', '--port', '0', '--web', '--proxy-protocol', '--registry', registryPath]);
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    while (!/web setup:/.test(output)) await once(child.stdout, 'data');
    child.kill();
    await once(child, 'exit');
    assert.match(output, /listening on wss:\/\/127\.0\.0\.1:\d+ \(registry: .*, expecting PROXY protocol, with web page\)/);
    assert.match(output, /web setup: open https:\/\/hub\.example\.com\/#setup=[0-9a-f]{32} to set up the web admin's password and authenticator/);
  });

  it('set-password needs a set-up admin, and changes the password', async () => {
    const notSetUp = await gori(['web', 'set-password'], `${PASSWORD}\n`);
    assert.equal(notSetUp.code, 1);
    assert.match(notSetUp.stderr, /not set up yet/);

    const auth = new WebAuth({ dir, account: 'x' });
    const { secret } = await auth.beginSetup(auth.setupToken, meta());
    await auth.confirmSetup(auth.setupToken, { password: PASSWORD, code: codeFor(secret) }, meta());
    const short = await gori(['web', 'set-password'], 'short\n');
    assert.match(short.stderr, /use at least 12 characters; nothing changed/);
    const ok = await gori(['web', 'set-password'], 'a brand new password\n');
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /Password changed in .*web-auth\.json/);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'web-auth.json'), 'utf8'));
    assert.equal(await verifyPassword(stored.password, 'a brand new password'), true);
  });

  it('reset removes the files', async () => {
    const reset = await gori(['web', 'reset']);
    assert.equal(reset.code, 0);
    assert.match(reset.stdout, /removed .*web-auth\.json/);
    assert.equal(fs.existsSync(path.join(dir, 'web-auth.json')), false);
    assert.match((await gori(['web', 'reset'])).stdout, /isn't set up/);
  });
});

describe('agents API', () => {
  let fx;
  let cookie;
  const events = [];
  before(async () => {
    fx = await startFixture({ web: true, webDir: tmpdir() });
    fx.server.on('web', (e) => events.push(e));
    const token = fx.server.web.setupToken;
    const { body } = await request(fx.port, 'POST', '/api/setup/begin', { body: { token } });
    const confirm = await request(fx.port, 'POST', '/api/setup/confirm', { body: { token, password: PASSWORD, code: codeFor(body.secret) } });
    cookie = confirm.headers['set-cookie'][0].split(';')[0];
  });
  after(() => fx.stop());

  const agents = () => request(fx.port, 'GET', '/api/agents', { cookie });
  const add = (body) => request(fx.port, 'POST', '/api/agents', { body, cookie });

  it('needs a signed-in session', async () => {
    assert.equal((await request(fx.port, 'GET', '/api/agents')).status, 401);
    assert.equal((await request(fx.port, 'POST', '/api/agents', { body: {} })).status, 401);
    assert.equal((await request(fx.port, 'DELETE', `/api/agents/${fx.certs.alice.fingerprint}`, { body: {} })).status, 401);
  });

  it('lists the agents, with their connections and methods', async () => {
    const alice = fx.client('alice');
    alice.handle('summarize', { description: 'Summarizes text' }, () => 'ok');
    await alice.connect();
    await fx.connect('bob', { network: 'ops' });
    const { status, body } = await agents();
    assert.equal(status, 200);
    assert.equal(body.server.hostname, 'localhost');
    assert.deepEqual(body.agents.map((a) => a.name), ['alice', 'bob', 'carol', 'dave']);
    assert.deepEqual(body.networks, [{ name: 'ops', agents: 2, online: 1 }, { name: 'research', agents: 3, online: 1 }]);
    const a = body.agents[0];
    assert.equal(a.fingerprint, fx.certs.alice.fingerprint);
    assert.equal(a.connections.length, 1);
    assert.equal(a.connections[0].network, 'research');
    assert.equal(a.connections[0].address, '127.0.0.1');
    assert.deepEqual(a.connections[0].methods, [{ name: 'summarize', description: 'Summarizes text' }]);
    assert.ok(a.connections[0].certExpiresAt > Date.now());
    assert.deepEqual(body.agents[1].connections.map((c) => c.network), ['ops']);
    assert.deepEqual(body.agents[2].connections, []);
    await fx.closeClients();
  });

  it('adds an agent from its certificate, which can then connect', async () => {
    const pem = fs.readFileSync(fx.certs.mallory.certPath, 'utf8');
    const res = await add({ name: 'mallory', networks: ['research', 'lab'], groups: ['@ignored-at'.slice(1)], certificate: pem });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(res.body.agent, { fingerprint: fx.certs.mallory.fingerprint, name: 'mallory', networks: ['research', 'lab'] });
    assert.equal(res.body.warning, null);
    const mallory = await fx.connect('mallory', { network: 'lab' });
    assert.equal(mallory.network, 'lab');
    assert.deepEqual(events.at(-1), {
      type: 'register',
      address: '127.0.0.1',
      detail: `"mallory" (${fx.certs.mallory.fingerprint}) in research, lab`,
    });
    const again = await add({ name: 'mallory2', networks: ['research'], certificate: pem });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'This certificate is already registered, as “mallory”.');
    await fx.closeClients();
  });

  it('adds an agent by fingerprint, in any common format', async () => {
    const fp = 'ab'.repeat(32);
    const res = await add({ name: 'remote', networks: ['ops'], admin: true, fingerprint: fp.toUpperCase().match(/../g).join(':') });
    assert.equal(res.status, 200, res.body.error);
    const entry = (await agents()).body.agents.find((a) => a.name === 'remote');
    assert.equal(entry.fingerprint, fp);
    assert.equal(entry.admin, true);
  });

  it('warns about a certificate that expires soon', async () => {
    const dir = tmpdir();
    const cert = require('../src').generateCert(path.join(dir, 'brief'), { days: 3 });
    const res = await add({ name: 'brief', networks: ['ops'], certificate: fs.readFileSync(cert.certPath, 'utf8') });
    assert.equal(res.status, 200);
    assert.match(res.body.warning, /^This certificate expires soon, at \d{4}-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('explains what is wrong with the input', async () => {
    const fp = 'cd'.repeat(32);
    const cases = [
      [{ networks: ['ops'], fingerprint: fp }, 400, 'Enter a name.'],
      [{ name: 'x', networks: [], fingerprint: fp }, 400, 'Enter at least one network.'],
      [{ name: 'x', networks: ['ops'], fingerprint: 'abc' }, 400, 'Enter a SHA-256 fingerprint: 64 hex digits, with or without colons.'],
      [{ name: 'x', networks: ['ops'], certificate: 'not a certificate' }, 400, /not a PEM certificate/],
      [{ name: 'x', networks: ['ops'], certificate: fs.readFileSync(fx.certs.alice.keyPath, 'utf8') }, 400, /not its key/],
      [{ name: 'alice', networks: ['ops'], fingerprint: fp }, 400, 'Name "alice" is already taken.'],
      [{ name: 'gori', networks: ['ops'], fingerprint: fp }, 400, /reserved for the server agent/],
      [{ name: 'x', networks: ['n'.repeat(1000)], fingerprint: fp }, 400, /^Client "x": network must be at most \d+ characters\.$/],
    ];
    for (const [body, status, message] of cases) {
      const res = await add(body);
      assert.equal(res.status, status, JSON.stringify(body));
      if (message instanceof RegExp) assert.match(res.body.error, message);
      else assert.equal(res.body.error, message);
    }
  });

  it('removes an agent and disconnects it', async () => {
    const carol = await fx.connect('carol');
    const closed = once(carol, 'close');
    const res = await request(fx.port, 'DELETE', `/api/agents/${fx.certs.carol.fingerprint}`, { body: {}, cookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.agent.name, 'carol');
    await closed;
    assert.ok(!(await agents()).body.agents.some((a) => a.name === 'carol'));
    assert.equal(events.at(-1).type, 'unregister');
    assert.match(events.at(-1).detail, /^"carol" \([0-9a-f]{64}\)$/);
    const again = await request(fx.port, 'DELETE', `/api/agents/${fx.certs.carol.fingerprint}`, { body: {}, cookie });
    assert.equal(again.status, 404);
    await fx.resetRegistry();
  });

  it('lists rules, group rules and limits', async () => {
    await fx.updateRegistry((r) => {
      r.join('workers', ['alice']);
      r.allow('@workers', 'publish', ['status.*']);
      r.allow('alice', 'call', ['bob:*']);
      r.allow('alice', 'send', [], { replace: true });
      r.setLimits('alice', { rate: 5, burst: 10 });
    });
    const { body } = await agents();
    assert.deepEqual(body.server.rateLimit, { rate: 50, burst: 100 });
    assert.equal(body.groups.length, 1);
    const [workers] = body.groups;
    assert.deepEqual([workers.name, workers.allow, workers.members], ['workers', { publish: ['status.*'] }, [fx.certs.alice.fingerprint]]);
    assert.match(workers.revision, /^[0-9a-f]{16}$/);
    const alice = body.agents.find((a) => a.name === 'alice');
    assert.deepEqual(alice.allow, { call: ['bob:*'], send: [] });
    assert.deepEqual(alice.limits, { rate: 5, burst: 10 });
    assert.match(alice.revision, /^[0-9a-f]{16}$/);
    const bob = body.agents.find((a) => a.name === 'bob');
    assert.deepEqual([bob.allow, bob.limits], [{}, null]);
    await fx.resetRegistry();
  });

  it('edits rules and limits, which apply to a connected agent at once', async () => {
    const put = (body) => request(fx.port, 'PUT', `/api/agents/${fx.certs.alice.fingerprint}/permissions`, { body, cookie });
    const aliceOf = async () => (await agents()).body.agents.find((a) => a.name === 'alice');
    const alice = await fx.connect('alice');
    await alice.subscribe('news', () => {});

    const opened = (await aliceOf()).revision;
    const res = await put({
      allow: { subscribe: [' tasks.* ', 'tasks.*', ''], send: [], call: null },
      limits: { rate: 2.5, burst: 3 },
      revision: opened,
    });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(res.body.changes, ['subscribe: tasks.*', 'send: nothing', 'limits: 2.5/s, burst 3']);
    assert.deepEqual(events.at(-1), {
      type: 'permissions',
      address: '127.0.0.1',
      detail: '"alice" subscribe: tasks.*; send: nothing; limits: 2.5/s, burst 3',
    });
    const saved = await aliceOf();
    assert.deepEqual(saved.allow, { subscribe: ['tasks.*'], send: [] });
    assert.deepEqual(saved.limits, { rate: 2.5, burst: 3 });
    await assert.rejects(alice.subscribe('news.more', () => {}), { name: 'ForbiddenError' });
    await alice.subscribe('tasks.new', () => {});

    // An edit made from what the page showed before is refused.
    const stale = await put({ allow: {}, limits: null, revision: opened });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /^“alice” was changed by someone else since you opened this\./);

    // Saving the same thing changes nothing, and logs nothing.
    const count = events.length;
    const same = await put({ allow: saved.allow, limits: saved.limits, revision: saved.revision });
    assert.deepEqual(same.body.changes, []);
    assert.equal(events.length, count);

    const cleared = await put({ allow: {}, limits: null });
    assert.deepEqual(cleared.body.changes, ['subscribe: no rule', 'send: no rule', 'limits: server default']);
    assert.deepEqual([(await aliceOf()).allow, (await aliceOf()).limits], [{}, null]);
    await alice.subscribe('news.more', () => {});
    await fx.closeClients();
    await fx.resetRegistry();
  });

  it('refuses rules and limits it cannot save', async () => {
    const put = (fp, body, opts = { cookie }) => request(fx.port, 'PUT', `/api/agents/${fp}/permissions`, { body, ...opts });
    const fp = fx.certs.bob.fingerprint;
    assert.equal((await put(fp, { allow: {}, limits: null }, {})).status, 401);
    assert.equal((await put('ab'.repeat(32), { allow: {}, limits: null })).status, 404);
    const cases = [
      [{ limits: null }, 'Rules must be an object of rule kinds.'],
      [{ allow: { write: ['x'] } }, 'Unknown rule “write”. The rules are publish, subscribe, call, send, from.'],
      [{ allow: { publish: 'x' } }, 'The publish rule must be a list of patterns.'],
      [{ allow: { publish: ['x'.repeat(300)] } }, 'Patterns may be at most 256 characters; one in the publish rule is 300.'],
      [{ allow: {}, limits: { rate: 0, burst: 1 } }, 'Enter a rate above 0 messages per second.'],
      [{ allow: {}, limits: { rate: 1, burst: 1.5 } }, 'Enter a burst that is a whole number above 0.'],
    ];
    for (const [body, message] of cases) {
      const res = await put(fp, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error, message);
    }
  });

  it('renames an agent, updating rules that name it', async () => {
    const put = (fp, body, opts = { cookie }) => request(fx.port, 'PUT', `/api/agents/${fp}/name`, { body, ...opts });
    const fp = fx.certs.bob.fingerprint;
    assert.equal((await put(fp, { name: 'robert' }, {})).status, 401);
    await fx.updateRegistry((r) => {
      r.allow('alice', 'call', ['bob:summarize', 'bo*', 'carol']);
      r.allow('dave', 'from', ['bob']);
      r.join('g', ['carol']);
      r.allow('@g', 'send', ['bob', '@g']);
    });
    const alice = await fx.connect('alice');
    const bob = await fx.connect('bob', { network: 'research' });

    const res = await put(fp, { name: ' robert ', updateRules: true });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(res.body, { agent: { fingerprint: fp, name: 'robert' }, from: 'bob', updated: ['alice call', 'dave from', '@g send'] });
    assert.deepEqual(events.at(-1), {
      type: 'rename', address: '127.0.0.1',
      detail: `"bob" to "robert" (${fp}); updated rules: alice call, dave from, @g send`,
    });
    const saved = JSON.parse(fs.readFileSync(fx.registryPath, 'utf8'));
    assert.equal(saved.retired.bob.fingerprint, fp);
    const { body } = await agents();
    const of = (name) => body.agents.find((a) => a.name === name);
    assert.deepEqual(of('alice').allow.call, ['robert:summarize', 'bo*', 'carol']);
    assert.deepEqual(of('dave').allow.from, ['robert']);
    assert.deepEqual(body.groups.find((g) => g.name === 'g').allow.send, ['robert', '@g']);
    // Still connected, and seen under its new name.
    assert.equal(of('robert').connections.length, 1);
    assert.ok((await alice.agents()).some((a) => a.name === 'robert'));
    assert.equal(bob.network, 'research');

    const plain = await put(fp, { name: 'bobby' });
    assert.deepEqual(plain.body.updated, []);
    assert.deepEqual((await agents()).body.agents.find((a) => a.name === 'alice').allow.call, ['robert:summarize', 'bo*', 'carol']);

    const count = events.length;
    assert.equal((await put(fp, { name: 'bobby' })).status, 200);
    assert.equal(events.length, count);

    const cases = [
      [{ name: '' }, 'Enter a name.'],
      [{ name: 'alice' }, 'Name "alice" is already taken.'],
      [{ name: 'gori' }, /reserved for the server agent/],
      [{ name: 'two words' }, /^Invalid name "two words"/],
    ];
    for (const [b, message] of cases) {
      const r = await put(fp, b);
      assert.equal(r.status, 400, JSON.stringify(b));
      if (message instanceof RegExp) assert.match(r.body.error, message);
      else assert.equal(r.body.error, message);
    }
    assert.equal((await put('ab'.repeat(32), { name: 'x' })).status, 404);
    await fx.closeClients();
    await fx.resetRegistry();
  });

  it('changes the networks of an agent, disconnecting it from those it leaves', async () => {
    const put = (fp, body, opts = { cookie }) => request(fx.port, 'PUT', `/api/agents/${fp}/networks`, { body, ...opts });
    const fp = fx.certs.bob.fingerprint;
    assert.equal((await put(fp, { networks: ['ops'] }, {})).status, 401);
    const inOps = await fx.connect('bob', { network: 'ops' });
    const inResearch = await fx.connect('bob', { network: 'research' });
    const closed = once(inResearch, 'close');

    const res = await put(fp, { networks: ['ops', ' lab ', 'lab'] });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(res.body, { agent: { fingerprint: fp, name: 'bob', networks: ['ops', 'lab'] }, added: ['lab'], removed: ['research'] });
    assert.deepEqual(events.at(-1), { type: 'networks', address: '127.0.0.1', detail: '"bob" added to: lab; removed from: research' });
    await closed;
    const bob = (await agents()).body.agents.find((a) => a.name === 'bob');
    assert.deepEqual(bob.connections.map((c) => c.network), ['ops']);
    assert.equal(inOps.network, 'ops');
    assert.equal((await fx.connect('bob', { network: 'lab' })).network, 'lab');

    const count = events.length;
    const same = await put(fp, { networks: ['lab', 'ops'] });
    assert.deepEqual([same.body.added, same.body.removed], [[], []]);
    assert.equal(events.length, count);

    const cases = [
      [{ networks: [] }, 400, 'Keep at least one network. To take the agent off the server, remove it instead.'],
      [{ networks: 'ops' }, 400, 'Networks must be a list of names.'],
      [{ networks: ['n'.repeat(200)] }, 400, /^Network must be at most \d+ characters\.$/],
    ];
    for (const [body, status, message] of cases) {
      const r = await put(fp, body);
      assert.equal(r.status, status, JSON.stringify(body));
      if (message instanceof RegExp) assert.match(r.body.error, message);
      else assert.equal(r.body.error, message);
    }
    assert.equal((await put('ab'.repeat(32), { networks: ['ops'] })).status, 404);
    await fx.closeClients();
    await fx.resetRegistry();
  });

  it('grants and revokes admin rights, which apply to a connected agent at once', async () => {
    const put = (fp, body, opts = { cookie }) => request(fx.port, 'PUT', `/api/agents/${fp}/admin`, { body, ...opts });
    const fp = fx.certs.alice.fingerprint;
    assert.equal((await put(fp, { admin: true }, {})).status, 401);
    const alice = await fx.connect('alice');
    await assert.rejects(alice.request('gori', 'list'), { name: 'ForbiddenError' });

    const granted = await put(fp, { admin: true });
    assert.equal(granted.status, 200, granted.body.error);
    assert.deepEqual(granted.body, { agent: { fingerprint: fp, name: 'alice', admin: true }, changed: true });
    assert.deepEqual(events.at(-1), { type: 'grant-admin', address: '127.0.0.1', detail: `"alice" (${fp})` });
    assert.equal((await agents()).body.agents.find((a) => a.name === 'alice').admin, true);
    assert.ok((await alice.request('gori', 'list')).some((a) => a.name === 'alice'));

    const count = events.length;
    assert.equal((await put(fp, { admin: true })).body.changed, false);
    assert.equal(events.length, count);

    const revoked = await put(fp, { admin: false });
    assert.equal(revoked.body.changed, true);
    assert.equal(events.at(-1).type, 'revoke-admin');
    await assert.rejects(alice.request('gori', 'list'), { name: 'ForbiddenError' });

    assert.equal((await put(fp, { admin: 'yes' })).status, 400);
    assert.equal((await put('ab'.repeat(32), { admin: true })).status, 404);
    await fx.closeClients();
    await fx.resetRegistry();
  });

  describe('groups', () => {
    const put = (name, body, opts = { cookie }) => request(fx.port, 'PUT', `/api/groups/${name}`, { body, ...opts });
    const del = (name, opts = { cookie }) => request(fx.port, 'DELETE', `/api/groups/${name}`, { body: {}, ...opts });
    const groupOf = async (name) => (await agents()).body.groups.find((g) => g.name === name);
    const fp = (name) => fx.certs[name].fingerprint;
    after(() => fx.resetRegistry());

    it('needs a signed-in session', async () => {
      assert.equal((await put('x', { allow: {}, members: [] }, {})).status, 401);
      assert.equal((await del('x', {})).status, 401);
    });

    it('creates a group whose rules apply to its members at once', async () => {
      const alice = await fx.connect('alice');
      await alice.subscribe('news', () => {});
      const res = await put('readers', { allow: { subscribe: ['tasks.*'] }, members: [fp('alice'), fp('bob')], create: true });
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.changes, ['joined: alice bob', 'subscribe: tasks.*']);
      assert.deepEqual(events.at(-1), { type: 'group', address: '127.0.0.1', detail: '@readers joined: alice bob; subscribe: tasks.*' });
      const readers = await groupOf('readers');
      assert.deepEqual(readers.members, [fp('alice'), fp('bob')].sort());
      assert.deepEqual((await agents()).body.agents.find((a) => a.name === 'alice').groups, ['readers']);
      await assert.rejects(alice.subscribe('news.more', () => {}), { name: 'ForbiddenError' });

      const again = await put('readers', { allow: {}, members: [], create: true });
      assert.equal(again.status, 409);
      assert.equal(again.body.error, 'There is already a group “readers”.');
      await fx.closeClients();
    });

    it('changes members and rules, refusing an edit from a stale page', async () => {
      const opened = await groupOf('readers');
      const res = await put('readers', { allow: { subscribe: ['tasks.*'], send: [] }, members: [fp('bob'), fp('carol')], revision: opened.revision });
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.changes, ['joined: carol', 'left: alice', 'send: nothing']);
      const stale = await put('readers', { allow: {}, members: [], revision: opened.revision });
      assert.equal(stale.status, 409);
      assert.match(stale.body.error, /^@readers was changed by someone else since you opened this\./);
      const same = await put('readers', { allow: { subscribe: ['tasks.*'], send: [] }, members: [fp('carol'), fp('bob')] });
      assert.deepEqual(same.body.changes, []);
    });

    it('keeps a group without rules as a label, with no rules entry in the registry', async () => {
      const res = await put('labels', { allow: {}, members: [fp('dave')], create: true });
      assert.deepEqual(res.body.changes, ['joined: dave']);
      const saved = JSON.parse(fs.readFileSync(fx.registryPath, 'utf8'));
      assert.equal(saved.groups?.labels, undefined);
      const labels = await groupOf('labels');
      assert.deepEqual([labels.allow, labels.members], [{}, [fp('dave')]]);
    });

    it('deletes a group: its rules go, and its members leave it', async () => {
      const res = await del('readers');
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(events.at(-1), { type: 'remove-group', address: '127.0.0.1', detail: '@readers' });
      assert.equal(await groupOf('readers'), undefined);
      assert.ok((await agents()).body.agents.every((a) => !a.groups.includes('readers')));
      assert.equal((await del('readers')).status, 404);
    });

    it('explains what is wrong with the input', async () => {
      const cases = [
        ['nope', { allow: {}, members: [] }, 404, 'No such group. It may have been removed.'],
        ['x', { allow: {}, members: ['abc'], create: true }, 400, 'Members must be a list of agent fingerprints.'],
        ['x', { allow: {}, members: ['ab'.repeat(32)], create: true }, 409, /no longer registered/],
        ['x', { allow: { publish: 'p' }, members: [], create: true }, 400, 'The publish rule must be a list of patterns.'],
        ['-x', { allow: {}, members: [], create: true }, 400, /^A group name is 1–64 letters/],
      ];
      for (const [name, body, status, message] of cases) {
        const res = await put(name, body);
        assert.equal(res.status, status, JSON.stringify(body));
        if (message instanceof RegExp) assert.match(res.body.error, message);
        else assert.equal(res.body.error, message);
      }
      assert.equal((await put('bad%20name', { allow: {}, members: [] })).status, 404);
    });
  });

  it('answers 409 while someone else holds the registry lock', async () => {
    const lock = `${fx.registryPath}.lock`;
    fs.writeFileSync(lock, '');
    try {
      const res = await add({ name: 'late', networks: ['ops'], fingerprint: 'ef'.repeat(32) });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /being changed by someone else/);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });
});
