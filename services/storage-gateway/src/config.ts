import { isAbsolute } from 'node:path';
import { MAX_UPLOAD_CEILING_MIB } from './credentials/admin.js';

const MIB = 1024 * 1024;

/**
 * Raised for a setting that is missing or wrong. The message names the
 * variable and never its value, so it is safe to log.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Every variable the service reads. Secrets are named by file, never by value. */
export const ENV = {
  profile: 'STORAGE_GATEWAY_PROFILE',
  stateBucket: 'STORAGE_GATEWAY_STATE_BUCKET',
  region: 'STORAGE_GATEWAY_REGION',
  listenHost: 'STORAGE_GATEWAY_LISTEN_HOST',
  listenPort: 'STORAGE_GATEWAY_LISTEN_PORT',
  tlsCertFile: 'STORAGE_GATEWAY_TLS_CERT_FILE',
  tlsKeyFile: 'STORAGE_GATEWAY_TLS_KEY_FILE',
  plaintextBehindProxy: 'STORAGE_GATEWAY_PLAINTEXT_BEHIND_TLS_PROXY',
  upstreamEndpoint: 'STORAGE_GATEWAY_UPSTREAM_ENDPOINT',
  upstreamRegion: 'STORAGE_GATEWAY_UPSTREAM_REGION',
  upstreamKeyIdFile: 'STORAGE_GATEWAY_UPSTREAM_KEY_ID_FILE',
  upstreamSecretFile: 'STORAGE_GATEWAY_UPSTREAM_SECRET_FILE',
  upstreamDeadlineMs: 'STORAGE_GATEWAY_UPSTREAM_DEADLINE_MS',
  storePath: 'STORAGE_GATEWAY_STORE_PATH',
  storeAnchorPath: 'STORAGE_GATEWAY_STORE_ANCHOR_PATH',
  spoolDir: 'STORAGE_GATEWAY_SPOOL_DIR',
  spoolThresholdBytes: 'STORAGE_GATEWAY_SPOOL_THRESHOLD_BYTES',
  maxBodyMib: 'STORAGE_GATEWAY_MAX_BODY_MIB',
  requestTimeoutMs: 'STORAGE_GATEWAY_REQUEST_TIMEOUT_MS',
  headersTimeoutMs: 'STORAGE_GATEWAY_HEADERS_TIMEOUT_MS',
  keepAliveTimeoutMs: 'STORAGE_GATEWAY_KEEP_ALIVE_TIMEOUT_MS',
  maxConnections: 'STORAGE_GATEWAY_MAX_CONNECTIONS',
  maxConcurrentUploads: 'STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS',
  maxConcurrentUploadsPerTenant: 'STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS_PER_TENANT',
  tenantRatePerSecond: 'STORAGE_GATEWAY_TENANT_RATE_PER_SECOND',
  tenantRateBurst: 'STORAGE_GATEWAY_TENANT_RATE_BURST',
  writeSwitchesFile: 'STORAGE_GATEWAY_WRITE_SWITCHES_FILE',
  shutdownGraceMs: 'STORAGE_GATEWAY_SHUTDOWN_GRACE_MS',
  adminKeysFile: 'STORAGE_GATEWAY_ADMIN_KEYS_FILE',
  adminListenHost: 'STORAGE_GATEWAY_ADMIN_LISTEN_HOST',
  adminListenPort: 'STORAGE_GATEWAY_ADMIN_LISTEN_PORT',
  adminAllowNonLoopback: 'STORAGE_GATEWAY_ADMIN_ALLOW_NON_LOOPBACK',
  adminReplayWindowSeconds: 'STORAGE_GATEWAY_ADMIN_REPLAY_WINDOW_SECONDS',
  adminErasureCallerAbsent: 'STORAGE_GATEWAY_ADMIN_ERASURE_CALLER_ABSENT',
  pictureCheck: 'STORAGE_GATEWAY_PICTURE_CHECK',
  localAnswerSocket: 'STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET',
  localAnswerTimeoutMs: 'STORAGE_GATEWAY_LOCAL_ANSWER_TIMEOUT_MS',
  pictureReaderSocket: 'STORAGE_GATEWAY_PICTURE_READER_SOCKET',
  pictureDeadlineMs: 'STORAGE_GATEWAY_PICTURE_DEADLINE_MS',
} as const;

/**
 * The most body bytes any one request may carry, whatever a tenant's own
 * ceiling: the largest ceiling a tenant may hold. No body byte is read until
 * the request's signature has verified, and then the smaller of this and the
 * tenant's own ceiling applies from the first byte.
 */
export const MAX_BODY_CAP_MIB = MAX_UPLOAD_CEILING_MIB;

/**
 * A tenant's request rate when nothing is set. Generous on purpose: nothing in
 * the repository says how many requests a second one Ghost site makes, so
 * this stops a runaway client, not ordinary traffic. Tighten it from live logs.
 */
export const DEFAULT_TENANT_RATE_PER_SECOND = 100;

/**
 * The body cap of a state process when none is set: a tenant's largest Pulumi
 * checkpoint is a few hundred kilobytes, so this is more than an order of
 * magnitude above it and still far below a media upload.
 */
export const DEFAULT_STATE_BODY_MIB = 8;
/** The most a state process may be set to accept in one body. */
export const MAX_STATE_BODY_MIB = 64;

/** Which service this process is. `media` is the media listener; `state` is a tenant's Pulumi state. */
export type GatewayProfile = 'media' | 'state';

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
}

export interface TlsConfig {
  readonly certFile: string;
  readonly keyFile: string;
}

export interface AdminConfig extends ListenConfig {
  /** A root-owned keys file whose digest is pinned beside it. */
  readonly keysFile: string;
  readonly replayWindowSeconds: number;
  /**
   * True when no erasure job exists: the keys file holds the controller's key
   * alone, and every request naming the erasure job is refused and counted.
   */
  readonly erasureCallerAbsent: boolean;
}

export interface GatewayConfig {
  /** Which service this process is. Absent in the environment means `media`. */
  readonly profile: GatewayProfile;
  /** The state shard's bucket, which every state credential names. Present exactly when `profile` is `state`. */
  readonly stateBucket?: string;
  /** The region every tenant's credential scope must name. */
  readonly region: string;
  readonly listen: ListenConfig;
  readonly tls?: TlsConfig;
  readonly upstream: {
    readonly endpoint: string;
    readonly region: string;
    readonly keyIdFile: string;
    readonly secretFile: string;
    readonly deadlineMs: number;
  };
  readonly storePath: string;
  readonly storeAnchorPath: string;
  readonly spoolDir: string;
  readonly spoolThresholdBytes?: number;
  /** The most bytes any one request body may carry, in bytes; a tenant's own ceiling may be lower. */
  readonly maxBodyBytes: number;
  /** Time allowed to receive a whole request, body included. */
  readonly requestTimeoutMs: number;
  /** Time allowed to receive a request's headers. Never more than the request timeout. */
  readonly headersTimeoutMs: number;
  /** How long an idle keep-alive connection is held open. */
  readonly keepAliveTimeoutMs: number;
  /** Most open connections on the tenant listener. */
  readonly maxConnections: number;
  /** Most authenticated body-bearing requests being received or forwarded at once. */
  readonly maxConcurrentUploads: number;
  /** Most of those one tenant may hold at once; never more than the total, a quarter of it unless set. */
  readonly maxConcurrentUploadsPerTenant: number;
  /** Requests a second one tenant may sustain, and how many it may make at once after a quiet spell. */
  readonly tenantRate: { readonly perSecond: number; readonly burst: number };
  /** Where the write kill switches are kept across a restart. Absent: they start off and are forgotten. */
  readonly writeSwitchesFile?: string;
  readonly shutdownGraceMs: number;
  /**
   * Whether each upload is judged from its bytes before it is stored. Off by
   * default, so a running gateway behaves as before until it is switched on.
   * Media only: a state process holds no pictures.
   */
  readonly pictureCheck: boolean;
  /**
   * The safety service's socket and the time to wait for its answer. Present
   * whenever the picture check is on: the check refuses to start without it.
   */
  readonly localAnswer?: { readonly socketPath: string; readonly timeoutMs: number };
  /** The picture reader's socket, and one picture's whole check time limit in ms. Present only with the picture check on. */
  readonly pictureReader?: { readonly socketPath: string };
  readonly pictureDeadlineMs: number;
  /** Absent: the admin interface is not served at all. */
  readonly admin?: AdminConfig;
}

type Env = Readonly<Record<string, string | undefined>>;

const STATE_BUCKET_PATTERN = /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);
const TRUE = 'true';

function text(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function required(env: Env, name: string): string {
  const value = text(env, name);
  if (value === undefined) throw new ConfigError(`${name} is not set; refusing to start`);
  return value;
}

function absolutePath(env: Env, name: string): string {
  const value = required(env, name);
  if (!isAbsolute(value)) throw new ConfigError(`${name} must be an absolute path`);
  return value;
}

function whole(
  env: Env,
  name: string,
  options: { fallback: number; min: number; max: number }
): number {
  const raw = text(env, name);
  if (raw === undefined) return options.fallback;
  const value = Number(raw);
  if (!/^[0-9]{1,15}$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new ConfigError(`${name} must be a whole number`);
  }
  if (value < options.min || value > options.max) {
    throw new ConfigError(`${name} must be between ${options.min} and ${options.max}`);
  }
  return value;
}

/** A listener may leave the host's loopback only over TLS, or behind a proxy that does the TLS. */
function checkTransport(
  name: string,
  host: string,
  tls: TlsConfig | undefined,
  behindProxy: boolean
): void {
  if (tls === undefined && !LOOPBACK.has(host) && !behindProxy) {
    throw new ConfigError(
      `${name} is not loopback and no TLS is configured; set ${ENV.tlsCertFile} and ${ENV.tlsKeyFile}, ` +
        `or ${ENV.plaintextBehindProxy}=${TRUE} when a TLS proxy fronts this listener`
    );
  }
}

/** Reads and checks the settings. Opens no file: secrets are read where they are used. */
export function loadConfig(env: Env): GatewayConfig {
  const certFile = text(env, ENV.tlsCertFile);
  const keyFile = text(env, ENV.tlsKeyFile);
  if ((certFile === undefined) !== (keyFile === undefined)) {
    throw new ConfigError(`${ENV.tlsCertFile} and ${ENV.tlsKeyFile} must be set together`);
  }
  const tls: TlsConfig | undefined =
    certFile === undefined || keyFile === undefined
      ? undefined
      : {
          certFile: absolutePath(env, ENV.tlsCertFile),
          keyFile: absolutePath(env, ENV.tlsKeyFile),
        };

  const proxyFlag = text(env, ENV.plaintextBehindProxy);
  if (proxyFlag !== undefined && proxyFlag !== TRUE && proxyFlag !== 'false') {
    throw new ConfigError(`${ENV.plaintextBehindProxy} must be ${TRUE} or false`);
  }
  const behindProxy = proxyFlag === TRUE;

  const profileRaw = text(env, ENV.profile);
  if (profileRaw !== undefined && profileRaw !== 'media' && profileRaw !== 'state') {
    throw new ConfigError(`${ENV.profile} must be media or state`);
  }
  const profile: GatewayProfile = profileRaw === 'state' ? 'state' : 'media';
  const stateBucketRaw = text(env, ENV.stateBucket);
  if (profile === 'state') {
    if (stateBucketRaw === undefined) {
      throw new ConfigError(`${ENV.stateBucket} is not set; refusing to start`);
    }
    if (!STATE_BUCKET_PATTERN.test(stateBucketRaw)) {
      throw new ConfigError(`${ENV.stateBucket} is not a bucket name`);
    }
  } else if (stateBucketRaw !== undefined) {
    // A media process that is given a state bucket is a misconfigured state process.
    throw new ConfigError(`${ENV.stateBucket} is only for ${ENV.profile}=state`);
  }

  const region = required(env, ENV.region);
  const listen: ListenConfig = {
    host: text(env, ENV.listenHost) ?? '127.0.0.1',
    port: whole(env, ENV.listenPort, { fallback: 8443, min: 0, max: 65535 }),
  };
  checkTransport(ENV.listenHost, listen.host, tls, behindProxy);

  const maxBodyMib = whole(env, ENV.maxBodyMib, {
    fallback: profile === 'state' ? DEFAULT_STATE_BODY_MIB : MAX_BODY_CAP_MIB,
    min: 1,
    max: profile === 'state' ? MAX_STATE_BODY_MIB : MAX_BODY_CAP_MIB,
  });
  const thresholdRaw = text(env, ENV.spoolThresholdBytes);

  const keysFile = text(env, ENV.adminKeysFile);
  const erasureAbsentRaw = text(env, ENV.adminErasureCallerAbsent);
  if (erasureAbsentRaw !== undefined && erasureAbsentRaw !== TRUE && erasureAbsentRaw !== 'false') {
    throw new ConfigError(`${ENV.adminErasureCallerAbsent} must be ${TRUE} or false`);
  }
  const erasureCallerAbsent = erasureAbsentRaw === TRUE;
  if (erasureCallerAbsent && keysFile === undefined) {
    throw new ConfigError(
      `${ENV.adminErasureCallerAbsent}=${TRUE} needs ${ENV.adminKeysFile}: the admin keys file is where the controller's key is held`
    );
  }
  let admin: AdminConfig | undefined;
  if (keysFile !== undefined) {
    admin = {
      keysFile: absolutePath(env, ENV.adminKeysFile),
      host: text(env, ENV.adminListenHost) ?? '127.0.0.1',
      port: whole(env, ENV.adminListenPort, { fallback: 8444, min: 0, max: 65535 }),
      replayWindowSeconds: whole(env, ENV.adminReplayWindowSeconds, {
        fallback: 60,
        min: 1,
        max: 600,
      }),
      erasureCallerAbsent,
    };
    checkTransport(ENV.adminListenHost, admin.host, tls, behindProxy);
    // The admin interface mints and revokes credentials: it leaves loopback only on an explicit say-so.
    const adminOpen = text(env, ENV.adminAllowNonLoopback);
    if (adminOpen !== undefined && adminOpen !== TRUE && adminOpen !== 'false') {
      throw new ConfigError(`${ENV.adminAllowNonLoopback} must be ${TRUE} or false`);
    }
    if (!LOOPBACK.has(admin.host) && adminOpen !== TRUE) {
      throw new ConfigError(
        `${ENV.adminListenHost} is not loopback; set ${ENV.adminAllowNonLoopback}=${TRUE} to serve the admin interface off this host`
      );
    }
  }

  const requestTimeoutMs = whole(env, ENV.requestTimeoutMs, {
    fallback: 300_000,
    min: 1000,
    max: 3_600_000,
  });
  const headersTimeoutMs = whole(env, ENV.headersTimeoutMs, {
    fallback: Math.min(15_000, requestTimeoutMs),
    min: 1000,
    max: 120_000,
  });
  if (headersTimeoutMs > requestTimeoutMs) {
    throw new ConfigError(`${ENV.headersTimeoutMs} must not exceed ${ENV.requestTimeoutMs}`);
  }

  const maxConcurrentUploads = whole(env, ENV.maxConcurrentUploads, {
    fallback: 32,
    min: 1,
    max: 10_000,
  });
  const maxConcurrentUploadsPerTenant = whole(env, ENV.maxConcurrentUploadsPerTenant, {
    fallback: Math.max(1, Math.floor(maxConcurrentUploads / 4)),
    min: 1,
    max: 10_000,
  });
  if (maxConcurrentUploadsPerTenant > maxConcurrentUploads) {
    throw new ConfigError(
      `${ENV.maxConcurrentUploadsPerTenant} must not exceed ${ENV.maxConcurrentUploads}`
    );
  }

  const tenantRatePerSecond = whole(env, ENV.tenantRatePerSecond, {
    fallback: DEFAULT_TENANT_RATE_PER_SECOND,
    min: 1,
    max: 100_000,
  });
  const tenantRateBurst = whole(env, ENV.tenantRateBurst, {
    fallback: tenantRatePerSecond * 2,
    min: 1,
    max: 1_000_000,
  });
  const pictureCheckRaw = text(env, ENV.pictureCheck);
  if (pictureCheckRaw !== undefined && pictureCheckRaw !== TRUE && pictureCheckRaw !== 'false') {
    throw new ConfigError(`${ENV.pictureCheck} must be ${TRUE} or false`);
  }
  const pictureCheck = pictureCheckRaw === TRUE;
  if (pictureCheck && profile === 'state') {
    throw new ConfigError(`${ENV.pictureCheck} is only for ${ENV.profile}=media`);
  }
  const localAnswerSocket = text(env, ENV.localAnswerSocket);
  if (pictureCheck && localAnswerSocket === undefined) {
    throw new ConfigError(
      `${ENV.pictureCheck}=${TRUE} needs ${ENV.localAnswerSocket}: the safety service's socket path`
    );
  }
  const localAnswer =
    localAnswerSocket === undefined
      ? undefined
      : {
          socketPath: absolutePath(env, ENV.localAnswerSocket),
          timeoutMs: whole(env, ENV.localAnswerTimeoutMs, {
            fallback: 2000,
            min: 100,
            max: 60_000,
          }),
        };
  const pictureReaderSocket = text(env, ENV.pictureReaderSocket);
  if (pictureCheck && pictureReaderSocket === undefined) {
    throw new ConfigError(
      `${ENV.pictureCheck}=${TRUE} needs ${ENV.pictureReaderSocket}: the picture reader's socket path`
    );
  }
  const pictureReader =
    pictureCheck && pictureReaderSocket !== undefined
      ? { socketPath: absolutePath(env, ENV.pictureReaderSocket) }
      : undefined;
  const pictureDeadlineMs = whole(env, ENV.pictureDeadlineMs, {
    fallback: 60_000,
    min: 1000,
    max: 120_000,
  });
  const writeSwitchesFile =
    text(env, ENV.writeSwitchesFile) === undefined
      ? undefined
      : absolutePath(env, ENV.writeSwitchesFile);

  return {
    profile,
    ...(stateBucketRaw === undefined ? {} : { stateBucket: stateBucketRaw }),
    region,
    listen,
    ...(tls === undefined ? {} : { tls }),
    upstream: {
      endpoint: required(env, ENV.upstreamEndpoint),
      region: text(env, ENV.upstreamRegion) ?? region,
      keyIdFile: absolutePath(env, ENV.upstreamKeyIdFile),
      secretFile: absolutePath(env, ENV.upstreamSecretFile),
      deadlineMs: whole(env, ENV.upstreamDeadlineMs, {
        fallback: 120_000,
        min: 1000,
        max: 3_600_000,
      }),
    },
    storePath: absolutePath(env, ENV.storePath),
    storeAnchorPath: absolutePath(env, ENV.storeAnchorPath),
    spoolDir: absolutePath(env, ENV.spoolDir),
    ...(thresholdRaw === undefined
      ? {}
      : {
          spoolThresholdBytes: whole(env, ENV.spoolThresholdBytes, {
            fallback: 0,
            min: 1,
            max: 1024 * MIB,
          }),
        }),
    maxBodyBytes: maxBodyMib * MIB,
    requestTimeoutMs,
    headersTimeoutMs,
    keepAliveTimeoutMs: whole(env, ENV.keepAliveTimeoutMs, {
      fallback: 5000,
      min: 1000,
      max: 120_000,
    }),
    maxConnections: whole(env, ENV.maxConnections, { fallback: 512, min: 1, max: 100_000 }),
    maxConcurrentUploads,
    maxConcurrentUploadsPerTenant,
    tenantRate: { perSecond: tenantRatePerSecond, burst: tenantRateBurst },
    ...(writeSwitchesFile === undefined ? {} : { writeSwitchesFile }),
    shutdownGraceMs: whole(env, ENV.shutdownGraceMs, {
      fallback: 30_000,
      min: 0,
      max: 600_000,
    }),
    pictureCheck,
    ...(localAnswer === undefined ? {} : { localAnswer }),
    ...(pictureReader === undefined ? {} : { pictureReader }),
    pictureDeadlineMs,
    ...(admin === undefined ? {} : { admin }),
  };
}
