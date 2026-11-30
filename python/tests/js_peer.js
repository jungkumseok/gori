// A Node.js agent for the interop tests: node js_peer.js <url> <cert dir> <name>
// Uses the JavaScript client from this repository, and prints "ready" once connected.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PubsubClient } = require(path.join(__dirname, '..', '..', 'src'));

const [url, dir, name] = process.argv.slice(2);

async function main() {
  const client = new PubsubClient({
    url,
    cert: fs.readFileSync(path.join(dir, `${name}.pem`)),
    key: fs.readFileSync(path.join(dir, `${name}-key.pem`)),
    ca: fs.readFileSync(path.join(dir, 'server.pem')),
    description: 'JavaScript peer',
  });
  client.on('error', (err) => console.error(`peer error: ${err.message}`));

  client.handle('shout', { description: 'Upper-cases text', input: { type: 'string', minLength: 1 } }, async (text, ctx) => {
    ctx.progress('shouting');
    return text.toUpperCase();
  });
  // Calls back into a Python agent, from inside a handler, so the trace and deadline carry over.
  client.handle('relay', async ({ target, value }, ctx) => {
    const reply = await client.request(target, 'double', value);
    return { reply, deadline: ctx.deadline !== undefined };
  });
  client.handle('fail', async () => {
    const err = new Error('it broke');
    err.code = 'JS_FAILURE';
    err.details = { at: 'js' };
    throw err;
  });
  client.handle('wait', async (_, ctx) => {
    await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
    await client.publish('js.cancelled', ctx.signal.reason.code);
  });
  await client.connect();
  await client.subscribe('py.events', (body, header) => client.publish('js.events', { body, from: header.from.name }));
  await client.subscribe(client.inbox, (body, header) => client.send(header.from.id, { echo: body }));
  console.log('ready');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
