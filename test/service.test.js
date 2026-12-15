'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderUnit, MARKER } = require('../src/service');

const BIN = path.join(__dirname, '..', 'bin', 'gori.js');
const hasSystemd = process.platform === 'linux' && fs.existsSync('/run/systemd/system') && process.getuid() !== 0;
let dir;

function gori(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { cwd: dir, env: { ...process.env, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

/** The words of an ExecStart= line, unquoted as systemd does it. */
function execWords(unit) {
  const line = unit.split('\n').find((l) => l.startsWith('ExecStart='));
  return [...line.slice('ExecStart='.length).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, word]) =>
    word.replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$'),
  );
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-service-'));
  assert.equal((await gori(['gen-cert', 'server', '--cn', 'localhost'])).code, 0);
  assert.equal((await gori(['gen-cert', 'other'])).code, 0);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('service unit', () => {
  const base = {
    user: 'alice',
    node: '/usr/bin/node',
    script: '/usr/lib/node_modules/gori-server/bin/gori.js',
    serveArgs: ['--cert', '/etc/gori/my server.pem', '--key', '/etc/gori/100%$HOME"\\.pem'],
    registry: '/var/lib/gori/registry.json',
    port: 8443,
  };

  it('quotes paths so systemd passes them through unchanged', () => {
    const unit = renderUnit(base);
    assert.ok(unit.startsWith(`${MARKER}\n[Unit]\n`));
    assert.deepEqual(execWords(unit), [base.node, base.script, 'serve', ...base.serveArgs]);
    assert.match(unit, /^User=alice$/m);
    assert.match(unit, /^Environment="GORI_REGISTRY=\/var\/lib\/gori\/registry.json"$/m);
    assert.match(unit, /^ReadWritePaths="\/var\/lib\/gori"$/m);
    assert.match(unit, /^ExecReload=\/bin\/kill -HUP \$MAINPID$/m);
    assert.match(unit, /^WantedBy=multi-user.target$/m);
  });

  it('allows ports below 1024 only when needed', () => {
    assert.doesNotMatch(renderUnit(base), /AmbientCapabilities/);
    assert.match(renderUnit({ ...base, port: 443 }), /^AmbientCapabilities=CAP_NET_BIND_SERVICE$/m);
  });

  it('keeps /tmp shared when the server uses files there', () => {
    assert.match(renderUnit(base), /^PrivateTmp=true$/m);
    assert.doesNotMatch(renderUnit({ ...base, files: ['/tmp/x/server.pem'] }), /PrivateTmp/);
    assert.doesNotMatch(renderUnit({ ...base, registry: '/var/tmp/registry.json' }), /PrivateTmp/);
  });
});

describe('gori service', () => {
  it('prints a unit with absolute paths and the serve options', async () => {
    const registry = path.join(dir, 'data', 'registry.json');
    const { code, stdout, stderr } = await gori(
      ['service', 'print', '--cert', 'server.pem', '--key', 'server-key.pem', '--host', '127.0.0.1', '--rate', '5', '--burst', '10', '--proxy-protocol', '--web'],
      { GORI_REGISTRY: 'data/registry.json' },
    );
    assert.equal(code, 0, stderr);
    assert.deepEqual(execWords(stdout), [
      process.execPath,
      fs.realpathSync(BIN),
      'serve',
      '--cert', path.join(dir, 'server.pem'),
      '--key', path.join(dir, 'server-key.pem'),
      '--host', '127.0.0.1',
      '--port', '8443',
      '--rate', '5', '--burst', '10',
      '--proxy-protocol',
      '--web',
    ]);
    assert.ok(stdout.includes(`Environment="GORI_REGISTRY=${registry}"`));
    assert.match(stdout, new RegExp(`^User=${os.userInfo().username}$`, 'm'));
  });

  it('refuses options the server would fail on', async () => {
    const mismatch = await gori(['service', 'print', '--cert', 'other.pem', '--key', 'server-key.pem']);
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.stderr, /can't be used: .*key values mismatch/);
    assert.match((await gori(['service', 'print', '--cert', 'server.pem'])).stderr, /service print needs --cert and --key/);
    assert.match((await gori(['service', 'print', '--cert', 'server.pem', '--key', 'server-key.pem', '--port', '0'])).stderr, /fixed --port/);
    assert.match((await gori(['service', 'print', '--cert', 'server.pem', '--key', 'server-key.pem', '--port', 'x'])).stderr, /--port must be/);
    assert.match((await gori(['service', 'frob'])).stderr, /service needs install, uninstall, status or print/);
    const badName = await gori(['service', 'install', '--cert', 'server.pem', '--key', 'server-key.pem', '--service', '../x']);
    assert.match(badName.stderr, /invalid service name/);
  });

  describe('install', { skip: !hasSystemd && 'needs Linux with systemd, as a normal user' }, () => {
    let fakes;
    let log;
    let captured;
    const service = `gori-test-${process.pid}`;

    before(() => {
      fakes = path.join(dir, 'bin');
      log = path.join(dir, 'commands.log');
      captured = path.join(dir, 'captured.service');
      fs.mkdirSync(fakes);
      // sudo logs what it was asked to do, and keeps a copy of the unit it was asked to install.
      fs.writeFileSync(
        path.join(fakes, 'sudo'),
        `#!/bin/sh\necho "sudo $*" >> "${log}"\n# sudo install -m 0644 -o root -g root <file> <target>\nif [ "$1" = install ]; then cp "$8" "${captured}"; fi\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(fakes, 'systemctl'), `#!/bin/sh\necho "systemctl $*" >> "${log}"\necho "\${FAKE_STATE:-active}"\n`, {
        mode: 0o755,
      });
    });

    const install = (env = {}) =>
      gori(['service', 'install', '--cert', 'server.pem', '--key', 'server-key.pem', '--port', '18443', '--service', service], {
        PATH: `${fakes}:${process.env.PATH}`,
        GORI_REGISTRY: path.join(dir, 'state', 'registry.json'),
        ...env,
      });

    it('installs, enables and starts the unit with sudo', async () => {
      fs.rmSync(log, { force: true });
      const { code, stdout, stderr } = await install();
      assert.equal(code, 0, stderr);
      assert.match(stdout, new RegExp(`Installed and started ${service} \\(enabled at boot\\)`));
      const target = `/etc/systemd/system/${service}.service`;
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.replace(/\/tmp\S+/, '<tmp>')), [
        `sudo install -m 0644 -o root -g root <tmp> ${target}`,
        'sudo systemctl daemon-reload',
        `sudo systemctl enable ${service}`,
        `sudo systemctl restart ${service}`,
        `systemctl is-active ${service}`,
      ]);
      const unit = fs.readFileSync(captured, 'utf8');
      assert.ok(unit.startsWith(MARKER));
      assert.ok(execWords(unit).includes('18443'));
      assert.ok(fs.statSync(path.join(dir, 'state')).isDirectory(), 'creates the registry directory');
    });

    it("shows the log and fails when the server doesn't start", async () => {
      fs.rmSync(log, { force: true });
      const { code, stderr } = await install({ FAKE_STATE: 'activating' });
      assert.equal(code, 1);
      assert.match(stderr, new RegExp(`the ${service} service didn't start \\(activating\\)`));
      assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`sudo journalctl -u ${service} -n 20`));
    });

    it("won't remove a unit that isn't there", async () => {
      const { code, stderr } = await gori(['service', 'uninstall', '--service', service], { PATH: `${fakes}:${process.env.PATH}` });
      assert.equal(code, 1);
      assert.match(stderr, /doesn't exist/);
    });
  });
});
