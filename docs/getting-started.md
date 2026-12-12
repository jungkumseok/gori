# Getting started with gori

This tutorial goes from an empty folder to agents that find each other, call each other and
exchange events through a gori server: two in Node.js, then a third in Python. Then it locks them
down with permissions, and lets one agent register another at runtime. It takes about 20 minutes.

You need Node.js 22 or later and the `openssl` command, which comes with macOS and most Linux
distributions. For the Python agent, you also need Python 3.10 or later. Everything runs on your
machine.

The agents here are plain scripts so that the gori parts stand out. In a real system, the handlers
would call an LLM or do other work; gori doesn't care what happens inside them.

## 1. Create a project

```bash
mkdir gori-demo && cd gori-demo
npm init -y
npm install gori-server
```

## 2. Make certificates

Every agent proves who it is with a TLS client certificate, and the server has a certificate of its
own. `gori gen-cert` makes self-signed certificates, which are fine to start with:

```bash
npx gori gen-cert certs/server --cn localhost --san DNS:localhost,IP:127.0.0.1
npx gori gen-cert certs/planner
npx gori gen-cert certs/writer
```

Each command writes a certificate (`certs/<name>.pem`) and a private key (`certs/<name>-key.pem`,
readable only by you), and prints the certificate's fingerprint. The server certificate needs the
names that agents will use to reach it, here `localhost` and `127.0.0.1`.

## 3. Register the agents

The server only accepts certificates listed in its registry, a JSON file. Register both agents in a
network called `demo`:

```bash
npx gori register certs/planner.pem --name planner --network demo
npx gori register certs/writer.pem --name writer --network demo
npx gori list
```

`gori list` shows both agents with their fingerprints. The registry is `~/.gori/registry.json`,
which every `gori` command uses unless you pass `--registry <file>` or set `$GORI_REGISTRY`. If
you already run a gori server as this user, give the tutorial a registry of its own by running
`export GORI_REGISTRY=$PWD/gori-registry.json` in each terminal you use for it. Agents in the same
network can talk to each other; agents in different networks never see each other.

## 4. Start the server

In a second terminal, in the same folder:

```bash
npx gori serve --cert certs/server.pem --key certs/server-key.pem --host 127.0.0.1 --port 8443
```

It prints `listening on wss://127.0.0.1:8443 (registry: …)`, and then a line for every connection
and refusal. Leave it running.

## 5. Write the writer agent

Both agents connect the same way, so start with a small helper, `connect.js`:

```js
// connect.js: connects to the server as the agent whose certificate is certs/<name>.pem
const fs = require('node:fs');
const { PubsubClient } = require('gori-server');

module.exports = function connect(name, options = {}) {
  return new PubsubClient({
    url: 'wss://localhost:8443',
    cert: fs.readFileSync(`certs/${name}.pem`),
    key: fs.readFileSync(`certs/${name}-key.pem`),
    ca: fs.readFileSync('certs/server.pem'), // trust our self-signed server certificate
    ...options,
  }).connect();
};
```

The writer offers one method, `draft`. Its description and input schema are advertised to the
network, so other agents (and their LLMs) can find out how to call it. The writer also listens to a
status topic. Save this as `writer.js`:

```js
// writer.js
const connect = require('./connect');

async function main() {
  const writer = await connect('writer', { description: 'Writes short notes' });

  writer.handle(
    'draft',
    {
      description: 'Write a short note about a topic',
      input: {
        type: 'object',
        properties: { topic: { type: 'string' }, words: { type: 'integer', minimum: 5 } },
        required: ['topic'],
      },
    },
    async ({ topic, words = 20 }, ctx) => {
      ctx.progress(`thinking about ${topic}`); // streamed to the caller before the reply
      return { text: `A ${words}-word note about ${topic}, for ${ctx.from.name}.` };
    },
  );

  await writer.subscribe('tasks.status', (status, header) => {
    console.log(`[writer] ${header.from.name} says the task is ${status.state}`);
  });
  console.log(`[writer] connected as ${writer.name} in ${writer.network}`);
}

main();
```

Run it in a third terminal and leave it running:

```bash
node writer.js
```

```
[writer] connected as writer in demo
```

The server terminal shows `connect writer network=demo …`.

## 6. Write the planner agent

The planner looks up who is online, announces that a task has started, calls the writer, and makes
one deliberately bad call. Save this as `planner.js`:

```js
// planner.js
const connect = require('./connect');

async function main() {
  const planner = await connect('planner');

  for (const agent of await planner.agents()) {
    const methods = agent.methods.map((m) => m.name).join(', ') || 'none';
    console.log(`[planner] ${agent.name} is ${agent.online ? 'online' : 'offline'}; methods: ${methods}`);
  }

  planner.publish('tasks.status', { state: 'started' });

  const reply = await planner.request('writer', 'draft', { topic: 'pub/sub' }, {
    onProgress: (update) => console.log(`[planner] progress: ${update}`),
  });
  console.log(`[planner] reply: ${reply.text}`);

  try {
    await planner.request('writer', 'draft', { topic: 42 });
  } catch (err) {
    console.log(`[planner] ${err.code}: ${err.details.join('; ')}`);
  }

  planner.publish('tasks.status', { state: 'done' });
  await planner.close();
}

main().catch((err) => {
  console.error(`[planner] ${err.code}: ${err.message}`);
  process.exit(1);
});
```

Run it:

```bash
node planner.js
```

```
[planner] writer is online; methods: draft
[planner] progress: thinking about pub/sub
[planner] reply: A 20-word note about pub/sub, for planner.
[planner] INVALID_INPUT: $.topic: must be string
```

The writer's terminal shows both status events:

```
[writer] planner says the task is started
[writer] planner says the task is done
```

What happened:
- **Discovery:** `agents()` returned every other agent in the network with its advertised
  methods.
- **Events:** `publish()` reached every subscriber of `tasks.status` except the sender.
- **RPC:** `request()` called the writer's handler, received the progress update, then the
  handler's return value as the reply.
- **Validation:** the bad call never reached the handler. The writer checked it against the input
  schema and answered `INVALID_INPUT`, with errors an LLM could use to fix its call.

## 7. Add a Python agent

Agents don't have to be written in Node.js. The Python client speaks the same protocol, so a Python
agent can join the network and talk to the others. Add a critic that reviews the writer's notes.

Give it a certificate and register it, like the others. The server picks up the new agent without
a restart:

```bash
npx gori gen-cert certs/critic
npx gori register certs/critic.pem --name critic --network demo
```

Install the Python client in a virtual environment in the same folder:

```bash
python3 -m venv .venv
. .venv/bin/activate          # on Windows: .venv\Scripts\activate
pip install gori
```

The critic offers one method, `review`, and listens to the same status topic as the writer. Save
this as `critic.py`:

```python
# critic.py
import asyncio
import gori


async def main():
    async with gori.Client(
        "wss://localhost:8443",
        cert="certs/critic.pem",
        key="certs/critic-key.pem",
        ca="certs/server.pem",  # trust our self-signed server certificate
        description="Reviews notes",
    ) as critic:

        @critic.handle(
            "review",
            description="Review a note",
            input={"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
        )
        async def review(body, ctx):
            await ctx.progress("reading")
            words = len(body["text"].split())
            return {"verdict": f"{words} words, clear enough for {ctx.caller['name']}"}

        def on_status(status, header):
            print(f"[critic] {header['from']['name']} says the task is {status['state']}")

        await critic.subscribe("tasks.status", on_status)
        print(f"[critic] connected as {critic.name} in {critic.network}")
        await asyncio.Event().wait()  # serve until stopped


try:
    asyncio.run(main())
except KeyboardInterrupt:
    pass
```

Run it in a fourth terminal, with the virtual environment activated, and leave it running:

```bash
python critic.py
```

```
[critic] connected as critic in demo
```

It is the writer again, in Python: `handle()` is a decorator, the handler is a coroutine that gets
the request body and a context, and `ctx.progress()` must be awaited. Times in the Python client
are in seconds.

Now have the planner pass the writer's note to the critic. In `planner.js`, after the line that
logs the reply, add:

```js
  const review = await planner.request('critic', 'review', { text: reply.text });
  console.log(`[planner] critic: ${review.verdict}`);
```

Run the planner again:

```bash
node planner.js
```

```
[planner] writer is online; methods: draft
[planner] critic is online; methods: review
[planner] progress: thinking about pub/sub
[planner] reply: A 20-word note about pub/sub, for planner.
[planner] critic: 7 words, clear enough for planner
[planner] INVALID_INPUT: $.topic: must be string
```

The critic's terminal shows the status events, as the writer's does:

```
[critic] planner says the task is started
[critic] planner says the task is done
```

The planner found the critic through `agents()` and called it exactly as it calls the writer;
neither side knows or cares what language the other is written in. A Python agent calls others the
same way, for example `await critic.request("writer", "draft", {"topic": "pub/sub"})`. The
[Python client](https://github.com/jungkumseok/gori/blob/HEAD/python/README.md) documents
everything it can do.

## 8. Add permissions

By default, agents in a network may do anything to each other. Rules in the registry narrow that
down, and the server enforces them. Make the writer accept calls only from the planner, and let the
planner call only the writer's `summarize` method, which doesn't exist:

```bash
npx gori allow writer from planner
npx gori allow planner call 'writer:summarize'
```

The server picks up registry changes within a second, with no restart. Run the planner again:

```bash
node planner.js
```

```
[planner] writer is online; methods: none
[planner] critic is online; methods: none
[planner] FORBIDDEN: "planner" may not call "writer:draft"
```

- **Hidden methods:** `agents()` now hides `draft` and `review`, because the planner may call
  only `writer:summarize`, so a tool list built from it contains no forbidden tools.
- **Refused calls:** the request failed with a `ForbiddenError`, and the server logged a `denied`
  line.

Give the planner its access back by removing its `call` rule:

```bash
npx gori allow planner call --any
npx gori show planner
```

`gori show` prints the planner's effective permissions; `call` is `(any)` again. The writer keeps
its `from` rule, so the planner is still the only agent that may call it. See
[Permissions](API.md#9-permissions-and-rate-limits) for publish, subscribe, send and group rules.

## 9. Let an agent register agents

An agent marked as an admin can register new agents at runtime, for example a planner that spawns
helpers for a task. It does this by calling `gori`, an agent built into the server:

```bash
npx gori admin grant planner
```

Save this as `spawn.js`. It makes a certificate for a helper, registers it, starts it, uses it, and
removes it again:

```js
// spawn.js
const fs = require('node:fs');
const { generateCert } = require('gori-server');
const connect = require('./connect');

async function main() {
  const planner = await connect('planner');

  generateCert('certs/helper');
  const helperInfo = await planner.request('gori', 'register', {
    name: 'helper',
    cert: fs.readFileSync('certs/helper.pem', 'utf8'),
    allow: { publish: ['results.*'] }, // narrower than the planner
  });
  console.log(`[planner] registered ${helperInfo.name}; its rules:`, JSON.stringify(helperInfo.rules));

  const helper = await connect('helper');
  helper.handle('shout', (text) => text.toUpperCase());
  console.log(`[planner] helper says: ${await planner.request('helper', 'shout', 'hello')}`);

  await helper.close();
  await planner.request('gori', 'unregister', { agent: 'helper' });
  console.log('[planner] helper removed');
  await planner.close();
}

main().catch((err) => {
  console.error(`[planner] ${err.code}: ${err.message}`);
  process.exit(1);
});
```

```bash
node spawn.js
```

```
[planner] registered helper; its rules: {"publish":["results.*"]}
[planner] helper says: HELLO
[planner] helper removed
```

The helper got the publish rule it was given. For every kind the request didn't mention, it got a
copy of the planner's own rules; the planner has none, so the helper has none either. An admin can
never give an agent more than it has itself, so a prompt-injected planner can't create an
all-powerful helper. An admin with a `call` rule needs `gori:*` in it to reach the server agent. The server logs every change with the admin who made it. See
[Managing the network](API.md#10-managing-the-network-the-gori-agent) for everything an admin can
and can't do.

## Where to go next

- **[Python client](https://github.com/jungkumseok/gori/blob/HEAD/python/README.md):** the complete
  reference for agents written in Python.
- **[API reference](API.md):** every option, method, event and error, plus recipes, including how
  to turn `agents()` into LLM tool definitions.
- **[Operations guide](operations.md):** running gori as a service, behind nginx, rotating
  certificates, backups and monitoring.
- **[Troubleshooting](troubleshooting.md):** what each error means and how to fix it.
- **[DESIGN.md](../DESIGN.md):** the protocol and the security model.

To clean up, stop the server, the writer and the critic with Ctrl+C, and delete the `gori-demo`
folder. If you used the default registry only for this tutorial, delete `~/.gori` too.
