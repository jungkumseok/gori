'use strict';

// Self-contained demo: generates certs, registers two agents, starts a server,
// then shows pub/sub, a direct message and an RPC call.
//
//   node examples/agents.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PubsubServer, PubsubClient, Registry, generateCert } = require('..');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gori-example-'));
  const serverCert = generateCert(path.join(dir, 'server'), {
    commonName: 'localhost',
    subjectAltNames: ['DNS:localhost', 'IP:127.0.0.1'],
  });
  const plannerCert = generateCert(path.join(dir, 'planner'));
  const writerCert = generateCert(path.join(dir, 'writer'));

  // Normally done offline with: gori register planner.pem --name planner --network demo
  const registry = new Registry(path.join(dir, 'registry.json'));
  registry.add({ fingerprint: plannerCert.fingerprint, name: 'planner', networks: ['demo'] });
  registry.add({ fingerprint: writerCert.fingerprint, name: 'writer', networks: ['demo'] });
  registry.save();

  const server = new PubsubServer({
    cert: fs.readFileSync(serverCert.certPath),
    key: fs.readFileSync(serverCert.keyPath),
    port: 0,
    registryPath: registry.file,
  });
  const { port } = await server.listen();

  const agent = (cert, description) =>
    new PubsubClient({
      url: `wss://localhost:${port}`,
      cert: fs.readFileSync(cert.certPath),
      key: fs.readFileSync(cert.keyPath),
      ca: fs.readFileSync(serverCert.certPath),
      description,
    }).connect();

  const planner = await agent(plannerCert, 'Breaks goals into tasks');
  const writer = await agent(writerCert, 'Writes short notes');

  // RPC: the writer exposes a described method that streams its output word by word.
  writer.handle(
    'draft',
    {
      description: 'Write a short note about a topic',
      input: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
    },
    async ({ topic }, ctx) => {
      const words = `A short note about ${topic}.`.split(' ');
      for (const word of words) {
        if (ctx.signal.aborted) return null; // the caller gave up
        ctx.progress(word);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { text: words.join(' ') };
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Discovery: what can the other agents in this network do?
  for (const { name, online, description, methods } of await planner.agents()) {
    console.log(`${name} (${online ? 'online' : 'offline'}): ${description}`);
    for (const method of methods) console.log(`  ${method.name}: ${method.description}`);
  }

  // Streaming request: print the progress chunks, then the final reply.
  const call = planner.stream('writer', 'draft', { topic: 'pub/sub' }, { timeout: 5_000 });
  for await (const word of call) process.stdout.write(`${word} `);
  console.log('\nplanner got draft:', (await call.result).text);

  // Pub/sub.
  await planner.subscribe('status', (body) => console.log('planner saw status:', body));
  writer.publish('status', { state: 'idle' });

  // Direct message to an inbox.
  await writer.subscribe(writer.inbox, (body, header) => console.log(`writer inbox from ${header.from.name}:`, body));
  await planner.send('writer', { note: 'thanks!' });

  await new Promise((resolve) => setTimeout(resolve, 100));
  await Promise.all([planner.close(), writer.close()]);
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
