'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PubsubServer, PubsubClient, Registry, generateCert } = require('../src');

const MEMBERSHIP = {
  alice: ['research'],
  bob: ['research', 'ops'],
  carol: ['ops'],
  dave: ['research'],
};

/** Generates certs, writes a registry and starts a server on a random port. */
async function startFixture(serverOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-test-'));
  const serverCert = generateCert(path.join(dir, 'server'), {
    commonName: 'localhost',
    subjectAltNames: ['DNS:localhost', 'IP:127.0.0.1'],
  });
  const certs = {};
  for (const name of [...Object.keys(MEMBERSHIP), 'mallory']) certs[name] = generateCert(path.join(dir, name));

  const registryPath = path.join(dir, 'registry.json');
  const registry = new Registry(registryPath);
  for (const [name, networks] of Object.entries(MEMBERSHIP)) {
    registry.add({ fingerprint: certs[name].fingerprint, name, networks });
  }
  registry.save();
  const pristineRegistry = fs.readFileSync(registryPath, 'utf8');

  const server = new PubsubServer({
    cert: fs.readFileSync(serverCert.certPath),
    key: fs.readFileSync(serverCert.keyPath),
    port: 0,
    host: '127.0.0.1',
    registryPath,
    registryPollInterval: 50,
    ...serverOptions,
  });
  const { port } = await server.listen();
  const clients = new Set();

  function client(name, options = {}) {
    const c = new PubsubClient({
      url: `wss://localhost:${port}`,
      cert: fs.readFileSync(certs[name].certPath),
      key: fs.readFileSync(certs[name].keyPath),
      ca: fs.readFileSync(serverCert.certPath),
      reconnect: { initialDelay: 20, maxDelay: 100 },
      ...options,
    });
    c.on('error', () => {});
    clients.add(c);
    return c;
  }

  async function connect(name, options) {
    return client(name, options).connect();
  }

  async function closeClients() {
    await Promise.all([...clients].map((c) => c.close()));
    clients.clear();
  }

  // These reload explicitly rather than waiting for the file watcher: a poll triggered by an
  // earlier write (the server's own, say) could otherwise pass for the reload of this one.

  /** Edits the registry file and has the server reload it. */
  async function updateRegistry(edit) {
    const registry = new Registry(registryPath).load();
    edit(registry);
    registry.save();
    server.reloadRegistry();
  }

  /** Puts the registry back to how the fixture started. */
  async function resetRegistry() {
    if (fs.readFileSync(registryPath, 'utf8') === pristineRegistry) return;
    fs.writeFileSync(registryPath, pristineRegistry);
    server.reloadRegistry();
  }

  async function stop() {
    await closeClients();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return {
    dir,
    port,
    server,
    serverCert,
    certs,
    registryPath,
    client,
    connect,
    closeClients,
    updateRegistry,
    resetRegistry,
    stop,
  };
}

/** Resolves with the next message delivered to `topic`. */
function nextMessage(client, topic) {
  return new Promise((resolve) => {
    let unsubscribe;
    client
      .subscribe(topic, (body, header) => {
        unsubscribe?.();
        resolve({ body, header });
      })
      .then((fn) => (unsubscribe = fn));
  });
}

async function waitFor(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { startFixture, nextMessage, waitFor, sleep };
