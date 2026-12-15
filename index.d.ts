import { EventEmitter } from 'node:events';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type MessageKind = 'event' | 'request' | 'reply' | 'progress' | 'cancel';

/** Control-plane info. Stamped by the server; handlers normally only need the body. */
export interface MessageHeader {
  id: string;
  kind: MessageKind;
  /** The topic, or the recipient's inbox for direct messages, requests and replies. */
  topic: string;
  network: string;
  from: { id: string; name: string };
  timestamp: number;
  /** Recipient fingerprint, for direct messages, requests and replies. */
  to?: string;
  /** For requests, and for replies/progress/cancels of a request. */
  method?: string;
  /** For requests: the caller's timeout in ms. */
  timeout?: number;
  /** For replies, progress updates and cancels: the id of the request they belong to. */
  requestId?: string;
  /** For replies: set when the responder failed. */
  error?: true;
  /** For events and requests: the id of the message that started the chain. */
  traceId?: string;
  /** For events and requests sent while handling another message: that message's id. */
  parentId?: string;
  /** For events and requests: how many messages deep in the trace this one is (0 for a root). */
  hops?: number;
}

export type MessageHandler<T = any> = (body: T, header: MessageHeader) => void | Promise<void>;

export interface RequestContext {
  /** The caller. */
  from: { id: string; name: string };
  header: MessageHeader;
  /** Aborted when the caller cancels or times out; `signal.reason` says which. */
  signal: AbortSignal;
  /** Epoch ms after which the caller has stopped waiting, if it set a timeout. */
  deadline?: number;
  /** Sends a progress update (e.g. a partial result or status) to the caller. */
  progress(chunk: unknown): void;
}

export type RequestHandler<T = any, R = any> = (body: T, ctx: RequestContext) => R | Promise<R>;

/** A JSON Schema. The built-in validator supports a common subset; see `compileSchema`. */
export type JsonSchema = boolean | { [keyword: string]: unknown };

export interface MethodSpec {
  description?: string;
  input?: JsonSchema;
  output?: JsonSchema;
}

export interface MethodInfo extends MethodSpec {
  name: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  online: boolean;
  description?: string;
  /** Advertised methods; empty for offline agents. */
  methods: MethodInfo[];
}

export interface PresenceEvent {
  change: 'online' | 'offline' | 'update';
  agent: AgentInfo;
}

/** Compiles a schema into a function returning error messages, or null when the value is valid. */
export type Validator = (schema: JsonSchema) => (value: unknown) => string[] | null;

type Pem = string | Buffer;

export interface PubsubServerOptions {
  cert: Pem;
  key: Pem;
  /** Trusted CA(s) for client certs. Only checked with `requireCA`. */
  ca?: Pem | Pem[];
  /** Also require client certs to chain to `ca` (in addition to being registered). */
  requireCA?: boolean;
  port?: number;
  host?: string;
  /** Default: $GORI_REGISTRY or ~/.gori/registry.json */
  registryPath?: string;
  maxPayload?: number;
  heartbeatInterval?: number;
  registryPollInterval?: number;
  /** Events and requests deeper than this in a trace are dropped with HOP_LIMIT. Default 8. */
  maxHops?: number;
  /** Default per-agent limit for events and requests; registry `limits` override it. Default { rate: 50, burst: 100 }. */
  rateLimit?: RateLimit | false;
  /** Topics one connection may subscribe to, not counting its inbox. Default 1000. */
  maxSubscriptions?: number;
  /** Requests one agent may have waiting for a reply, per network. Default 1000. */
  maxOpenRequests?: number;
  /** A connection with more unsent data than this is dropped as a slow consumer. Default 16 MiB. */
  maxBufferedBytes?: number;
  /** Refuse client certificates outside their validity period, and close connections whose certificate expires. Default true. */
  checkExpiry?: boolean;
  /**
   * Expect a PROXY protocol header (version 1 or 2) in front of every connection, as sent by a
   * proxy such as nginx with `proxy_protocol on;`, and take the client's address from it.
   * Connections without a valid header are dropped. Default false.
   */
  proxyProtocol?: boolean;
  /** With `proxyProtocol`, how long a connection may take to send its header, in ms. Default 10000. */
  proxyHeaderTimeout?: number;
  /**
   * Also serve the web page on the same port, for an admin who signs in with a password and an
   * authenticator app. Default false.
   */
  web?: boolean;
  /** Where the web admin's web-*.json files are kept. Default: the registry's folder. */
  webDir?: string;
  /** How long a web sign-in lasts, in ms. Default 30 days. */
  webSessionTtl?: number;
}

export interface RateLimit {
  /** Messages per second. */
  rate: number;
  burst: number;
}

export declare class PubsubServer extends EventEmitter {
  constructor(options: PubsubServerOptions);
  readonly registry: Registry;
  listen(): Promise<{ address: string; family: string; port: number }>;
  address(): { address: string; family: string; port: number } | null;
  /** Re-reads the registry file and disconnects clients that are no longer authorized. */
  reloadRegistry(): void;
  close(): Promise<void>;

  on(event: 'listening', listener: (address: { address: string; port: number }) => void): this;
  /**
   * `certExpiresAt` is when the client's certificate expires, in epoch ms. `address` is the
   * client's IP address: from the PROXY protocol header with `proxyProtocol`, otherwise the peer's.
   */
  on(event: 'connect', listener: (info: { id: string; name: string; network: string; certExpiresAt: number; address: string }) => void): this;
  on(
    event: 'disconnect',
    listener: (info: { id: string; name: string; network: string; code: number; reason: string }) => void,
  ): this;
  on(event: 'registryReload', listener: () => void): this;
  /** An admin changed the registry through the server agent. */
  on(
    event: 'registryChange',
    listener: (info: { by: { id: string; name: string }; network: string; method: string; agents: string[] }) => void,
  ): this;
  /**
   * A frame was refused for a permission or limit (FORBIDDEN, RATE_LIMITED, HOP_LIMIT,
   * SUBSCRIPTION_LIMIT, REQUEST_LIMIT), or a connection was dropped as a slow consumer (SLOW_CONSUMER) or
   * because its certificate expired (CERT_EXPIRED).
   */
  on(
    event: 'denied',
    listener: (info: { id: string; name: string; network: string; code: string; message: string }) => void,
  ): this;
  /** With `web`: the web admin isn't set up, and `url` is the one-time setup link. */
  on(event: 'webSetup', listener: (info: { token: string; url: string }) => void): this;
  /**
   * With `web`: the admin set up, signed in or out, or failed to (`reason` says why), or added or
   * removed an agent, renamed it, changed its networks, rules, limits or admin rights, or changed
   * or deleted a group (`detail` names the agent or group, and what changed).
   */
  on(
    event: 'web',
    listener: (info: {
      type: 'setup' | 'login' | 'logout' | 'setup-failed' | 'login-failed' | 'register' | 'unregister' | 'rename' | 'networks' | 'permissions' | 'grant-admin' | 'revoke-admin' | 'group' | 'remove-group';
      address: string;
      reason?: string;
      detail?: string;
    }) => void,
  ): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export interface ReconnectOptions {
  initialDelay?: number;
  maxDelay?: number;
}

export interface PubsubClientOptions {
  /** e.g. wss://hub.example:8443 */
  url: string;
  cert: Pem;
  key: Pem;
  /** Trust anchor for the server cert, e.g. the server's self-signed cert. */
  ca?: Pem | Pem[];
  /** Pin the server cert by SHA-256 fingerprint instead of verifying its chain. */
  serverFingerprint?: string;
  servername?: string;
  rejectUnauthorized?: boolean;
  /** Required when the client is registered in more than one network. */
  network?: string;
  /** Deliver own publications to own subscriptions. Default false. */
  echo?: boolean;
  /** Advertised to the other agents in the network. */
  description?: string;
  /** Validates request bodies against method input schemas. Default: the built-in `compileSchema`. */
  validator?: Validator;
  /** Default true. */
  reconnect?: boolean | ReconnectOptions;
  /** Default 30000 ms. */
  requestTimeout?: number;
  /** Default 10000 ms. */
  connectTimeout?: number;
  maxPayload?: number;
}

export interface RequestOptions {
  /** Total time to wait, in ms; also sent to the handler as its deadline. */
  timeout?: number;
  /** Aborting rejects the request and cancels it on the handler side. */
  signal?: AbortSignal;
  onProgress?: (chunk: any, header: MessageHeader) => void;
}

export interface StreamCall<R = any, C = any> extends AsyncIterable<C> {
  /** The final reply. */
  result: Promise<R>;
}

export declare class PubsubClient extends EventEmitter {
  constructor(options: PubsubClientOptions);
  /** Own certificate fingerprint (null until connected). */
  readonly id: string | null;
  /** Own registered name (null until connected). */
  readonly name: string | null;
  readonly network: string | null;
  /** Own inbox topic (null until connected). */
  readonly inbox: string | null;
  readonly connected: boolean;

  connect(): Promise<this>;
  close(): Promise<void>;

  /** Subscribe to a topic, or to `client.inbox` for direct messages. Resolves with an unsubscribe function. */
  subscribe<T = any>(topic: string, handler: MessageHandler<T>): Promise<() => Promise<void>>;
  unsubscribe(topic: string, handler?: MessageHandler): Promise<void>;
  /** Fire-and-forget publish to a topic in this network. */
  publish(topic: string, body?: unknown): void;
  /** Direct message to an agent (name or fingerprint). Resolves once delivered. */
  send(target: string, body?: unknown): Promise<void>;

  /** Register the handler for `method`, optionally with a spec that is advertised and validated. Returns a function that removes it. */
  handle<T = any, R = any>(method: string, handler: RequestHandler<T, R>): () => void;
  handle<T = any, R = any>(method: string, spec: MethodSpec, handler: RequestHandler<T, R>): () => void;
  /** The other registered agents in this network, with what the online ones advertise. */
  agents(): Promise<AgentInfo[]>;
  /** Call `method` on an agent (name or fingerprint) and resolve with its reply. */
  request<R = any>(target: string, method: string, body?: unknown, options?: RequestOptions): Promise<R>;
  /** Like `request`, but iterate over progress chunks; the reply is `result`. Leaving the loop early cancels the request. */
  stream<R = any, C = any>(target: string, method: string, body?: unknown, options?: RequestOptions): StreamCall<R, C>;

  on(event: 'connect', listener: (info: { id: string; name: string; network: string }) => void): this;
  on(event: 'disconnect', listener: (info: { code: number; reason: string }) => void): this;
  on(event: 'reconnecting', listener: (info: { attempt: number; delay: number }) => void): this;
  on(event: 'close', listener: (info: { code?: number; reason?: string }) => void): this;
  on(event: 'presence', listener: (event: PresenceEvent) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type RuleKind = 'publish' | 'subscribe' | 'call' | 'send' | 'from';

/** Allowlists. A missing kind is unrestricted; `[]` allows nothing. */
export type Rules = Partial<Record<RuleKind, string[]>>;

export interface RegistryEntry {
  fingerprint: string;
  name: string;
  networks: string[];
  registeredAt?: string;
  groups: string[];
  allow?: Rules;
  limits?: RateLimit;
  /** May manage its network through the server agent. Granted offline only. */
  admin?: true;
  /** The fingerprint of the admin that registered this agent over the network. */
  registeredBy?: string;
}

export interface Policy {
  /** The effective rules, merged from the agent and its groups. */
  readonly rules: Rules;
  canPublish(topic: string): boolean;
  canSubscribe(topic: string): boolean;
  canCall(target: RegistryEntry, method: string): boolean;
  canSend(target: RegistryEntry): boolean;
  accepts(caller: RegistryEntry): boolean;
}

/** A rule pattern that a rename bears on. `subject` is an agent's name or "@group". */
export interface RenameEffect {
  subject: string;
  kind: 'call' | 'send' | 'from';
  pattern: string;
}

export declare class Registry {
  constructor(file?: string);
  readonly file: string;
  load(): this;
  save(): void;
  get(fingerprint: string): RegistryEntry | undefined;
  getByName(name: string): RegistryEntry | undefined;
  resolve(nameOrFingerprint: string): RegistryEntry | undefined;
  list(): RegistryEntry[];
  add(
    entry: { fingerprint: string; name: string; networks: string[]; groups?: string[]; admin?: boolean; registeredBy?: string },
    options?: { force?: boolean },
  ): RegistryEntry;
  remove(nameOrFingerprint: string): RegistryEntry | undefined;
  addNetwork(nameOrFingerprint: string, network: string): void;
  /** Returns true if this was the client's last network and it was removed from the registry. */
  removeNetwork(nameOrFingerprint: string, network: string): boolean;
  setAdmin(nameOrFingerprint: string, admin: boolean): void;
  /** Moves a client to a new certificate, keeping everything else. Returns the moved entry. */
  rekey(nameOrFingerprint: string, fingerprint: string): RegistryEntry;
  /**
   * Renames a client, keeping everything else; its old name stays reserved for its certificate.
   * Rules that name it are not changed (see `renameReferences`). Returns the renamed entry.
   */
  rename(nameOrFingerprint: string, name: string): RegistryEntry;
  /**
   * How renaming agent `from` to `to` bears on rules, which match agents by name: patterns that
   * name `from` exactly, and wildcards that stop or start matching. Call it before `rename()`.
   */
  renameEffects(from: string, to: string): Record<'exact' | 'stops' | 'starts', RenameEffect[]>;
  /** Changes rule patterns that name agent `from` exactly to name `to`. Returns the changed rules as "<subject> <kind>". */
  renameReferences(from: string, to: string): string[];
  /** The last certificate of a removed client's name. Admins can't give that name to another certificate. */
  retired(name: string): { fingerprint: string; retiredAt?: string } | undefined;
  /** Runs `fn` holding the registry's lock file. Throws an error with code REGISTRY_LOCKED after `timeout` ms (default 5000). */
  withLock<T>(fn: (registry: this) => T, options?: { timeout?: number }): T;
  /** Loads, applies `change` and saves, under the lock. */
  update<T>(change: (registry: this) => T, options?: { timeout?: number }): T;
  listGroups(): { name: string; allow: Rules; members: string[] }[];
  policy(fingerprint: string): Policy | undefined;
  /** `subject` is an agent name/fingerprint or `@group`. `patterns: null` makes the kind unrestricted. */
  allow(subject: string, kind: RuleKind, patterns: string[] | null, options?: { replace?: boolean }): void;
  disallow(subject: string, kind: RuleKind, patterns: string[]): void;
  join(group: string, members: string[]): void;
  leave(group: string, members: string[]): void;
  removeGroup(group: string): void;
  setLimits(nameOrFingerprint: string, limits: RateLimit | null): void;
}

export declare function defaultRegistryPath(): string;

export declare function generateCert(
  prefix: string,
  options?: { commonName?: string; subjectAltNames?: string[]; days?: number },
): { certPath: string; keyPath: string; fingerprint: string };

export declare const compileSchema: Validator;
/** The wire protocol version this client speaks. */
export declare const PROTOCOL_VERSION: number;
export declare function inboxOf(fingerprint: string): string;
export declare function fingerprintFromPem(pem: Pem): string;
export declare function normalizeFingerprint(value: string): string | null;

export declare const CloseCode: {
  readonly NORMAL: 1000;
  readonly GOING_AWAY: 1001;
  readonly SUPERSEDED: 4000;
  readonly EXPIRED: 4001;
  readonly REVOKED: 4003;
};

export declare class GoriError extends Error {
  code: string;
}
export declare class AuthError extends GoriError {
  status?: number;
}
export declare class NotConnectedError extends GoriError {}
export declare class ConnectionClosedError extends GoriError {}
export declare class TimeoutError extends GoriError {}
export declare class UnreachableError extends GoriError {}
export declare class RemoteError extends GoriError {
  method?: string;
  /** e.g. the list of schema errors for INVALID_INPUT, or a handler error's `details`. */
  details?: unknown;
}
export declare class CancelledError extends GoriError {}
export declare class ForbiddenError extends GoriError {}
/** `code` is RATE_LIMITED, HOP_LIMIT, SUBSCRIPTION_LIMIT or REQUEST_LIMIT. */
export declare class LimitError extends GoriError {}
