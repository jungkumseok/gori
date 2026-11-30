'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { fingerprintFromPem } = require('./protocol');

/**
 * Generates a self-signed EC P-256 certificate with the `openssl` binary.
 * Writes `<prefix>.pem` and `<prefix>-key.pem` and returns their paths and the cert fingerprint.
 *
 * `subjectAltNames` uses openssl syntax, e.g. ['DNS:localhost', 'IP:127.0.0.1'].
 * Server certs need them for hostname verification; client certs do not.
 */
function generateCert(prefix, { commonName = path.basename(prefix), subjectAltNames = [], days = 365 } = {}) {
  // "/", "+" and "\" would let the name add fields to the certificate's subject.
  if (typeof commonName !== 'string' || !/^[^/+\\\x00-\x1f]{1,64}$/.test(commonName)) {
    throw new TypeError('commonName must be 1-64 characters, without "/", "+", "\\" or control characters');
  }
  if (!Number.isInteger(days) || days <= 0) throw new TypeError('days must be a positive integer');
  const certPath = `${prefix}.pem`;
  const keyPath = `${prefix}-key.pem`;
  fs.mkdirSync(path.dirname(path.resolve(certPath)), { recursive: true });
  // Create the key file with owner-only permissions first, so the key is never readable by others.
  fs.closeSync(fs.openSync(keyPath, 'w', 0o600));
  fs.chmodSync(keyPath, 0o600);
  const args = [
    'req', '-x509', '-nodes',
    '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-days', String(days),
    '-subj', `/CN=${commonName}`,
    '-keyout', keyPath,
    '-out', certPath,
  ];
  if (subjectAltNames.length > 0) args.push('-addext', `subjectAltName=${subjectAltNames.join(',')}`);
  execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  return { certPath, keyPath, fingerprint: fingerprintFromPem(fs.readFileSync(certPath)) };
}

module.exports = { generateCert };
