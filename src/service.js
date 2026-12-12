'use strict';

/**
 * `gori service`: installs the server as a systemd system service that runs as the user who
 * installs it, so it starts at boot without anyone logging in. Run it as a normal user; it calls
 * sudo for the steps that need root.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const UNIT_DIR = '/etc/systemd/system';
const MARKER = '# Installed by "gori service install". Run it again to change the options.';
const SERVICE_NAME = /^[A-Za-z0-9_-]+$/;

/** Quotes one word of an ExecStart= line, where systemd expands % specifiers and $ variables. */
function execWord(value) {
  return `"${escapeQuoted(value).replace(/\$/g, '$$$$')}"`;
}

/** Quotes a value for settings that expand % specifiers but not $ variables. */
function quoted(value) {
  return `"${escapeQuoted(value)}"`;
}

function escapeQuoted(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
}

/**
 * The unit file text.
 * @param {{ user: string, node: string, script: string, serveArgs: string[], registry: string, port: number,
 *   files?: string[] }} options `files`: every file the server reads, to decide whether /tmp may be private.
 */
function renderUnit({ user, node, script, serveArgs, registry, port, files = [] }) {
  const inTmp = [registry, node, script, ...files].some((file) => /^\/(var\/)?tmp\//.test(file));
  const lines = [
    MARKER,
    '[Unit]',
    'Description=gori agent message hub',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${user}`,
    `Environment=${quoted(`GORI_REGISTRY=${registry}`)}`,
    `ExecStart=${[node, script, 'serve', ...serveArgs].map(execWord).join(' ')}`,
    'ExecReload=/bin/kill -HUP $MAINPID',
    'Restart=on-failure',
    'RestartSec=2',
    // The registry's directory must be writable: the temp file and the lock file live next to it.
    `ReadWritePaths=${quoted(path.dirname(registry))}`,
    'ProtectSystem=strict',
    'NoNewPrivileges=true',
    'ProtectKernelTunables=true',
    'ProtectKernelModules=true',
    'ProtectControlGroups=true',
    'RestrictSUIDSGID=true',
    'LockPersonality=true',
  ];
  // A private /tmp would hide files kept there.
  if (!inTmp) lines.push('PrivateTmp=true');
  if (port < 1024) lines.push('AmbientCapabilities=CAP_NET_BIND_SERVICE');
  lines.push('', '[Install]', 'WantedBy=multi-user.target', '');
  return lines.join('\n');
}

function unitPath(service) {
  if (!SERVICE_NAME.test(service)) throw new Error(`invalid service name "${service}": use letters, digits, "-" and "_"`);
  return path.join(UNIT_DIR, `${service}.service`);
}

function checkPlatform() {
  if (process.platform !== 'linux' || !fs.existsSync('/run/systemd/system')) {
    throw new Error('gori service needs Linux with systemd');
  }
}

/** Runs a command with the terminal attached, so sudo can ask for a password. */
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw new Error(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`"${[command, ...args].join(' ')}" failed`);
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Installs (or reinstalls) the unit, enables it at boot and (re)starts it.
 * @param {{ service: string, unit: string, registry: string, force?: boolean, log?: (line: string) => void }} options
 */
function install({ service, unit, registry, force = false, log = console.log }) {
  checkPlatform();
  if (process.getuid() === 0) {
    throw new Error('run "gori service install" as the user the server should run as, not as root; it uses sudo where needed');
  }
  const target = unitPath(service);
  const existing = readIfExists(target);
  if (existing !== null && !existing.startsWith(MARKER) && !force) {
    throw new Error(`${target} exists and wasn't installed by gori; pass --force to replace it`);
  }
  fs.mkdirSync(path.dirname(registry), { recursive: true, mode: 0o700 });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-service-'));
  try {
    const file = path.join(tmp, `${service}.service`);
    fs.writeFileSync(file, unit);
    run('sudo', ['install', '-m', '0644', '-o', 'root', '-g', 'root', file, target]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  run('sudo', ['systemctl', 'daemon-reload']);
  run('sudo', ['systemctl', 'enable', service]);
  run('sudo', ['systemctl', 'restart', service]);

  // A server that can't start (port taken, unreadable file) exits at once; give it a moment.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  const state = spawnSync('systemctl', ['is-active', service], { encoding: 'utf8' }).stdout?.trim();
  if (state !== 'active') {
    spawnSync('sudo', ['journalctl', '-u', service, '-n', '20', '--no-pager', '-o', 'cat'], { stdio: 'inherit' });
    throw new Error(`the ${service} service didn't start (${state || 'unknown state'}); see the log above`);
  }
  log(`Installed and started ${service} (enabled at boot).`);
  log(`  Unit:      ${target}`);
  log(`  Registry:  ${registry}`);
  log(`  Logs:      journalctl -u ${service} -f`);
}

/** Stops, disables and removes the unit. The registry and certificates are kept. */
function uninstall({ service, force = false, log = console.log }) {
  checkPlatform();
  const target = unitPath(service);
  const existing = readIfExists(target);
  if (existing === null) throw new Error(`${target} doesn't exist`);
  if (!existing.startsWith(MARKER) && !force) {
    throw new Error(`${target} wasn't installed by gori; pass --force to remove it anyway`);
  }
  run('sudo', ['systemctl', 'disable', '--now', service]);
  run('sudo', ['rm', '-f', target]);
  run('sudo', ['systemctl', 'daemon-reload']);
  log(`Removed ${service}. The registry and certificates were kept.`);
}

function status({ service }) {
  checkPlatform();
  unitPath(service);
  spawnSync('systemctl', ['status', service, '--no-pager'], { stdio: 'inherit' });
  process.stdout.write('\n');
  spawnSync('sudo', ['journalctl', '-u', service, '-n', '20', '--no-pager', '-o', 'cat'], { stdio: 'inherit' });
}

module.exports = { renderUnit, install, uninstall, status, unitPath, MARKER };
