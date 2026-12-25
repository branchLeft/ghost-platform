import { isIP } from 'node:net';
import type { DrainTokenCheck } from './drainAuth.js';
import { DEFAULT_ALLOWED_SOURCE_CIDRS } from './smtpFrontDoor.js';

export interface SmtpFrontDoorConfig {
  port: number;
  host: string;
  maxMessageBytes: number;
  maxUnauthenticatedConnectionsPerSource: number;
  maxUnauthenticatedConnections: number;
  maxUnauthenticatedPerSourceWaitQueueDepth: number;
  maxUnauthenticatedPerSourceWaitMs: number;
  authDeadlineMs: number;
  maxConcurrentDataPhases: number;
  maxConcurrentDataPhasesPerSubmitter: number;
  allowedSourceCidrs: string[];
  submitterMessagesPerMinute: number;
}

export interface ShimConfig {
  port: number;
  /**
   * SHIM_DRAIN_PORT: when set, the drain handover is served on this port
   * alone and the mail API port answers 404 for /drain. Unset keeps the one
   * combined listener.
   */
  drainPort?: number;
  /**
   * SHIM_DRAIN_HOST: the one address the drain listener binds. Always set
   * when drainPort is; never a wildcard.
   */
  drainHost?: string;
  dbPath: string;
  throttlePath?: string;
  messagesPerHour: number;
  /** SHIM_EVENT_RETENTION_DAYS: how long event rows are kept. Defaults to 30. */
  eventRetentionDays: number;
  /** The raw SHIM_DRAIN_TOKEN, or { sha256 } from SHIM_DRAIN_TOKEN_SHA256. Exactly one is set. */
  drainToken: DrainTokenCheck;
  drainHoldMs: number;
  drainLeaseSeconds: number;
  drainBatchLimit: number;
  drainPollIntervalMs: number;
  /** SHIM_DRAIN_OUTCOMES=true serves POST /drain/outcomes; anything else (the default) leaves it off. */
  drainOutcomesEnabled: boolean;
  // The SMTP front door's RCPT cap only. Ghost's SMTP transactional sender
  // (magic links, password resets, staff invites) addresses exactly one
  // recipient per message (LLD-6), so this bounds that channel alone — the
  // HTTP Mailgun-shaped route below carries Ghost's bulk newsletter sends
  // in batches of up to 1,000 (Ghost's own DEFAULT_BATCH_SIZE) and has its
  // own cap of 1,000, set in mailgunFields.ts.
  maxRecipientsPerMessage: number;
  smtpFrontDoor: SmtpFrontDoorConfig;
}

// Docker sets `ip_unprivileged_port_start=0` in each container's network
// namespace, so this service's unprivileged runtime user can bind :25
// directly with no added capability.
const DEFAULT_SMTP_LISTEN_PORT = 25;

// Ghost's transactional sender (magic links, password resets, staff
// invites) is plain HTML/text template mail, typically tens of KB — 2 MiB
// is generous headroom, not a fit to any real message this listener should
// ever see. Sized together with maxConcurrentDataPhases below: the two
// bound this listener's worst-case retained memory as a product, not
// independently.
const DEFAULT_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

// A generous global backstop bounding the unauthenticated pool in
// aggregate, in case several distinct sources are legitimately connecting
// at once. Should never be the binding limit for a single well-behaved
// source — the per-source cap below is sized to bind first, well before
// this one could.
const DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS = 100;

// One source's share of the unauthenticated pool admitted without waiting;
// a burst past it waits rather than being refused.
// See config.md#unauthenticated-connections-per-source.
const DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS_PER_SOURCE = 5;

// How many connections from one source can be queued at once waiting for a
// per-source slot, once that source is past the cap above. Bounds the
// queue's own memory (each entry is a still-open, unauthenticated socket
// plus a closure — negligible individually, but not unbounded); a burst
// past this depth is refused outright rather than queued further. Sized
// well past any single legitimate host's realistic simultaneous sign-in
// count.
const DEFAULT_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_QUEUE_DEPTH = 50;

// How long a queued connection waits for its own source's slot to free
// before being refused outright. scrypt's own AUTH check runs at roughly
// 20ms — even a full queue at the depth above clears in about a second in
// the worst case — so this is sized for large headroom under nodemailer's
// own ~30s greeting timeout, not to match the expected wait.
const DEFAULT_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_MS = 5000;

// How long a connection has to complete AUTH before it is closed outright.
// Short enough that holding a slot open with no credential is not a viable
// way to deny service, long enough that a legitimate client's own EHLO/AUTH
// round trip on the container network never comes close.
const DEFAULT_AUTH_DEADLINE_MS = 5000;

// What actually costs memory is a DATA phase in flight (bytes accumulating
// up to maxMessageBytes), not merely being connected or authenticated — an
// idle authenticated connection retains nothing. Total retained memory is
// therefore bounded as maxConcurrentDataPhases * maxMessageBytes. 20
// concurrent transactional sends across every submitter combined is well
// past anything one Ghost instance on a single host produces in practice.
const DEFAULT_MAX_CONCURRENT_DATA_PHASES = 20;

// Stops one credential claiming the whole global budget above; lower than
// the global cap so a single submitter never occupies more than a fraction
// of it even at its own ceiling.
const DEFAULT_MAX_CONCURRENT_DATA_PHASES_PER_SUBMITTER = 5;

const DEFAULT_SUBMITTER_MESSAGES_PER_MINUTE = 120;

// Caps one SMTP message's envelope: an unbounded one costs quadratic CPU.
// Over the cap is a temporary failure, never a silent trim.
// See config.md#recipients-per-message.
const DEFAULT_MAX_RECIPIENTS_PER_MESSAGE = 50;

// Structurally identical to NodeJS.ProcessEnv, spelled out instead of named
// so this file has no dependency on the ambient @types/node globals eslint's
// plain (non-type-aware) config doesn't resolve.
export type ShimEnv = Record<string, string | undefined>;

function positiveIntEnv(env: ShimEnv, name: string, fallback: number): number {
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * A set SHIM_DRAIN_PORT that is not a port, or that is the mail API port,
 * stops startup: either would leave /drain on the tenant-facing listener, or
 * leave no drain listener at all. An empty value counts as set and invalid,
 * so a templated-away variable cannot fall back to the combined listener.
 */
function drainPortFrom(env: ShimEnv, port: number): number | undefined {
  const raw = env.SHIM_DRAIN_PORT;
  if (raw === undefined) return undefined;
  const drainPort = Number(raw);
  if (!Number.isInteger(drainPort) || drainPort < 1 || drainPort > 65535 || raw.trim() === '') {
    throw new Error(
      `SHIM_DRAIN_PORT must be a port number from 1 to 65535, got ${JSON.stringify(raw)}`
    );
  }
  if (drainPort === port) {
    throw new Error(
      `SHIM_DRAIN_PORT (${drainPort}) must differ from PORT: /drain would be served on the mail API listener`
    );
  }
  return drainPort;
}

/**
 * True for every spelling of "all interfaces": 0.0.0.0, and for IPv6 `::`,
 * `::0`, the expanded all-zeros form, and the IPv4-mapped 0.0.0.0. The URL
 * parser puts an IPv6 literal into one canonical form, so the spellings are
 * compared once rather than enumerated.
 */
function isWildcardAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ip.split('.').every((octet) => Number(octet) === 0);
  const canonical = new URL(`http://[${ip.split('%')[0]}]`).hostname;
  return canonical === '[::]' || canonical === '[::ffff:0:0]';
}

/**
 * SHIM_DRAIN_HOST is required whenever SHIM_DRAIN_PORT is set and has no
 * default: the drain handover hands out queued mail behind one token, so the
 * address it binds is a decision the deployment makes, never one this code
 * falls back on. An unset or empty value, a hostname (it could resolve to a
 * wildcard or change), or a wildcard address stops startup.
 */
function drainHostFrom(env: ShimEnv): string {
  const raw = env.SHIM_DRAIN_HOST;
  if (raw === undefined || raw === '') {
    throw new Error(
      'SHIM_DRAIN_HOST is required when SHIM_DRAIN_PORT is set: the drain listener binds one address, never every interface'
    );
  }
  if (isIP(raw) === 0) {
    throw new Error(`SHIM_DRAIN_HOST must be an IP address literal, got ${JSON.stringify(raw)}`);
  }
  if (isWildcardAddress(raw)) {
    throw new Error(
      `SHIM_DRAIN_HOST must not be a wildcard address (${raw}): that binds every interface, and a tenant network could reach /drain`
    );
  }
  return raw;
}

const DRAIN_TOKEN_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Exactly one of SHIM_DRAIN_TOKEN and SHIM_DRAIN_TOKEN_SHA256 must be set.
 * The token guards the one check between queued mail and anyone who can reach
 * the drain port, so neither form has a default: no token, or two, stops
 * startup. The hash form lets the host hold only a SHA-256 of the token. Every
 * message names the variables and never a value.
 */
function drainCredentialFrom(env: ShimEnv): DrainTokenCheck {
  const token = env.SHIM_DRAIN_TOKEN || undefined;
  const sha256 = env.SHIM_DRAIN_TOKEN_SHA256 || undefined;
  if ((token === undefined) === (sha256 === undefined)) {
    throw new Error(
      'Set exactly one of SHIM_DRAIN_TOKEN and SHIM_DRAIN_TOKEN_SHA256 (both are set, or neither)'
    );
  }
  if (token !== undefined) return token;
  if (sha256 === undefined || !DRAIN_TOKEN_SHA256_PATTERN.test(sha256)) {
    throw new Error(
      'SHIM_DRAIN_TOKEN_SHA256 must be 64 lowercase hexadecimal characters (a SHA-256 digest)'
    );
  }
  return { sha256 };
}

/**
 * SHIM_DB_PATH has no safe default. An unset value or ":memory:" means
 * every restart silently drops the queue, tenant keys and suppression
 * list — the exact failure mode this store exists to close. The escape
 * hatch is opt-in and named for what it is: ephemeral, not a default.
 */
export function loadConfig(env: ShimEnv = process.env): ShimConfig {
  const rawDbPath = env.SHIM_DB_PATH;
  const allowEphemeral = env.SHIM_ALLOW_EPHEMERAL_DB === 'true';
  const dbPath = rawDbPath && rawDbPath !== ':memory:' ? rawDbPath : ':memory:';

  if (dbPath === ':memory:' && !allowEphemeral) {
    throw new Error(
      'SHIM_DB_PATH is required (set SHIM_ALLOW_EPHEMERAL_DB=true to run with an ephemeral in-memory store)'
    );
  }

  const messagesPerHour = positiveIntEnv(env, 'SHIM_MESSAGES_PER_HOUR', 50);
  const eventRetentionDays = positiveIntEnv(env, 'SHIM_EVENT_RETENTION_DAYS', 30);

  const port = Number(env.PORT) || 8080;
  const drainPort = drainPortFrom(env, port);
  const drainHost = drainPort === undefined ? undefined : drainHostFrom(env);

  return {
    port,
    drainPort,
    drainHost,
    dbPath,
    throttlePath: env.SHIM_THROTTLE_PATH,
    messagesPerHour,
    eventRetentionDays,
    drainToken: drainCredentialFrom(env),
    drainHoldMs: positiveIntEnv(env, 'SHIM_DRAIN_HOLD_MS', 30_000),
    drainLeaseSeconds: positiveIntEnv(env, 'SHIM_DRAIN_LEASE_SECONDS', 30),
    drainBatchLimit: positiveIntEnv(env, 'SHIM_DRAIN_BATCH_LIMIT', 25),
    drainPollIntervalMs: positiveIntEnv(env, 'SHIM_DRAIN_POLL_INTERVAL_MS', 250),
    drainOutcomesEnabled: env.SHIM_DRAIN_OUTCOMES === 'true',
    maxRecipientsPerMessage:
      Number(env.SHIM_MAX_RECIPIENTS_PER_MESSAGE) || DEFAULT_MAX_RECIPIENTS_PER_MESSAGE,
    smtpFrontDoor: {
      port: Number(env.SMTP_LISTEN_PORT) || DEFAULT_SMTP_LISTEN_PORT,
      // Binding every interface is normal for a containerised service —
      // staying off the host network is a deployment property (the port
      // must never be published), not something this bind address controls.
      host: env.SMTP_LISTEN_HOST || '0.0.0.0',
      maxMessageBytes: Number(env.SMTP_MAX_MESSAGE_BYTES) || DEFAULT_MAX_MESSAGE_BYTES,
      maxUnauthenticatedConnectionsPerSource:
        Number(env.SMTP_MAX_UNAUTHENTICATED_CONNECTIONS_PER_SOURCE) ||
        DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS_PER_SOURCE,
      maxUnauthenticatedConnections:
        Number(env.SMTP_MAX_UNAUTHENTICATED_CONNECTIONS) || DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS,
      maxUnauthenticatedPerSourceWaitQueueDepth:
        Number(env.SMTP_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_QUEUE_DEPTH) ||
        DEFAULT_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_QUEUE_DEPTH,
      maxUnauthenticatedPerSourceWaitMs:
        Number(env.SMTP_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_MS) ||
        DEFAULT_MAX_UNAUTHENTICATED_PER_SOURCE_WAIT_MS,
      authDeadlineMs: Number(env.SMTP_AUTH_DEADLINE_MS) || DEFAULT_AUTH_DEADLINE_MS,
      maxConcurrentDataPhases:
        Number(env.SMTP_MAX_CONCURRENT_DATA_PHASES) || DEFAULT_MAX_CONCURRENT_DATA_PHASES,
      maxConcurrentDataPhasesPerSubmitter:
        Number(env.SMTP_MAX_CONCURRENT_DATA_PHASES_PER_SUBMITTER) ||
        DEFAULT_MAX_CONCURRENT_DATA_PHASES_PER_SUBMITTER,
      allowedSourceCidrs: env.SMTP_ALLOWED_SOURCE_CIDRS
        ? env.SMTP_ALLOWED_SOURCE_CIDRS.split(',').map((s) => s.trim())
        : DEFAULT_ALLOWED_SOURCE_CIDRS,
      submitterMessagesPerMinute:
        Number(env.SMTP_SUBMITTER_MESSAGES_PER_MINUTE) || DEFAULT_SUBMITTER_MESSAGES_PER_MINUTE,
    },
  };
}
