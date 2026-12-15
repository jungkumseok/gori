'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PubsubClient, Registry } = require('../src');

const BIN = path.join(__dirname, '..', 'bin', 'gori.js');
let dir;
let registryPath;

/** Runs the CLI; resolves with { code, stdout, stderr }. */
function gori(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...process.env, GORI_REGISTRY: registryPath } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-cli-'));
  registryPath = path.join(dir, 'registry.json');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const fp = (c) => c.repeat(64);
const load = () => new Registry(registryPath).load();

describe('cli', () => {
  it('prints usage', async () => {
    const { code, stdout } = await gori('--help');
    assert.equal(code, 0);
    assert.match(stdout, /^Usage: gori <command>/);
  });

  it('generates certificates and registers them', async () => {
    const gen = await gori('gen-cert', path.join(dir, 'writer'), '--days', '90');
    assert.equal(gen.code, 0, gen.stderr);
    const fingerprint = gen.stdout.match(/fingerprint: ([0-9a-f]{64})/)[1];
    assert.equal((await gori('fingerprint', path.join(dir, 'writer.pem'))).stdout.trim(), fingerprint);
    assert.equal(fs.statSync(path.join(dir, 'writer-key.pem')).mode & 0o777, 0o600);

    const reg = await gori('register', path.join(dir, 'writer.pem'), '--name', 'writer', '--network', 'research', '--group', 'workers');
    assert.equal(reg.code, 0, reg.stderr);
    assert.match(reg.stdout, /registered "writer"/);
    assert.match(reg.stdout, /certificate valid until/);
    assert.deepEqual(load().getByName('writer').groups, ['workers']);
    assert.equal(fs.statSync(registryPath).mode & 0o777, 0o600);
  });

  it('manages rules, groups, admins and limits', async () => {
    assert.equal((await gori('register', fp('a'), '--name', 'boss', '--network', 'research', '--admin')).code, 0);
    for (const args of [
      ['allow', 'writer', 'call', 'search:*', 'planner:ask'],
      ['disallow', 'writer', 'call', 'planner:ask'],
      ['allow', '@workers', 'publish', 'status.*'],
      ['allow', 'writer', 'send', '--none'],
      ['group', 'join', 'leads', 'boss'],
      ['limit', 'writer', '--rate', '5', '--burst', '10'],
      ['admin', 'revoke', 'boss'],
    ]) {
      const result = await gori(...args);
      assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    }
    const registry = load();
    assert.deepEqual(registry.getByName('writer').allow, { call: ['search:*'], send: [] });
    assert.deepEqual(registry.getByName('writer').limits, { rate: 5, burst: 10 });
    assert.equal(registry.getByName('boss').admin, undefined);
    assert.deepEqual(registry.getByName('boss').groups, ['leads']);

    const show = await gori('show', 'writer');
    assert.match(show.stdout, /publish\s+status\.\*/);
    assert.match(show.stdout, /send\s+\(none\)/);
    const list = JSON.parse((await gori('list', '--json')).stdout);
    assert.deepEqual(list.clients.map((c) => c.name).sort(), ['boss', 'writer']);
  });

  it('reports errors with a non-zero exit code', async () => {
    for (const args of [
      ['register', fp('b'), '--name', 'x'], // no network
      ['allow', 'writer', 'bogus', 'x'],
      ['limit', 'writer', '--rate', 'Infinity', '--burst', '3'],
      ['unregister', 'nobody'],
      ['register', fp('c'), '--name', 'gori', '--network', 'n'],
      ['nonsense'],
    ]) {
      const result = await gori(...args);
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, /^gori: /);
    }
  });

  it('waits for the registry lock, then gives up', async () => {
    fs.writeFileSync(`${registryPath}.lock`, '');
    try {
      const result = await gori('admin', 'grant', 'boss');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /locked by another process/);
    } finally {
      fs.rmSync(`${registryPath}.lock`);
    }
  });

  it('rekeys a client', async () => {
    const before = load().getByName('writer');
    const gen = await gori('gen-cert', path.join(dir, 'writer2'));
    assert.equal(gen.code, 0, gen.stderr);
    const result = await gori('rekey', 'writer', path.join(dir, 'writer2.pem'));
    assert.equal(result.code, 0, result.stderr);
    const after = load().getByName('writer');
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.deepEqual([after.allow, after.groups, after.limits], [before.allow, before.groups, before.limits]);
    // Back to the first certificate, which the serve test below uses.
    assert.equal((await gori('rekey', 'writer', path.join(dir, 'writer.pem'))).code, 0);
  });

  it('renames a client, updating the rules that name it', async () => {
    assert.equal((await gori('register', fp('c'), '--name', 'critic', '--network', 'lab')).code, 0);
    assert.equal((await gori('register', fp('d'), '--name', 'lead', '--network', 'lab')).code, 0);
    assert.equal((await gori('allow', 'lead', 'call', 'critic:review', 'crit*', 'rev*')).code, 0);
    assert.equal((await gori('allow', '@leads', 'send', 'critic')).code, 0);

    const result = await gori('rename', 'critic', 'reviewer');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'renamed "critic" to "reviewer"\nupdated rules that named it: lead call, @leads send\n');
    assert.equal(
      result.stderr,
      'warning: these patterns match "critic" but not "reviewer", and no longer apply to it:\n  lead call crit*\n' +
        'warning: these patterns now apply to it:\n  lead call rev*\n',
    );
    const registry = load();
    assert.equal(registry.getByName('reviewer').fingerprint, fp('c'));
    assert.equal(registry.retired('critic').fingerprint, fp('c'));
    assert.deepEqual(registry.getByName('lead').allow.call, ['reviewer:review', 'crit*', 'rev*']);
    assert.deepEqual(registry.listGroups().find((g) => g.name === 'leads').allow.send, ['reviewer']);

    const kept = await gori('rename', fp('c'), 'critic2', '--keep-rules');
    assert.equal(kept.code, 0, kept.stderr);
    assert.match(kept.stderr, /^warning: these rules still name "reviewer", and no longer apply to it:\n  lead call reviewer:review\n  @leads send reviewer\n/);
    assert.deepEqual(load().getByName('lead').allow.call, ['reviewer:review', 'crit*', 'rev*']);

    for (const [args, message] of [
      [['rename', 'critic2', 'lead'], /name "lead" is already taken/],
      [['rename', 'critic2', 'critic2'], /"critic2" already has that name/],
      [['rename', 'nobody', 'x'], /no registered client matches "nobody"/],
      [['rename', 'critic2'], /rename needs a client name or fingerprint and a new name/],
    ]) {
      const r = await gori(...args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, message);
    }
    for (const name of ['critic2', 'lead']) assert.equal((await gori('unregister', name)).code, 0);
    assert.equal((await gori('group', 'remove', 'leads')).code, 0);
  });

  it('unregisters and retires the name', async () => {
    assert.equal((await gori('unregister', 'boss')).code, 0);
    assert.equal(load().getByName('boss'), undefined);
    assert.equal(load().retired('boss').fingerprint, fp('a'));
  });

  it('serves', async () => {
    const server = await gori('gen-cert', path.join(dir, 'server'), '--cn', 'localhost', '--san', 'DNS:localhost,IP:127.0.0.1');
    assert.equal(server.code, 0, server.stderr);
    const child = spawn(
      process.execPath,
      [BIN, 'serve', '--cert', path.join(dir, 'server.pem'), '--key', path.join(dir, 'server-key.pem'), '--host', '127.0.0.1', '--port', '0', '--max-hops', '3', '--rate', '10', '--burst', '20'],
      { env: { ...process.env, GORI_REGISTRY: registryPath } },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    try {
      const port = await new Promise((resolve, reject) => {
        child.stdout.on('data', () => {
          const match = output.match(/listening on wss:\/\/127\.0\.0\.1:(\d+)/);
          if (match) resolve(Number(match[1]));
        });
        child.once('exit', () => reject(new Error(`serve exited: ${output}`)));
      });
      const client = await new PubsubClient({
        url: `wss://localhost:${port}`,
        cert: fs.readFileSync(path.join(dir, 'writer.pem')),
        key: fs.readFileSync(path.join(dir, 'writer-key.pem')),
        ca: fs.readFileSync(path.join(dir, 'server.pem')),
        reconnect: false,
      }).connect();
      assert.equal(client.name, 'writer');
      await client.close();
      assert.match(output, /connect writer network=research from=127\.0\.0\.1 cert-expires=/);
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      assert.equal(await exited, 0);
    }
    assert.match(output, /shutting down/);
  });

  it('checks serve flags', async () => {
    const result = await gori('serve', '--cert', 'x', '--key', 'y', '--rate', '5');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /both --rate and --burst/);
  });
});

describe('default registry', () => {
  let home;
  let work;
  /** Runs the CLI with no registry option or $GORI_REGISTRY, in `work`, with HOME set to `home`. */
  function goriAtHome(...args) {
    const env = { ...process.env, HOME: home };
    delete env.GORI_REGISTRY;
    return new Promise((resolve) => {
      execFile(process.execPath, [BIN, ...args], { cwd: work, env }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      );
    });
  }

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-home-'));
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-work-'));
  });
  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('is ~/.gori/registry.json, in a private folder', async () => {
    const result = await goriAtHome('register', fp('d'), '--name', 'writer', '--network', 'n');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    const file = path.join(home, '.gori', 'registry.json');
    assert.equal(new Registry(file).load().getByName('writer').fingerprint, fp('d'));
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(work, 'gori-registry.json')), false);
  });

  it('warns about a gori-registry.json left in the current folder', async () => {
    fs.writeFileSync(path.join(work, 'gori-registry.json'), '{"version":1,"clients":{}}\n');
    const list = await goriAtHome('list');
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /^writer\t/m, 'still uses ~/.gori/registry.json');
    assert.match(list.stderr, /ignoring gori-registry\.json in this folder; the default registry is now .*\.gori\/registry\.json/);
    const explicit = await goriAtHome('list', '--registry', 'gori-registry.json');
    assert.equal(explicit.stderr, '');
    assert.match(explicit.stdout, /no registered clients/);
  });
});
