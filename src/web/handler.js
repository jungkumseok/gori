'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AuthError } = require('./auth');
const network = require('./network');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Cache-Control': 'no-store',
    ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    ...headers,
  });
  res.end(payload);
}

/** All values of cookie `name` (a browser may send several). */
function cookieValues(header = '', name) {
  const out = [];
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim());
  }
  return out;
}

async function readBody(req) {
  // Requiring a JSON content type means a cross-site <form> can't reach the API without a CORS
  // preflight, which is never granted (CSRF defense, with SameSite=Strict).
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Expected application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a JSON object');
  return body;
}

/**
 * The web page's HTTP handler: the page itself, and its API for setup, sign-in and sign-out.
 *
 * @param {object} options
 * @param {import('./auth').WebAuth} options.auth
 * @param {import('../server').PubsubServer} options.server
 * @param {number} options.port The port the server listens on; it keeps the cookies of servers on different ports apart.
 * @param {(req: import('node:http').IncomingMessage) => string} options.clientAddress
 * @param {(event: { type: string, address: string }) => void} options.onEvent Setup, sign-ins, failed sign-ins, sign-outs.
 * @param {(err: Error) => void} options.onError
 */
function createWebHandler({ auth, server, port, clientAddress, onEvent, onError }) {
  const files = Object.fromEntries(
    Object.entries(STATIC).map(([route, [file, type]]) => [route, { body: fs.readFileSync(path.join(PUBLIC_DIR, file)), type }]),
  );
  // __Host- cookies must be Secure, for path /, and without Domain, so no other site can set them.
  const cookieName = `__Host-gori_session_${crypto.createHash('sha256').update(String(port)).digest('hex').slice(0, 8)}`;
  const sessionCookie = (token, maxAgeSec) =>
    `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;

  const meta = (req) => ({ ip: clientAddress(req), userAgent: req.headers['user-agent'] });

  /** Runs an auth step, and reports how it went. */
  const attempt = async (req, type, fn) => {
    try {
      const result = await fn();
      onEvent({ type, address: clientAddress(req) });
      return result;
    } catch (err) {
      if (err instanceof AuthError && err.status !== 409) onEvent({ type: `${type}-failed`, address: clientAddress(req), reason: err.message });
      throw err;
    }
  };

  // [method, path pattern, handler, public?]. Routes that aren't public need a signed-in session.
  const routes = [
    ['GET', /^\/api\/status$/, ({ authed }) => ({ configured: auth.isConfigured(), authenticated: authed }), true],
    ['POST', /^\/api\/setup\/begin$/, ({ req, body }) => auth.beginSetup(body.token, meta(req)), true],
    ['POST', /^\/api\/setup\/confirm$/, async ({ req, res, body }) => {
      const { token, maxAgeSec } = await attempt(req, 'setup', () => auth.confirmSetup(body.token, body, meta(req)));
      res.setHeader('Set-Cookie', sessionCookie(token, maxAgeSec));
      return { ok: true };
    }, true],
    ['POST', /^\/api\/login$/, async ({ req, res, body }) => {
      const { token, maxAgeSec } = await attempt(req, 'login', () => auth.login(body, meta(req)));
      res.setHeader('Set-Cookie', sessionCookie(token, maxAgeSec));
      return { ok: true };
    }, true],
    ['POST', /^\/api\/logout$/, ({ req, res, token, authed }) => {
      auth.logout(token);
      if (authed) onEvent({ type: 'logout', address: clientAddress(req) });
      res.setHeader('Set-Cookie', sessionCookie('', 0));
      return { ok: true };
    }, true],

    ['GET', /^\/api\/agents$/, () => network.snapshot(server)],
    ['POST', /^\/api\/agents$/, ({ req, body }) => {
      const result = network.register(server, body);
      const { name, fingerprint, networks } = result.agent;
      onEvent({ type: 'register', address: clientAddress(req), detail: `"${name}" (${fingerprint}) in ${networks.join(', ')}` });
      return result;
    }],
    ['DELETE', /^\/api\/agents\/([0-9a-f]{64})$/, ({ req, params: [fingerprint] }) => {
      const result = network.unregister(server, fingerprint);
      const { name } = result.agent;
      onEvent({ type: 'unregister', address: clientAddress(req), detail: `"${name}" (${fingerprint})` });
      return result;
    }],
    ['PUT', /^\/api\/agents\/([0-9a-f]{64})\/permissions$/, ({ req, body, params: [fingerprint] }) => {
      const result = network.setPermissions(server, fingerprint, body);
      if (result.changes.length) {
        onEvent({ type: 'permissions', address: clientAddress(req), detail: `"${result.agent.name}" ${result.changes.join('; ')}` });
      }
      return result;
    }],
    ['PUT', /^\/api\/agents\/([0-9a-f]{64})\/name$/, ({ req, body, params: [fingerprint] }) => {
      const result = network.rename(server, fingerprint, body);
      if (result.from !== result.agent.name) {
        const rules = result.updated.length ? `; updated rules: ${result.updated.join(', ')}` : '';
        onEvent({ type: 'rename', address: clientAddress(req), detail: `"${result.from}" to "${result.agent.name}" (${fingerprint})${rules}` });
      }
      return result;
    }],
    ['PUT', /^\/api\/agents\/([0-9a-f]{64})\/networks$/, ({ req, body, params: [fingerprint] }) => {
      const result = network.setNetworks(server, fingerprint, body);
      const { added, removed } = result;
      if (added.length || removed.length) {
        const changes = [added.length && `added to: ${added.join(', ')}`, removed.length && `removed from: ${removed.join(', ')}`].filter(Boolean);
        onEvent({ type: 'networks', address: clientAddress(req), detail: `"${result.agent.name}" ${changes.join('; ')}` });
      }
      return result;
    }],
    ['PUT', /^\/api\/agents\/([0-9a-f]{64})\/admin$/, ({ req, body, params: [fingerprint] }) => {
      const result = network.setAdmin(server, fingerprint, body);
      const { name, admin } = result.agent;
      if (result.changed) onEvent({ type: admin ? 'grant-admin' : 'revoke-admin', address: clientAddress(req), detail: `"${name}" (${fingerprint})` });
      return result;
    }],
    ['PUT', /^\/api\/groups\/([A-Za-z0-9._-]{1,64})$/, ({ req, body, params: [name] }) => {
      const result = network.setGroup(server, name, body);
      if (result.changes.length) onEvent({ type: 'group', address: clientAddress(req), detail: `@${result.group.name} ${result.changes.join('; ')}` });
      return result;
    }],
    ['DELETE', /^\/api\/groups\/([A-Za-z0-9._-]{1,64})$/, ({ req, params: [name] }) => {
      const result = network.removeGroup(server, name);
      onEvent({ type: 'remove-group', address: clientAddress(req), detail: `@${result.group.name}` });
      return result;
    }],
  ];

  const handle = async (req, res) => {
    let url;
    try {
      try {
        url = new URL(req.url, 'https://localhost');
      } catch {
        throw new HttpError(400, 'Bad request');
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && files[url.pathname]) {
        const { body, type } = files[url.pathname];
        return send(res, 200, body, { 'Content-Type': type });
      }
      const route = routes.find(([method, pattern]) => method === req.method && pattern.test(url.pathname));
      if (!route) throw new HttpError(404, 'Not found');
      const [, pattern, handler, isPublic] = route;
      const params = pattern.exec(url.pathname).slice(1);

      auth.refresh();
      const tokens = cookieValues(req.headers.cookie, cookieName);
      const token = tokens.find((t) => auth.validateSession(t)) ?? tokens[0];
      const authed = Boolean(token) && auth.validateSession(token);
      if (!isPublic && !authed) throw new HttpError(401, 'Not signed in');

      let body = {};
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && origin !== `https://${req.headers.host}`) throw new HttpError(403, 'Cross-origin request refused');
        body = await readBody(req);
      }
      send(res, 200, await handler({ req, res, body, params, token, authed }));
    } catch (err) {
      if (err instanceof HttpError || err instanceof network.NetworkError) return send(res, err.status, { error: err.message });
      if (err instanceof AuthError) {
        const headers = err.retryAfterMs ? { 'Retry-After': String(Math.ceil(err.retryAfterMs / 1000)) } : {};
        return send(res, err.status, { error: err.message, retryAfterMs: err.retryAfterMs, field: err.field }, headers);
      }
      onError(new Error(`web ${req.method} ${url?.pathname ?? req.url}: ${err.message}`));
      send(res, 500, { error: 'Internal error' });
    }
  };
  // Nothing a request does may crash the server.
  return (req, res) =>
    handle(req, res).catch((err) => {
      onError(err);
      if (!res.headersSent) send(res, 500, { error: 'Internal error' });
      else res.destroy();
    });
}

module.exports = { createWebHandler };
