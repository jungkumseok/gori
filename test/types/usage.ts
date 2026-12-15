// Compiled by `npm run typecheck` (never run): checks that index.d.ts describes the API as used.
import {
  AgentInfo,
  CloseCode,
  ForbiddenError,
  LimitError,
  PROTOCOL_VERSION,
  PubsubClient,
  PubsubServer,
  PubsubServerOptions,
  Registry,
  RemoteError,
  RenameEffect,
} from '../..';

export async function client(c: PubsubClient) {
  c.handle('draft', { description: 'x', input: { type: 'object' } }, async (body: { topic: string }, ctx) => {
    ctx.progress(body.topic);
    if (ctx.signal.aborted) return null;
    return { text: ctx.from.name };
  });
  const agents: AgentInfo[] = await c.agents();
  agents.map((agent) => agent.methods.map((m) => m.name));
  const call = c.stream<{ text: string }, string>('writer', 'draft', {});
  for await (const chunk of call) chunk.toUpperCase();
  (await call.result).text;
  c.on('presence', ({ change, agent }) => agent.methods.map((m) => m.name + change));
  try {
    await c.request('writer', 'm', 1, { timeout: 5, onProgress: (x) => x });
  } catch (e) {
    if (e instanceof RemoteError) e.details;
  }
  // @ts-expect-error the handler must be a function
  c.handle('bad', {}, 'not a function');
}

export function server(s: PubsubServer, r: Registry) {
  s.on('denied', ({ code, name }) => code + name);
  s.on('connect', ({ certExpiresAt }) => certExpiresAt.toFixed());
  s.on('webSetup', ({ url }) => url.toUpperCase());
  s.on('web', ({ type, address }) => `${type} ${address}`);
  s.on('registryChange', ({ by, network, method, agents }) => [by.name, network, method, ...agents]);
  const options: PubsubServerOptions = {
    cert: '',
    key: '',
    maxHops: 4,
    rateLimit: false,
    maxSubscriptions: 10,
    maxOpenRequests: 5,
    maxBufferedBytes: 1 << 20,
    checkExpiry: false,
  };
  new PubsubServer(options);
  const e: Error = new ForbiddenError();
  if (e instanceof LimitError) e.code;
  const expired: 4001 = CloseCode.EXPIRED;
  const version: number = PROTOCOL_VERSION;
  return [expired, version];
}

export function registry(r: Registry) {
  r.allow('@workers', 'call', ['writer:*']);
  r.allow('a', 'send', null);
  r.setLimits('a', { rate: 1, burst: 2 });
  r.policy('x')?.rules.call?.join(',');
  r.add({ fingerprint: 'f', name: 'n', networks: ['a'], admin: true });
  const admin: true | undefined = r.get('f')?.admin;
  const removed: boolean = r.removeNetwork('x', 'n');
  r.addNetwork('x', 'n');
  r.setAdmin('x', true);
  r.rekey('x', 'f').fingerprint;
  r.rename('x', 'y').name;
  const effects: RenameEffect[] = r.renameEffects('x', 'y').stops;
  r.renameReferences('x', 'y').join();
  void effects;
  const count: number = r.update((reg) => reg.list().length);
  r.withLock(() => undefined, { timeout: 100 });
  const retired: string | undefined = r.retired('x')?.fingerprint;
  // @ts-expect-error unknown rule kind
  r.allow('a', 'publsh', ['x']);
  return [admin, removed, count, retired];
}
