import { constants, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAdminHandler } from './admin-listener.js';
import { ConfigError, type AdminConfig, type GatewayConfig } from './config.js';
import { createAdminInterface } from './credentials/admin.js';
import {
  createAbsentErasureCaller,
  createInMemoryNonceStore,
  loadPinnedCallerKeys,
  type AdminAuthDeps,
  type PinnedKeysOptions,
} from './credentials/adminAuth.js';
import { loadMasterSecret } from './credentials/masterSecret.js';
import { createSigningSecretSource } from './credentials/secretSource.js';
import { MIGRATIONS_FOLDER, SqliteCredentialStore } from './credentials/store.js';
import { sweepSpoolDir } from './body.js';
import { createManagedListener, type ManagedListener } from './listener.js';
import {
  createTenantLimits,
  createTenantRateLimiter,
  createWriteKillSwitches,
  type TenantLimits,
  type WriteKillSwitches,
} from './limits/index.js';
import { createLog, type GatewayLog, type LogSink } from './logging.js';
import { readOwnerOnlyFile } from './secretFile.js';
import { createGatewayListener } from './server.js';
import { createFairPlaces } from './pictures/fair-places.js';
import { countersAnswer } from './pictures/refusals.js';
import type { PrintsCheck } from './pictures/prints.js';
import { createReaderClient, type ReaderCall } from './pictures/reader-client.js';
import { askSafetyService, createNoAnswerCounter, type NoAnswerCounter } from './pictures/ask.js';
import { createRefusalCounters, type RefusalCounters } from './pictures/refusals.js';
import { SigV4Verifier } from './sigv4-verifier.js';
import { createInMemoryReplayGuard } from './replay.js';
import { createInMemoryUploadBindings } from './uploads.js';
import { UpstreamCredentials, createUpstream } from './upstream.js';

/** The largest key id or secret the storage service issues, with room to spare. */
/**
 * Picture bytes held whole in memory at once by the picture check, shared fairly: every picture is
 * read whole before the reader is asked, and its size is what it holds. Half the total to one customer.
 */
const PICTURE_HELD_BYTES = 256 * 1024 * 1024;
const PICTURE_HELD_BYTES_PER_CUSTOMER = PICTURE_HELD_BYTES / 2;
/**
 * The reader's places: its 2 files read at once and its 4 waiting. One customer holds at most 2 of
 * the 6 (not half, which is 3: with 3 a customer's queued file would hold a lane before another
 * customer's first, and that other customer would wait three picture times, not two).
 */
const READER_PLACES = 6;
const READER_PLACES_PER_CUSTOMER = 2;

export const UPSTREAM_SECRET_FILE_MAX_BYTES = 512;
export const TLS_KEY_FILE_MAX_BYTES = 16 * 1024;
/** A key id that no credential holds: the readiness check asks the store about it. */
export const READINESS_PROBE_KEY_ID = 'readiness-probe';
/** The admin interface takes a handful of callers; it needs no more connections than this. */
export const ADMIN_MAX_CONNECTIONS = 16;

export function limitsOf(config: GatewayConfig): {
  requestTimeoutMs: number;
  headersTimeoutMs: number;
  keepAliveTimeoutMs: number;
} {
  return {
    requestTimeoutMs: config.requestTimeoutMs,
    headersTimeoutMs: config.headersTimeoutMs,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
  };
}

export interface StartOptions {
  /** The process environment: only the master secret's file setting is read from it here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sink: LogSink;
  /** Test seam: the owner the pinned admin key files must have. Defaults to root. */
  readonly trustedUid?: number;
  /** Test seam: the admin interface's clock, in milliseconds. */
  readonly adminClock?: () => number;
  /** Test seam: a gate to use in place of the one built from the settings. */
  readonly limits?: TenantLimits;
  /** Test seam: how many accepted signatures the replay guard remembers. */
  readonly replayLimit?: number;
  /**
   * Test seam: the picture reader and the prints check to use in place of the
   * pool and of the safety service's answer (built from the socket setting when absent).
   */
  readonly reader?: ReaderCall;
  readonly printsCheck?: PrintsCheck;
  /** Test seam: how long a waiting upload holds on for a place, in milliseconds. */
  readonly uploadWaitMs?: number;
}

export interface RunningGateway {
  /** The tenant-facing server, exposed so a test can read the limits it was started with. */
  readonly tenantServer: Server;
  readonly address: AddressInfo;
  /** The write kill switches in force: the one place an operator's change reaches the running service. */
  readonly switches: WriteKillSwitches;
  readonly adminAddress?: AddressInfo;
  /** Present when the erasure caller is absent: how many requests naming it were refused. */
  readonly erasureRefusals?: { count(): number };
  /** Present when the picture check is on: the refusals by kind, and the no-answers of the safety service and the reader. */
  readonly pictureChecks?: {
    readonly refusals: RefusalCounters;
    readonly noAnswer: NoAnswerCounter;
    readonly readerNoAnswer: NoAnswerCounter;
  };
  /** Drains both listeners within the configured grace, closes the store, and reports whether it had to cut connections. */
  stop(): Promise<{ readonly forced: boolean }>;
}

export function secretText(path: string, label: string): string {
  const raw = readOwnerOnlyFile(path, {
    label,
    expectedUid: process.getuid?.() ?? -1,
    maxBytes: UPSTREAM_SECRET_FILE_MAX_BYTES,
    fail: (message) => new ConfigError(message),
  });
  const value = raw.toString('utf8').trim();
  raw.fill(0);
  if (value === '') throw new ConfigError(`${label} file is empty`);
  return value;
}

/** The admin callers' auth fragment: both paths spread it whole, so its fields cannot be dropped apart. */
export type AdminCallerAuth = Pick<AdminAuthDeps, 'callerKeys' | 'absentErasureCaller'>;

export interface AdminCallers {
  readonly auth: AdminCallerAuth;
  /** Present exactly when the erasure caller is absent: read back by a test or an operator. */
  readonly erasureRefusals?: { count(): number };
}

/**
 * Loads the admin callers' keys from the pinned file, and when the erasure
 * caller is absent, the counter that refuses and counts its requests. Both
 * start paths use it, so the two services hold their admin callers alike.
 */
export function adminCallers(
  admin: AdminConfig,
  log: GatewayLog,
  options: PinnedKeysOptions
): AdminCallers {
  const callerKeys = loadPinnedCallerKeys(admin.keysFile, {
    ...options,
    erasureCallerAbsent: admin.erasureCallerAbsent,
  });
  if (!admin.erasureCallerAbsent) return { auth: { callerKeys } };
  log.service({ event: 'service', message: 'no erasure caller is configured' });
  const absentErasureCaller = createAbsentErasureCaller((total) =>
    log.service({
      event: 'service',
      message: 'admin request refused: erasure caller is absent',
      detail: String(total),
    })
  );
  return { auth: { callerKeys, absentErasureCaller }, erasureRefusals: absentErasureCaller };
}

/** Builds the service from its configuration and starts listening. Opens nothing before the settings are checked. */
export async function startGateway(
  config: GatewayConfig,
  options: StartOptions
): Promise<RunningGateway> {
  // The state process has its own entry, its own store and its own keys; this one serves media only.
  if (config.profile !== 'media') {
    throw new ConfigError('this entry serves the media profile only; use the state entry');
  }
  const log = createLog(options.sink);
  const master = loadMasterSecret({ env: options.env });
  const upstreamCredentials = new UpstreamCredentials(
    secretText(config.upstream.keyIdFile, 'upstream key id'),
    secretText(config.upstream.secretFile, 'upstream secret')
  );
  const tls =
    config.tls === undefined
      ? undefined
      : {
          cert: readFileSync(config.tls.certFile),
          key: readOwnerOnlyFile(config.tls.keyFile, {
            label: 'TLS key',
            expectedUid: process.getuid?.() ?? -1,
            maxBytes: TLS_KEY_FILE_MAX_BYTES,
            fail: (message) => new ConfigError(message),
          }),
        };

  const swept = await sweepSpoolDir(config.spoolDir);
  if (swept > 0)
    log.service({
      event: 'service',
      message: 'removed leftover spool files',
      detail: String(swept),
    });

  const store = SqliteCredentialStore.open(
    config.storePath,
    MIGRATIONS_FOLDER,
    config.storeAnchorPath
  );
  const listeners: ManagedListener[] = [];
  try {
    const uploads = createInMemoryUploadBindings();
    const verifier = new SigV4Verifier({
      region: config.region,
      secrets: createSigningSecretSource(store, master),
    });
    // One window for both: the guard must remember a signature as long as the verifier would still accept it.
    const replay = createInMemoryReplayGuard({
      windowMs: verifier.clockWindowMs,
      ...(options.replayLimit === undefined ? {} : { limit: options.replayLimit }),
    });
    // A damaged switch file throws here and stops the start: opening writes an operator closed is the failure to avoid.
    const switches = createWriteKillSwitches(
      config.writeSwitchesFile === undefined ? {} : { path: config.writeSwitchesFile }
    );
    const limits =
      options.limits ??
      createTenantLimits({
        rate: createTenantRateLimiter({ default: config.tenantRate }),
        switches,
      });
    const upstream = createUpstream({
      endpoint: config.upstream.endpoint,
      region: config.upstream.region,
      credentials: upstreamCredentials,
      deadlineMs: config.upstream.deadlineMs,
      uploads,
      logger: log,
    });
    const readiness = async (): Promise<string | undefined> => {
      try {
        store.get(READINESS_PROBE_KEY_ID);
      } catch {
        return 'store';
      }
      try {
        await access(config.spoolDir, constants.W_OK);
      } catch {
        return 'spool';
      }
      return undefined;
    };

    // Everything below is built only when STORAGE_GATEWAY_PICTURE_CHECK is on; off, neither socket is ever opened.
    // A picture is read by the picture reader (its own program, over its socket), then asked of the safety service.
    // With the check on and no socket, nothing asks: the check then refuses every picture.
    const pictureChecks = config.pictureCheck
      ? {
          refusals: createRefusalCounters(),
          noAnswer: createNoAnswerCounter(),
          readerNoAnswer: createNoAnswerCounter(),
        }
      : undefined;
    const reader =
      options.reader ??
      (config.pictureCheck && config.pictureReader !== undefined
        ? createReaderClient({ socketPath: config.pictureReader.socketPath })
        : undefined);
    // At most this many pictures are held in memory at once; a picture past it is refused before it is read.
    const pictureGate = config.pictureCheck
      ? createFairPlaces({
          capacity: PICTURE_HELD_BYTES,
          perCustomer: PICTURE_HELD_BYTES_PER_CUSTOMER,
        })
      : undefined;
    const pictureReaderPlaces = config.pictureCheck
      ? createFairPlaces({ capacity: READER_PLACES, perCustomer: READER_PLACES_PER_CUSTOMER })
      : undefined;
    const printsCheck =
      options.printsCheck ??
      (config.pictureCheck && config.localAnswer !== undefined && pictureChecks !== undefined
        ? askSafetyService({
            socketPath: config.localAnswer.socketPath,
            timeoutMs: config.localAnswer.timeoutMs,
            counter: pictureChecks.noAnswer,
          })
        : undefined);
    const gateway = createGatewayListener(
      {
        verifier,
        credentials: store,
        upstream,
        log,
        spoolDir: config.spoolDir,
        ...(config.spoolThresholdBytes === undefined
          ? {}
          : { spoolThresholdBytes: config.spoolThresholdBytes }),
        maxBodyBytes: config.maxBodyBytes,
        pictureCheck: config.pictureCheck,
        ...(reader === undefined ? {} : { reader }),
        ...(printsCheck === undefined ? {} : { printsCheck }),
        pictureDeadlineMs: config.pictureDeadlineMs,
        ...(pictureChecks === undefined
          ? {}
          : {
              pictureCounts: pictureChecks.refusals,
              readerNoAnswer: pictureChecks.readerNoAnswer,
            }),
        ...(pictureGate === undefined ? {} : { pictureGate }),
        ...(pictureReaderPlaces === undefined ? {} : { pictureReaderPlaces }),
        maxConcurrentUploads: config.maxConcurrentUploads,
        maxConcurrentUploadsPerTenant: config.maxConcurrentUploadsPerTenant,
        ...(options.uploadWaitMs === undefined ? {} : { uploadWaitMs: options.uploadWaitMs }),
        replay,
        limits,
        readiness,
      },
      {
        ...limitsOf(config),
        maxConnections: config.maxConnections,
        holdContinue: true,
        ...(tls === undefined ? {} : { tls }),
      }
    );
    listeners.push(gateway);

    let adminListener: ManagedListener | undefined;
    let erasureRefusals: { count(): number } | undefined;
    if (config.admin !== undefined) {
      const clock = options.adminClock ?? Date.now;
      const callers = adminCallers(
        config.admin,
        log,
        options.trustedUid === undefined ? {} : { trustedUid: options.trustedUid }
      );
      erasureRefusals = callers.erasureRefusals;
      const admin = createAdminInterface({
        auth: {
          ...callers.auth,
          replayWindowSeconds: config.admin.replayWindowSeconds,
          nonces: createInMemoryNonceStore(),
          processStartSeconds: Math.floor(clock() / 1000),
          nowMs: clock,
        },
        store,
        master,
        logger: log,
      });
      const counters = pictureChecks;
      adminListener = createManagedListener(
        createAdminHandler(
          admin,
          counters === undefined ? undefined : () => countersAnswer(counters.refusals)
        ),
        {
          ...limitsOf(config),
          maxConnections: ADMIN_MAX_CONNECTIONS,
          ...(tls === undefined ? {} : { tls }),
        }
      );
      listeners.push(adminListener);
    }

    const address = await gateway.listen(config.listen.host, config.listen.port);
    const adminAddress =
      adminListener === undefined || config.admin === undefined
        ? undefined
        : await adminListener.listen(config.admin.host, config.admin.port);
    log.service({ event: 'service', message: 'listening', detail: String(address.port) });

    let stopping: Promise<{ forced: boolean }> | undefined;
    return {
      tenantServer: gateway.server,
      switches,
      address,
      ...(adminAddress === undefined ? {} : { adminAddress }),
      ...(erasureRefusals === undefined ? {} : { erasureRefusals }),
      ...(pictureChecks === undefined ? {} : { pictureChecks }),
      stop() {
        stopping ??= (async () => {
          log.service({ event: 'service', message: 'draining' });
          const results = await Promise.all(listeners.map((l) => l.stop(config.shutdownGraceMs)));
          store.close();
          const forced = results.some((r) => r.forced);
          log.service({
            event: 'service',
            message: forced ? 'stopped, connections cut' : 'stopped',
          });
          return { forced };
        })();
        return stopping;
      },
    };
  } catch (error) {
    await Promise.all(listeners.map((l) => l.stop(0)));
    store.close();
    throw error;
  }
}
