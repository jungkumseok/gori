'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const qrcode = require('qrcode-generator');
const { hashPassword, validatePassword, verifyPassword } = require('./password');
const totp = require('./totp');

// The web admin: one password and one authenticator for the whole server, set up once in the
// browser. Kept in three files next to the registry.
const FILES = { auth: 'web-auth.json', sessions: 'web-sessions.json', throttle: 'web-throttle.json' };
const MAX_TRACKED_CLIENTS = 10_000;
const DAY = 86_400_000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function webFiles(dir) {
  return Object.fromEntries(Object.entries(FILES).map(([key, name]) => [key, path.join(dir, name)]));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Writes JSON atomically (temp file and rename), readable by its owner only. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** Returns parsed JSON, or `fallback` if the file doesn't exist. Malformed JSON throws. */
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file}: ${err.message}`);
  }
}

/** Rate-limit key for a client address. IPv6 is grouped by /64, since one host usually controls a whole /64. */
function clientKey(ip) {
  ip = String(ip ?? '').replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * Consecutive failures past `free` lock further attempts for an exponentially growing window:
 * 1 s, 2 s, 4 s … capped at 1 hour.
 */
class Throttle {
  constructor({ free, state = {}, onChange = () => {} }) {
    this.free = free;
    this.failures = Number(state.failures) || 0;
    this.lockedUntil = Number(state.lockedUntil) || 0;
    this.onChange = onChange;
  }
  retryAfterMs() {
    return Math.max(0, this.lockedUntil - Date.now());
  }
  fail() {
    this.failures++;
    if (this.failures > this.free) {
      this.lockedUntil = Date.now() + Math.min(1000 * 2 ** (this.failures - this.free - 1), 3600_000);
    }
    this.onChange(this);
  }
  succeed() {
    if (!this.failures && !this.lockedUntil) return;
    this.failures = 0;
    this.lockedUntil = 0;
    this.onChange(this);
  }
  toJSON() {
    return { failures: this.failures, lockedUntil: this.lockedUntil };
  }
}

/**
 * Per-client limiter. Each client gets its own lockout, and only one attempt in flight at a time,
 * so firing requests in parallel can't outrun the lockout.
 */
class ClientLimiter {
  constructor() {
    this.clients = new Map();
    this.inFlight = new Set();
  }
  async run(key, fn) {
    let throttle = this.clients.get(key);
    if (!throttle) {
      if (this.clients.size >= MAX_TRACKED_CLIENTS) this.clients.delete(this.clients.keys().next().value);
      throttle = new Throttle({ free: 5 });
      this.clients.set(key, throttle);
    }
    const wait = throttle.retryAfterMs();
    if (wait > 0) throw new AuthError('Too many failed attempts. Try again later.', { status: 429, retryAfterMs: wait });
    if (this.inFlight.has(key)) throw new AuthError('Another attempt is in progress.', { status: 429, retryAfterMs: 1000 });
    this.inFlight.add(key);
    try {
      return await fn(throttle);
    } finally {
      this.inFlight.delete(key);
      if (!throttle.failures) this.clients.delete(key);
    }
  }
}

class AuthError extends Error {
  constructor(message, { status = 401, retryAfterMs = 0, field } = {}) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.field = field;
  }
}

/** Sets or changes the password (`gori web set-password`). Works while the server runs. */
async function setPassword(dir, password) {
  const { auth } = webFiles(dir);
  const state = readJson(auth, null);
  if (!state?.secret) throw new Error('the web admin is not set up yet; open the setup link that "gori serve --web" prints');
  const problem = validatePassword(password);
  if (problem) throw new Error(`${problem.toLowerCase()}; nothing changed`);
  state.password = await hashPassword(password);
  writeJson(auth, state);
  return auth;
}

/** Removes the password, authenticator and sessions (`gori web reset`). Returns the files removed. */
function resetAuth(dir) {
  const removed = [];
  for (const file of Object.values(webFiles(dir))) {
    if (fs.existsSync(file)) removed.push(file);
    fs.rmSync(file, { force: true });
  }
  return removed;
}

/**
 * Login needs a password and a TOTP code. Failures count against the client's address; only a
 * correct password with a wrong code also counts against the global lockout. So someone guessing
 * passwords can only lock themselves out, while the code (~20 bits) stays protected even against
 * many addresses, and that lockout survives restarts.
 */
class WebAuth {
  /**
   * @param {object} options
   * @param {string} options.dir Folder for the web-*.json files.
   * @param {string} options.account Shown in the authenticator app, usually the server's hostname.
   * @param {number} [options.sessionTtlMs] How long a sign-in lasts.
   * @param {(token: string) => void} [options.onSetupToken] Called with each new setup token.
   */
  constructor({ dir, account, sessionTtlMs = 30 * DAY, onSetupToken = () => {} }) {
    this.files = webFiles(dir);
    this.issuer = 'gori';
    this.account = account;
    this.sessionTtlMs = sessionTtlMs;
    this.onSetupToken = onSetupToken;
    this.clients = new ClientLimiter();
    this.global = new Throttle({
      free: 3,
      state: readJson(this.files.throttle, {}) ?? {},
      onChange: (t) => writeJson(this.files.throttle, t.toJSON()),
    });
    this.pendingSecret = null;
    this.setupToken = null;
    this._stamp = null;
    this._load({ initial: true });
  }

  /** Re-reads the files if `gori web set-password` or `gori web reset` changed them. Cheap; call per request. */
  refresh() {
    if (this._fileStamp() !== this._stamp) this._load();
  }

  isConfigured() {
    return Boolean(this.state?.secret);
  }

  _fileStamp() {
    try {
      const st = fs.statSync(this.files.auth);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  _load({ initial = false } = {}) {
    this._stamp = this._fileStamp();
    this.state = readJson(this.files.auth, null); // { secret, lastCounter, password, createdAt }
    if (this.isConfigured()) {
      this.sessions = new Map(Object.entries(readJson(this.files.sessions, {}) ?? {}));
      this.setupToken = null;
      this.pendingSecret = null;
      this._pruneSessions();
    } else {
      // Not set up, or reset: no session is valid, and setup needs a token that only the
      // server's log shows, so whoever first reaches the port can't claim the server.
      this.sessions = new Map();
      if (!this.setupToken) {
        this.setupToken = crypto.randomBytes(16).toString('hex');
        // The first token is read from setupToken once the server listens; later ones, after a
        // reset, are announced as they come.
        if (!initial) {
          // gori web reset also removed the lockout file.
          this.global.failures = 0;
          this.global.lockedUntil = 0;
          this.onSetupToken(this.setupToken);
        }
      }
    }
  }

  _checkGlobal() {
    const wait = this.global.retryAfterMs();
    if (wait > 0) throw new AuthError('Too many failed attempts. Try again later.', { status: 429, retryAfterMs: wait });
  }

  _checkSetupToken(token, client) {
    if (!this.setupToken || !safeEqual(token, this.setupToken)) {
      client.fail();
      throw new AuthError('This setup link is not valid. Use the latest link from the server log.', { status: 403 });
    }
  }

  async beginSetup(token, meta) {
    if (this.isConfigured()) throw new AuthError('Already set up', { status: 409 });
    return this.clients.run(clientKey(meta.ip), async (client) => {
      this._checkSetupToken(token, client);
      // Reuse the pending secret so reloading the page doesn't invalidate an already-scanned QR code.
      this.pendingSecret ??= totp.generateSecret();
      const { issuer, account } = this;
      const uri = totp.otpauthUri(this.pendingSecret, { issuer, account });
      const qr = qrcode(0, 'M');
      qr.addData(uri);
      qr.make();
      const qrSvg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      return { secret: this.pendingSecret, uri, qrSvg, issuer, account };
    });
  }

  async confirmSetup(token, { password, code }, meta) {
    if (this.isConfigured()) throw new AuthError('Already set up', { status: 409 });
    return this.clients.run(clientKey(meta.ip), async (client) => {
      this._checkSetupToken(token, client);
      if (!this.pendingSecret) throw new AuthError('Setup not started', { status: 400 });
      const problem = validatePassword(password);
      if (problem) throw new AuthError(problem, { status: 400, field: 'password' });
      const counter = totp.verify(this.pendingSecret, String(code ?? '').trim());
      if (counter === null) {
        client.fail();
        throw new AuthError('Code did not match. Check the time on your phone and try again.', { field: 'code' });
      }
      const hashed = await hashPassword(password);
      if (this.isConfigured()) throw new AuthError('Already set up', { status: 409 });
      this.state = { secret: this.pendingSecret, lastCounter: counter, password: hashed, createdAt: new Date().toISOString() };
      writeJson(this.files.auth, this.state);
      this._stamp = this._fileStamp();
      this.pendingSecret = null;
      this.setupToken = null;
      client.succeed();
      return this._createSession(meta);
    });
  }

  async login({ password, code }, meta) {
    if (!this.isConfigured()) throw new AuthError('Not set up', { status: 409 });
    this._checkGlobal();
    return this.clients.run(clientKey(meta.ip), async (client) => {
      const wrong = () =>
        new AuthError('Wrong password or code', { retryAfterMs: Math.max(client.retryAfterMs(), this.global.retryAfterMs()) });
      if (!(await verifyPassword(this.state.password, password))) {
        client.fail();
        throw wrong();
      }
      // Synchronous from here on, so concurrent logins can't slip past the global lockout.
      this._checkGlobal();
      const counter = totp.verify(this.state.secret, String(code ?? '').trim(), { lastCounter: this.state.lastCounter });
      if (counter === null) {
        client.fail();
        this.global.fail();
        throw wrong();
      }
      client.succeed();
      this.global.succeed();
      this.state.lastCounter = counter;
      writeJson(this.files.auth, this.state);
      this._stamp = this._fileStamp();
      return this._createSession(meta);
    });
  }

  _createSession({ ip, userAgent }) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.sessions.set(sha256(token), {
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
      ip,
      userAgent: String(userAgent ?? '').slice(0, 200),
    });
    this._saveSessions();
    return { token, maxAgeSec: Math.floor(this.sessionTtlMs / 1000) };
  }

  /** Only the hash of a session token is stored, so a leaked web-sessions.json can't be replayed. */
  validateSession(token) {
    if (!token || !this.isConfigured()) return false;
    const key = sha256(token);
    const session = this.sessions.get(key);
    if (!session) return false;
    if (session.expiresAt < Date.now()) {
      this.sessions.delete(key);
      this._saveSessions();
      return false;
    }
    return true;
  }

  logout(token) {
    if (token && this.sessions.delete(sha256(token))) this._saveSessions();
  }

  _pruneSessions() {
    const now = Date.now();
    let changed = false;
    for (const [key, session] of this.sessions) {
      if (session.expiresAt < now) {
        this.sessions.delete(key);
        changed = true;
      }
    }
    if (changed) this._saveSessions();
  }

  _saveSessions() {
    writeJson(this.files.sessions, Object.fromEntries(this.sessions));
  }
}

module.exports = { WebAuth, AuthError, setPassword, resetAuth, clientKey, webFiles };
