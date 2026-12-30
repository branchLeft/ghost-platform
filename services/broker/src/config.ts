import { readFileSync } from 'node:fs';
import type { EmailAddress, ZoneConfig } from '@branchleft/ghost-platform-render-core';
import { ownerDueDiligenceEmailFromEnv } from './ownerDueDiligence.js';
import type { WrapperConfig } from './wrapper.js';

export interface BrokerConfig {
  readonly port: number;
  readonly host: string;
  /** The shared slots file the demo-gate also reads (host -> gate hash). */
  readonly slotsPath: string;
  /** The broker's own lease directory -- `render-core`'s `leaseRecordFileName`. */
  readonly leaseDir: string;
  /** Where this service persists each slot's coarse phase between requests. */
  readonly stateDir: string;
  /** The directory holding one drain-flag file per (slot, colour). */
  readonly drainFlagDir: string;
  /** Root of the per-slot, root-owned directories `/reconcile` writes rendered artefacts into. */
  readonly slotDirBase: string;
  /** Where `/image` spools a pushed tar while its digest is checked -- distinct from every slot's own directory. */
  readonly imageTmpDir: string;
  /** `/image` refuses a declared `x-image-size` above this before reading a single byte. */
  readonly imageMaxBytes: number;
  /** Ed25519 public key the caller's (portal/reaper/harness) requests are verified against. */
  readonly verifyKey: Buffer;
  /** Optional second key, accepted only on POST /image (see AuthDeps.imageVerifyKey). */
  readonly imageVerifyKey?: Buffer;
  /** Optional route-specific key, accepted only on the promotion routes (see AuthDeps.promotionVerifyKey). */
  readonly promotionVerifyKey?: Buffer;
  /** How old a request's timestamp may be before it is refused as stale. */
  readonly replayWindowSeconds: number;
  /** The forced-command wrapper LLD-2 §02 enumerates in sudoers -- overridable so a sandbox can substitute a non-privileged stand-in. */
  readonly wrapperCommand: string;
  /** Prepended to `wrapperCommand`'s argv -- `sudo` in production, empty in a sandbox that runs the stand-in directly. */
  readonly wrapperPrefix: readonly string[];
  readonly wrapperTimeoutMs: number;
  /** The longer bound `detach` runs under: it hashes a whole tenancy. */
  readonly wrapperDetachTimeoutMs: number;
  readonly zones: ZoneConfig;
  /** The machine's hop group gid, read from `BROKER_VERDICT_HOP_GID` (see `verdictHopGidFromEnv`). */
  readonly verdictHopGid: number;
  /**
   * The closed set of legal slot literals -- LLD-2 §02's whole point is
   * that this set is finite and known before any request arrives, mirrored
   * from `demo-host/provision/render_slot_sudoers.py`'s `SLOT_NAMES`
   * (kept as a separate literal set deliberately: that file enumerates
   * sudoers, this one enumerates what an HTTP caller may address, and nothing
   * here reads that Python file at runtime).
   */
  readonly slotLiterals: readonly string[];
  /** How long `GET /drain` holds an open request with nothing to hand over. */
  readonly drainPollTimeoutMs: number;
  /** How long `POST /demo-drain` waits for the colour's sidecar to report drained. */
  readonly drainConfirmTimeoutMs: number;
  /** How long a drain waits after both colours report closed; must exceed the edge's health interval. */
  readonly drainEdgeGraceMs: number;
  readonly healthCheckTimeoutMs: number;
  /** How long a colour swap waits for the freshly started colour to answer 200 before giving up on it. */
  readonly ghostReadyPollTimeoutMs: number;
  /**
   * `healthPortBase + Number(slot)` is this slot's sidecar health port --
   * incidental (LLD-2 §01's figcaption: "the uid base and the port base are
   * all arbitrary within their constraints"), mirrored here rather than
   * computed from `render-core`, which has no slot concept of its own and
   * reads `uid`/`ports` straight off the descriptor -- the slot -> port
   * mapping stays owned by `slotPorts.ts`, in this service.
   */
  readonly healthPortBase: number;
  /** `appPortBase + Number(slot)*2 (+1 for colour b)` -- see `slotPorts.ts`. */
  readonly appPortBase: number;
  /**
   * `uidBase + Number(slot)` is this slot's reserved uid -- incidental in the
   * exact base (LLD-2 §01's figcaption again), mirrored here for the same
   * reason `healthPortBase` is: no package yet owns the slot -> uid mapping.
   * See `slotPorts.ts`'s `slotUid`.
   */
  readonly uidBase: number;
  /**
   * Captured once, at config load (server start), never from a request or
   * the caller's clock. A signed request whose timestamp predates this
   * process refuses regardless of the replay window: a restart is not the
   * discontinuity a shorter-than-restart-time window would otherwise rely
   * on to invalidate a captured request (see `auth.ts`).
   */
  readonly processStartSeconds: number;
  readonly nowMs: () => number;
  /**
   * Absent by default. `services/demo-gate`'s own counter directory
   * (`GATE_TRAFFIC_COUNTER_DIR`) -- read-only from here. Unset means
   * `attemptStopOldColour` always reads a real-traffic count of `0` and
   * therefore always refuses to stop the old colour: the same fail-closed
   * posture `createSudoEmailBatchChecker` takes on any wrapper error
   * (`emailBatchChecker.ts`), not `requireEnv`'d because an unset value
   * degrades one new check rather than the whole service's ability to
   * start.
   */
  readonly trafficCounterDir?: string;
}

/** The host's slot allocation when no BROKER_*_BASE is set: slot N's uid is 30001+N, app ports 9300+2N (+1 for colour b), health 10100+N. */
export const DEFAULT_UID_BASE = 30001;
export const DEFAULT_APP_PORT_BASE = 9300;
export const DEFAULT_HEALTH_PORT_BASE = 10100;

export type BrokerEnv = Record<string, string | undefined>;

function requireEnv(env: BrokerEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function positiveInteger(env: BrokerEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max) {
    throw new Error(`${name} must be a whole number between 1 and ${max}`);
  }
  return Number(raw);
}

/**
 * The one place `BROKER_DEMO_ZONE`/`BROKER_PLATFORM_ZONE`/`BROKER_OWNED_DOMAINS`/
 * `BROKER_DEMO_MAIL_DOMAIN` are read. Exported so
 * a plugin loaded by `loadPlugin` (which only ever
 * `import()`s a module path and reads its default export -- it has no
 * channel to receive `BrokerConfig.zones` directly) can call the exact
 * same parsing this module uses, rather than keeping its own copy that
 * could drift from it.
 */
export function zonesFromEnv(env: BrokerEnv): ZoneConfig {
  return {
    demoZone: requireEnv(env, 'BROKER_DEMO_ZONE'),
    platformZone: requireEnv(env, 'BROKER_PLATFORM_ZONE'),
    ownedDomains: requireEnv(env, 'BROKER_OWNED_DOMAINS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    demoMailDomain: requireEnv(env, 'BROKER_DEMO_MAIL_DOMAIN'),
  };
}

/**
 * The one place `BROKER_VERDICT_HOP_GID` is read. It is the machine's hop group, a public
 * numeric gid (not a secret). It has no default: an unset or malformed value throws, so a
 * render that names the production verdict source cannot proceed on a guessed group. Exported
 * for the same reason as `zonesFromEnv`: `renderCorePlugin.ts` is loaded by `loadPlugin` and
 * never receives a `BrokerConfig`.
 */
export function verdictHopGidFromEnv(env: BrokerEnv): number {
  const raw = requireEnv(env, 'BROKER_VERDICT_HOP_GID');
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new Error('BROKER_VERDICT_HOP_GID must be a whole number from 1 to 2147483647');
  }
  return Number(raw);
}

/**
 * The one place `BROKER_WRAPPER_COMMAND`/`BROKER_WRAPPER_PREFIX`/
 * `BROKER_WRAPPER_TIMEOUT_MS` are read -- `loadConfig` calls it for
 * `BrokerConfig.wrapperCommand`/`wrapperPrefix`/`wrapperTimeoutMs`, and
 * `plugins/dockerImageLoader.ts` calls it too (the same reason
 * `zonesFromEnv` above is exported rather than re-read: a plugin loaded by
 * `loadPlugin` never receives a `BrokerConfig` directly, so the choice is
 * one shared parser or two copies that can drift).
 */
export function wrapperConfigFromEnv(env: BrokerEnv): WrapperConfig {
  const wrapperPrefixRaw = env.BROKER_WRAPPER_PREFIX;
  return {
    command: env.BROKER_WRAPPER_COMMAND || '/usr/local/sbin/branchleft-slot',
    prefix:
      wrapperPrefixRaw === undefined ? ['sudo', '-n'] : wrapperPrefixRaw.split(' ').filter(Boolean),
    timeoutMs: positiveInteger(env, 'BROKER_WRAPPER_TIMEOUT_MS', 30_000, 300_000),
    detachTimeoutMs: positiveInteger(env, 'BROKER_WRAPPER_DETACH_TIMEOUT_MS', 600_000, 3_600_000),
  };
}

export interface AdminApiConfig {
  /** Holds one private folder per slot, each with that slot's Ghost access key. */
  readonly keyDir: string;
  /** How long to wait for a freshly started Ghost to answer its Admin API. */
  readonly readyTimeoutMs: number;
  readonly zones: ZoneConfig;
  /** The owner, who is a reader of every demo (`OWNER_DUE_DILIGENCE_EMAIL`). Never logged. */
  readonly ownerReader: EmailAddress;
}

/**
 * What the Ghost admin client plugin reads. `BROKER_ADMIN_KEY_DIR` has no
 * default: it holds credentials, so an unset value refuses to start. So does
 * `OWNER_DUE_DILIGENCE_EMAIL`: a broker that cannot add the owner as a reader
 * would create demos the owner cannot inspect.
 */
export function adminApiConfigFromEnv(env: BrokerEnv): AdminApiConfig {
  return {
    keyDir: requireEnv(env, 'BROKER_ADMIN_KEY_DIR'),
    readyTimeoutMs: positiveInteger(env, 'BROKER_GHOST_READY_TIMEOUT_MS', 30_000, 300_000),
    zones: zonesFromEnv(env),
    ownerReader: ownerDueDiligenceEmailFromEnv(env),
  };
}

/**
 * Every input that decides who may cause a side effect has no default: the
 * verify key, the slots path and the lease/state/drain-flag directories. An
 * unset value refuses to start rather than guessing -- the same posture
 * `services/demo-gate`'s config takes for the same reason.
 */
export function loadConfig(
  env: BrokerEnv,
  readKey: (path: string) => Buffer = (path) => readFileSync(path)
): BrokerConfig {
  const verifyKey = readKey(requireEnv(env, 'BROKER_VERIFY_KEY_FILE'));
  if (verifyKey.length !== 32) {
    // A raw Ed25519 public key is exactly 32 bytes; anything else is a
    // format mistake (PEM, the wrong key) that must not silently verify
    // against a truncated or padded comparison.
    throw new Error(
      'BROKER_VERIFY_KEY_FILE must hold exactly 32 raw bytes (an Ed25519 public key)'
    );
  }
  const imageVerifyKey = env.BROKER_IMAGE_VERIFY_KEY_FILE
    ? readKey(env.BROKER_IMAGE_VERIFY_KEY_FILE)
    : undefined;
  if (imageVerifyKey !== undefined && imageVerifyKey.length !== 32) {
    throw new Error('BROKER_IMAGE_VERIFY_KEY_FILE must hold exactly 32 raw bytes');
  }
  const promotionVerifyKey = env.BROKER_PROMOTION_VERIFY_KEY_FILE
    ? readKey(env.BROKER_PROMOTION_VERIFY_KEY_FILE)
    : undefined;
  if (promotionVerifyKey !== undefined && promotionVerifyKey.length !== 32) {
    throw new Error('BROKER_PROMOTION_VERIFY_KEY_FILE must hold exactly 32 raw bytes');
  }
  const wrapper = wrapperConfigFromEnv(env);
  return {
    port: positiveInteger(env, 'PORT', 8090, 65535),
    host: env.LISTEN_HOST || '127.0.0.1',
    slotsPath: requireEnv(env, 'BROKER_SLOTS_FILE'),
    leaseDir: requireEnv(env, 'BROKER_LEASE_DIR'),
    stateDir: requireEnv(env, 'BROKER_STATE_DIR'),
    drainFlagDir: requireEnv(env, 'BROKER_DRAIN_FLAG_DIR'),
    slotDirBase: requireEnv(env, 'BROKER_SLOT_DIR_BASE'),
    imageTmpDir: requireEnv(env, 'BROKER_IMAGE_TMP_DIR'),
    imageMaxBytes: positiveInteger(
      env,
      'BROKER_IMAGE_MAX_BYTES',
      4 * 1024 * 1024 * 1024,
      16 * 1024 * 1024 * 1024
    ),
    verifyKey,
    ...(imageVerifyKey === undefined ? {} : { imageVerifyKey }),
    ...(promotionVerifyKey === undefined ? {} : { promotionVerifyKey }),
    replayWindowSeconds: positiveInteger(env, 'BROKER_REPLAY_WINDOW_SECONDS', 60, 3600),
    wrapperCommand: wrapper.command,
    wrapperPrefix: wrapper.prefix,
    wrapperTimeoutMs: wrapper.timeoutMs,
    wrapperDetachTimeoutMs: wrapper.detachTimeoutMs ?? wrapper.timeoutMs,
    zones: zonesFromEnv(env),
    verdictHopGid: verdictHopGidFromEnv(env),
    slotLiterals: (env.BROKER_SLOT_LITERALS ?? '0,1,2,3,4,5,6')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    drainPollTimeoutMs: positiveInteger(env, 'BROKER_DRAIN_POLL_TIMEOUT_MS', 30_000, 120_000),
    drainConfirmTimeoutMs: positiveInteger(env, 'BROKER_DRAIN_CONFIRM_TIMEOUT_MS', 30_000, 120_000),
    drainEdgeGraceMs: positiveInteger(env, 'BROKER_DRAIN_EDGE_GRACE_MS', 4_000, 60_000),
    healthCheckTimeoutMs: positiveInteger(env, 'BROKER_HEALTH_TIMEOUT_MS', 2_000, 30_000),
    ghostReadyPollTimeoutMs: positiveInteger(env, 'BROKER_GHOST_READY_TIMEOUT_MS', 30_000, 300_000),
    healthPortBase: positiveInteger(
      env,
      'BROKER_HEALTH_PORT_BASE',
      DEFAULT_HEALTH_PORT_BASE,
      65000
    ),
    appPortBase: positiveInteger(env, 'BROKER_APP_PORT_BASE', DEFAULT_APP_PORT_BASE, 65000),
    uidBase: positiveInteger(env, 'BROKER_UID_BASE', DEFAULT_UID_BASE, 65000),
    processStartSeconds: Math.floor(Date.now() / 1000),
    nowMs: () => Date.now(),
    trafficCounterDir: env.BROKER_TRAFFIC_COUNTER_DIR || undefined,
  };
}
