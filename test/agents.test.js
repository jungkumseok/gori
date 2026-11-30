'use strict';

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { RemoteError, TimeoutError } = require('../src');
const { startFixture, waitFor, sleep } = require('./helpers');

let fx;
before(async () => {
  fx = await startFixture();
});
after(() => fx.stop());
afterEach(() => fx.closeClients());

const DRAFT_SPEC = {
  description: 'Write a short note about a topic',
  input: {
    type: 'object',
    properties: { topic: { type: 'string', minLength: 1 }, words: { type: 'integer', minimum: 1 } },
    required: ['topic'],
    additionalProperties: false,
  },
  output: { type: 'object', properties: { text: { type: 'string' } } },
};

/** Collects presence events about one agent. */
function presenceOf(client, name) {
  const changes = [];
  client.on('presence', ({ change, agent }) => {
    if (agent.name === name) changes.push({ change, methods: agent.methods.map((m) => m.name) });
  });
  return changes;
}

describe('discovery', () => {
  it('lists the agents in the network with their advertised methods', async () => {
    const alice = await fx.connect('alice');
    const dave = fx.client('dave', { description: 'Writes things' });
    dave.handle('draft', DRAFT_SPEC, () => ({ text: '' }));
    dave.handle('ping', () => 'pong');
    await dave.connect();
    await fx.connect('carol'); // other network

    await sleep(50); // let the advertisement reach the server
    const agents = await alice.agents();
    const byName = Object.fromEntries(agents.map((a) => [a.name, a]));
    assert.deepEqual(Object.keys(byName).sort(), ['bob', 'dave']); // not alice herself, not carol
    assert.equal(byName.bob.online, false);
    assert.deepEqual(byName.bob.methods, []);
    assert.equal(byName.dave.online, true);
    assert.equal(byName.dave.id, dave.id);
    assert.equal(byName.dave.description, 'Writes things');
    assert.deepEqual(byName.dave.methods, [
      { name: 'draft', ...DRAFT_SPEC },
      { name: 'ping' },
    ]);
  });

  it('announces online, update and offline', async () => {
    const alice = await fx.connect('alice');
    const changes = presenceOf(alice, 'dave');
    const dave = await fx.connect('dave');
    const remove = dave.handle('ping', () => 'pong');
    await waitFor(() => changes.length === 2);
    remove();
    await waitFor(() => changes.length === 3);
    await dave.close();
    await waitFor(() => changes.length === 4);
    assert.deepEqual(changes, [
      { change: 'online', methods: [] },
      { change: 'update', methods: ['ping'] },
      { change: 'update', methods: [] },
      { change: 'offline', methods: [] },
    ]);
  });

  it('re-advertises after reconnecting', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('ping', () => 'pong');
    const reconnected = once(dave, 'connect');
    for (const conn of fx.server._conns) if (conn.id === dave.id) conn.ws.terminate();
    await reconnected;
    await sleep(50); // let the advertisement reach the server
    const entry = (await alice.agents()).find((a) => a.name === 'dave');
    assert.deepEqual(entry.methods, [{ name: 'ping' }]);
  });

  it('rejects malformed specs locally', async () => {
    const dave = fx.client('dave');
    assert.throws(() => dave.handle('m', { input: 42 }, () => {}), TypeError);
    assert.throws(() => dave.handle('m', { description: 7 }, () => {}), TypeError);
  });
});

describe('input validation', () => {
  it('rejects bodies that do not match the input schema', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let calls = 0;
    dave.handle('draft', DRAFT_SPEC, ({ topic }) => {
      calls++;
      return { text: `about ${topic}` };
    });
    await assert.rejects(alice.request('dave', 'draft', { topic: 3, extra: true }), (err) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'INVALID_INPUT');
      assert.deepEqual(err.details, ['$.topic: must be string', '$: unexpected property "extra"']);
      return true;
    });
    assert.equal(calls, 0);
    assert.deepEqual(await alice.request('dave', 'draft', { topic: 'x' }), { text: 'about x' });
  });

  it('uses a custom validator', async () => {
    const alice = await fx.connect('alice');
    const seen = [];
    const dave = await fx.connect('dave', {
      validator: (schema) => (value) => {
        seen.push(schema);
        return value === 'ok' ? null : ['nope'];
      },
    });
    dave.handle('m', { input: { custom: true } }, () => 'done');
    assert.equal(await alice.request('dave', 'm', 'ok'), 'done');
    await assert.rejects(alice.request('dave', 'm', 'bad'), { code: 'INVALID_INPUT', details: ['nope'] });
    assert.deepEqual(seen[0], { custom: true });
  });
});

describe('progress and streaming', () => {
  it('delivers progress updates before the reply', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('count', async (n, ctx) => {
      for (let i = 1; i <= n; i++) ctx.progress({ i });
      return 'done';
    });
    const updates = [];
    const result = await alice.request('dave', 'count', 3, { onProgress: (chunk, header) => updates.push([chunk.i, header.kind]) });
    assert.equal(result, 'done');
    assert.deepEqual(updates, [[1, 'progress'], [2, 'progress'], [3, 'progress']]);
  });

  it('streams chunks and then the result', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('tokens', async (text, ctx) => {
      for (const word of text.split(' ')) {
        ctx.progress(word);
        await sleep(5);
      }
      return { words: text.split(' ').length };
    });
    const call = alice.stream('dave', 'tokens', 'the quick brown fox');
    const chunks = [];
    for await (const chunk of call) chunks.push(chunk);
    assert.deepEqual(chunks, ['the', 'quick', 'brown', 'fox']);
    assert.deepEqual(await call.result, { words: 4 });
  });

  it('yields received chunks, then throws the error', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    dave.handle('flaky', async (_body, ctx) => {
      ctx.progress('one');
      throw new Error('model overloaded');
    });
    const call = alice.stream('dave', 'flaky');
    const chunks = [];
    await assert.rejects(async () => {
      for await (const chunk of call) chunks.push(chunk);
    }, /model overloaded/);
    assert.deepEqual(chunks, ['one']);
    await assert.rejects(call.result, RemoteError);
  });
});

describe('cancellation and deadlines', () => {
  /** Registers a handler that waits until it is cancelled and records why. */
  function waitForCancel(client) {
    const state = { started: false, reason: null, deadline: undefined };
    client.handle('wait', async (_body, ctx) => {
      state.started = true;
      state.deadline = ctx.deadline;
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
      state.reason = ctx.signal.reason;
      return 'too late';
    });
    return state;
  }

  it('cancels the handler when the caller aborts', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const state = waitForCancel(dave);
    const controller = new AbortController();
    const pending = alice.request('dave', 'wait', null, { signal: controller.signal });
    await waitFor(() => state.started);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await waitFor(() => state.reason);
    assert.equal(state.reason.code, 'CANCELLED');
  });

  it('passes the deadline and cancels the handler on timeout', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const state = waitForCancel(dave);
    const before = Date.now();
    await assert.rejects(alice.request('dave', 'wait', null, { timeout: 100 }), TimeoutError);
    assert.ok(state.deadline >= before + 100 && state.deadline <= Date.now() + 100);
    await waitFor(() => state.reason);
    assert.ok(['CANCELLED', 'TIMEOUT'].includes(state.reason.code));
  });

  it('cancels the handler when the consumer leaves a stream early', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    let reason = null;
    dave.handle('forever', async (_body, ctx) => {
      while (!ctx.signal.aborted) {
        ctx.progress('tick');
        await sleep(10);
      }
      reason = ctx.signal.reason;
    });
    const call = alice.stream('dave', 'forever');
    for await (const chunk of call) {
      assert.equal(chunk, 'tick');
      break;
    }
    await assert.rejects(call.result, { code: 'CANCELLED' });
    await waitFor(() => reason);
    assert.equal(reason.code, 'CANCELLED');
  });

  it('cancels in-flight requests when the caller closes', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const state = waitForCancel(dave);
    const pending = alice.request('dave', 'wait');
    await waitFor(() => state.started);
    await alice.close();
    await assert.rejects(pending, { code: 'CONNECTION_CLOSED' });
    await waitFor(() => state.reason);
    assert.equal(state.reason.code, 'CANCELLED');
  });

  it('ignores cancels from agents other than the caller', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const bob = await fx.connect('bob', { network: 'research' });
    let requestId;
    let aborted = false;
    dave.handle('slow', async (_body, ctx) => {
      requestId = ctx.header.id;
      await sleep(100);
      aborted = ctx.signal.aborted;
      return 'finished';
    });
    const pending = alice.request('dave', 'slow');
    await waitFor(() => requestId);
    bob._ws.send(JSON.stringify({ type: 'pub', header: { id: 'c1', kind: 'cancel', to: 'dave', requestId }, body: null }));
    assert.equal(await pending, 'finished');
    assert.equal(aborted, false);
  });

  it('drops the reply of a cancelled handler', async () => {
    const alice = await fx.connect('alice');
    const dave = await fx.connect('dave');
    const state = waitForCancel(dave);
    const sent = [];
    const original = dave._send.bind(dave);
    dave._send = (frame) => {
      if (frame.header?.kind === 'reply') sent.push(frame);
      return original(frame);
    };
    const controller = new AbortController();
    const pending = alice.request('dave', 'wait', null, { signal: controller.signal });
    await waitFor(() => state.started);
    controller.abort();
    await assert.rejects(pending);
    await waitFor(() => state.reason);
    await sleep(20);
    assert.deepEqual(sent, []);
  });
});
