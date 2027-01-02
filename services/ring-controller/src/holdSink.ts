import { isAbsolute, join } from 'node:path';
import { removeStaleTemps } from './atomicFile.js';
import { writeHoldGauge } from './holdGauge.js';
import {
  createFileHoldRecordStore,
  holdKey,
  type HoldRecord,
  type HoldRecordStore,
} from './holdRecordStore.js';
import {
  createGitHubAppHoldFiler,
  createUnconfiguredHoldFiler,
  type HoldFiler,
} from './holdFiler.js';
import type { Held } from './ringController.js';

/**
 * The hold sink: `RingControllerDependencies.hold`. `hold()` resolves only
 * after the hold is a durable record on this host and the gauge that raises
 * the alert has been written, in that order. It never waits on the tracker:
 * filing is `fileUnfiled()`, which a tick calls at its start and its end, and
 * which retries every record with no filed item. A hold is never a page.
 */

export interface HoldSinkOptions {
  readonly store: HoldRecordStore;
  /** The directory `node_exporter` reads textfiles from; it must already exist. */
  readonly gaugeDir: string;
  readonly filer: HoldFiler;
  readonly clock: { now(): number };
}

export interface FileUnfiledResult {
  /** Records that now have a filed item, new or found. */
  readonly filed: number;
  /** Records still unfiled after this call, each retried at the next. */
  readonly failed: number;
}

export interface HoldSink {
  hold(held: Held): Promise<void>;
  /** Retries every unfiled record, then refreshes the gauge. Never throws for a filing failure. */
  fileUnfiled(): Promise<FileUnfiledResult>;
  /** Marks every open hold on `digest` resolved, so the gauge stops reporting it. Returns how many. */
  resolve(digest: string): Promise<number>;
}

/**
 * The code of a filer's refusal, or undefined for anything else. Matched by name and code rather than
 * by class, so an error from another copy of the filer module still counts.
 */
function filingCode(error: unknown): string | undefined {
  const e = error as { name?: unknown; code?: unknown } | null;
  return e?.name === 'HoldFilingError' && typeof e.code === 'string' ? e.code : undefined;
}

export function createHoldSink(options: HoldSinkOptions): HoldSink {
  const { store, gaugeDir, filer, clock } = options;

  // Each call reads and rewrites whole records, so calls on one sink run one at a time. A filing in
  // flight cannot then drop a resolve that lands during it, or the reverse. Calls from another
  // process are not covered: the tick wiring must keep them sequential.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  // The gauge counts what the store can read and how many files it cannot: one corrupt record is
  // an alert of its own and never stops the open-hold series from updating.
  async function publish(): Promise<void> {
    const { records, unreadable } = await store.scan();
    await removeStaleTemps(gaugeDir);
    await writeHoldGauge(gaugeDir, records, clock.now(), unreadable);
  }

  async function hold(held: Held): Promise<void> {
    const key = holdKey(held);
    const existing = await store.read(key);
    if (existing === undefined) {
      const record: HoldRecord = {
        schema: 1,
        key,
        digest: held.digest,
        releaseVersion: held.version,
        reason: held.reason,
        ring: held.at,
        ...(held.tenantId === undefined ? {} : { tenantId: held.tenantId }),
        raisedAt: clock.now(),
        attempts: 0,
      };
      await store.write(record);
    } else if (existing.resolvedAt !== undefined) {
      const { resolvedAt: _resolvedAt, ...reopened } = existing;
      await store.write(reopened);
    }
    await publish();
  }

  async function fileUnfiled(): Promise<FileUnfiledResult> {
    let filed = 0;
    let failed = 0;
    // A corrupt record cannot be filed; it is counted by the gauge, and the rest are still filed.
    for (const record of (await store.scan()).records) {
      if (record.filed !== undefined) continue;
      // A create whose answer was lost: an item may exist, so it is never created again.
      if (record.attemptedAt !== undefined) {
        failed += 1;
        continue;
      }
      const marked: HoldRecord = { ...record, attemptedAt: clock.now() };
      await store.write(marked);
      try {
        const item = await filer.file(record);
        const { lastFailure: _lastFailure, attemptedAt: _attemptedAt, ...rest } = record;
        await store.write({
          ...rest,
          attempts: record.attempts + 1,
          filed: { number: item.number, url: item.url, at: clock.now() },
        });
        filed += 1;
      } catch (error) {
        failed += 1;
        const code = filingCode(error);
        if (code === undefined || code === 'create-unanswered') {
          await store.write({
            ...marked,
            attempts: record.attempts + 1,
            lastFailure: 'unanswered',
          });
        } else {
          // A definite refusal: nothing was created, so the next tick may try again.
          await store.write({ ...record, attempts: record.attempts + 1, lastFailure: code });
        }
      }
    }
    await publish();
    return { filed, failed };
  }

  async function resolve(digest: string): Promise<number> {
    let count = 0;
    for (const record of (await store.scan()).records) {
      if (record.digest === digest && record.resolvedAt === undefined) {
        await store.write({ ...record, resolvedAt: clock.now() });
        count += 1;
      }
    }
    await publish();
    return count;
  }

  return {
    hold: (held) => serial(() => hold(held)),
    fileUnfiled: () => serial(fileUnfiled),
    resolve: (digest) => serial(() => resolve(digest)),
  };
}

/** The host inputs the sink reads. The role that delivers them is `shared-infra`'s. */
export const HOLD_ENV = {
  stateDir: 'RING_CONTROLLER_STATE_DIR',
  gaugeDir: 'RING_CONTROLLER_HOLD_GAUGE_DIR',
  appId: 'RING_CONTROLLER_HOLD_APP_ID',
  installationId: 'RING_CONTROLLER_HOLD_APP_INSTALLATION_ID',
  appKeyFile: 'RING_CONTROLLER_HOLD_APP_KEY_FILE',
} as const;

/** The subdirectory of the state directory the hold records are kept in. */
export const HOLD_RECORD_DIR = 'holds';

/** A hold-sink host input is unset, empty or not absolute. Names the input, never a value. */
export class HoldSinkConfigError extends Error {
  constructor(readonly variable: string) {
    super(`${variable} is missing or refused`);
    this.name = 'HoldSinkConfigError';
  }
}

function required(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  path: boolean
): string {
  const value = env[name];
  if (value === undefined || value === '' || (path && !isAbsolute(value))) {
    throw new HoldSinkConfigError(name);
  }
  return value;
}

/**
 * Builds the sink from the host's environment. The App key is a path, read
 * when an item is filed and never here, so a host with no key yet still
 * raises holds (recorded, alerted) and files them once the key is placed.
 */
export function createHoldSinkFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  clock: { now(): number } = { now: Date.now },
  fetchImpl?: typeof fetch
): HoldSink {
  const stateDir = required(env, HOLD_ENV.stateDir, true);
  // Unconfigured is decided by the two ids alone: the host renders the key file path even with no
  // App, so its value says nothing. Both ids empty is a valid host state: holds are recorded and
  // alerted, and nothing is filed. Exactly one id set is a mistake, and it throws naming the other.
  const unconfigured = [HOLD_ENV.appId, HOLD_ENV.installationId].every(
    (name) => (env[name] ?? '') === ''
  );
  return createHoldSink({
    store: createFileHoldRecordStore(join(stateDir, HOLD_RECORD_DIR)),
    gaugeDir: required(env, HOLD_ENV.gaugeDir, true),
    filer: unconfigured
      ? createUnconfiguredHoldFiler()
      : createGitHubAppHoldFiler(
          {
            appId: required(env, HOLD_ENV.appId, false),
            installationId: required(env, HOLD_ENV.installationId, false),
            keyPath: required(env, HOLD_ENV.appKeyFile, true),
          },
          fetchImpl === undefined ? {} : { fetch: fetchImpl }
        ),
    clock,
  });
}
