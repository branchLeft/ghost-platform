import { isAbsolute, join } from 'node:path';
import { writeHoldGauge } from './holdGauge.js';
import {
  createFileHoldRecordStore,
  holdKey,
  type HoldRecord,
  type HoldRecordStore,
} from './holdRecordStore.js';
import { createGitHubAppHoldFiler, HoldFilingError, type HoldFiler } from './holdFiler.js';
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

export function createHoldSink(options: HoldSinkOptions): HoldSink {
  const { store, gaugeDir, filer, clock } = options;

  async function publish(): Promise<void> {
    await writeHoldGauge(gaugeDir, await store.list(), clock.now());
  }

  return {
    async hold(held) {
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
    },

    async fileUnfiled() {
      let filed = 0;
      let failed = 0;
      for (const record of await store.list()) {
        if (record.filed !== undefined) continue;
        try {
          const item = await filer.file(record);
          const { lastFailure: _lastFailure, ...rest } = record;
          await store.write({
            ...rest,
            attempts: record.attempts + 1,
            filed: { number: item.number, url: item.url, at: clock.now() },
          });
          filed += 1;
        } catch (error) {
          failed += 1;
          const code = error instanceof HoldFilingError ? error.code : 'unexpected';
          await store.write({ ...record, attempts: record.attempts + 1, lastFailure: code });
        }
      }
      await publish();
      return { filed, failed };
    },

    async resolve(digest) {
      let count = 0;
      for (const record of await store.list()) {
        if (record.digest === digest && record.resolvedAt === undefined) {
          await store.write({ ...record, resolvedAt: clock.now() });
          count += 1;
        }
      }
      await publish();
      return count;
    },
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
  return createHoldSink({
    store: createFileHoldRecordStore(join(stateDir, HOLD_RECORD_DIR)),
    gaugeDir: required(env, HOLD_ENV.gaugeDir, true),
    filer: createGitHubAppHoldFiler(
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
