'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocket } = require('ws');
const { PROTOCOL_VERSION } = require('../src');
const { startFixture } = require('./helpers');

describe('package', () => {
  it('exposes every export to ESM named imports', () => {
    const cjs = Object.keys(require('gori-server')).sort();
    const esm = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "import * as gori from 'gori-server'; console.log(JSON.stringify(Object.keys(gori)))"],
      { cwd: path.join(__dirname, '..') },
    );
    // Node.js 23 and later also expose the whole CommonJS module as "module.exports".
    const named = JSON.parse(esm).filter((name) => name !== 'default' && name !== 'module.exports');
    assert.deepEqual(named.sort(), cjs);
    assert.ok(cjs.includes('ForbiddenError') && cjs.includes('CloseCode'));
  });

  it("doesn't export internals", () => {
    assert.equal(require('gori-server').errorFromFrame, undefined);
    assert.throws(() => require('gori-server/src/server'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  });
});

describe('protocol version', () => {
  let fx;
  before(async () => {
    fx = await startFixture();
  });
  after(() => fx.stop());

  /** Opens a raw WebSocket as alice; resolves with the welcome frame, or the HTTP refusal. */
  function open(query) {
    return new Promise((resolve) => {
      const ws = new WebSocket(`wss://localhost:${fx.port}/${query}`, {
        cert: fs.readFileSync(fx.certs.alice.certPath),
        key: fs.readFileSync(fx.certs.alice.keyPath),
        ca: fs.readFileSync(fx.serverCert.certPath),
      });
      ws.on('message', (data) => {
        resolve({ welcome: JSON.parse(data.toString()) });
        ws.close();
      });
      ws.on('unexpected-response', (_req, res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(text) }));
      });
    });
  }

  it('confirms the version in the welcome frame', async () => {
    assert.equal((await open(`?v=${PROTOCOL_VERSION}`)).welcome.protocol, PROTOCOL_VERSION);
    assert.equal((await open('')).welcome.type, 'welcome'); // clients from before versioning
  });

  it('refuses versions it does not speak', async () => {
    const refusal = await open('?v=2');
    assert.equal(refusal.status, 400);
    assert.equal(refusal.code, 'UNSUPPORTED_PROTOCOL');
  });
});
