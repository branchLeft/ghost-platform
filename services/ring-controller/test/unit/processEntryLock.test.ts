/**
 * Two ticks at once, against one progress file, through the tick's process
 * entry. Each tick is its own store instance, as two processes would be. The
 * second is refused by the process lock before it reads the file, and exactly
 * one bump is recorded for the tenant.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { MODEL_ENV_PREFIXES, MODEL_ENV_SUFFIXES } from '../../src/modelFreeEnvironment.js';
import { runReleaseTickFromProcess } from '../../src/processEntry.js';
import { ProcessLockHeldError } from '../../src/processLock.js';
import {
  PROGRESS_FORMAT,
  createFileReleaseProgressStore,
  serialiseProgress,
  type ReleaseProgress,
  type ReleaseProgressStore,
} from '../../src/releaseProgress.js';
import { DEFAULT_BAKE_MS, type RingBakeConfig } from '../../src/rings.js';
import { makeFleet, memoryStore, RELEASE } from './helpers/fakeFleet.js';

const BAKES: RingBakeConfig = {
  'slot-0': { bakeMs: DEFAULT_BAKE_MS['slot-0'] },
  demos: { bakeMs: DEFAULT_BAKE_MS.demos },
  entry: { bakeMs: DEFAULT_BAKE_MS.entry },
  professional: { bakeMs: DEFAULT_BAKE_MS.professional },
};

const START_MS = 1_000_000;
const BARRIER_MS = 300;
const TENANT = 'canary-mysql';

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  vi.restoreAllMocks();
});

/** Clears any model credential on the machine running the test, so the environment check cannot be the reason. */
function clearModelEnv(): void {
  vi.stubEnv('PATH', '/nonexistent-ring-controller-test-path');
  for (const name of Object.keys(process.env)) {
    const upper = name.toUpperCase();
    if (
      MODEL_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix)) ||
      MODEL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      vi.stubEnv(name, undefined);
    }
  }
}

/** The progress a release is in when its one tenant is about to be bumped. */
function readyToBump(): ReleaseProgress {
  return {
    format: PROGRESS_FORMAT,
    seq: 1,
    digest: RELEASE.digest,
    version: RELEASE.version,
    phase: 'ring-bump',
    ringIndex: 0,
    mysqlCanaryReady: false,
    ringStartedAt: START_MS,
    members: [{ tenantId: TENANT, engine: 'mysql', bump: 'pending', promotion: 'pending' }],
  };
}

/**
 * Each tick reads the file, then waits until both have read it (or a short
 * timeout, for the one a lock refuses before it gets here) before either
 * saves. Without the lock, both read `pending` and both bump.
 */
function sharedRead(store: ReleaseProgressStore, arrivals: { n: number }): ReleaseProgressStore {
  return {
    save: (progress) => store.save(progress),
    load: async () => {
      const read = await store.load();
      arrivals.n += 1;
      const until = Date.now() + BARRIER_MS;
      while (arrivals.n < 2 && Date.now() < until) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      return read;
    },
  };
}

describe('runReleaseTickFromProcess under the process lock', () => {
  it('refuses a second tick started at once, and records exactly one bump for the tenant', async () => {
    clearModelEnv();
    const dir = await makeTempDir('rc-tick-lock-');
    const progressPath = join(dir, 'progress.json');
    await writeFile(progressPath, serialiseProgress(readyToBump()), 'utf8');
    const lock = { path: join(dir, 'lock.sock') };
    const tenants = memoryStore();
    const arrivals = { n: 0 };

    const fleets = [
      makeFleet({ startMs: START_MS, store: tenants }),
      makeFleet({ startMs: START_MS, store: tenants }),
    ];
    const ticks = fleets.map((fleet) =>
      runReleaseTickFromProcess(
        RELEASE,
        fleet.deps,
        BAKES,
        sharedRead(createFileReleaseProgressStore(progressPath), arrivals),
        lock
      )
    );
    const settled = await Promise.allSettled(ticks);

    const refused = settled.filter((s) => s.status === 'rejected');
    const ran = settled.filter((s) => s.status === 'fulfilled');
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(ProcessLockHeldError);
    expect(ran).toHaveLength(1);
    expect(fleets.reduce((sum, f) => sum + f.calls.newBump, 0)).toBe(1);
    const saved = createFileReleaseProgressStore(progressPath);
    const after = await saved.load();
    expect(after?.members[0]?.bump).toBe('done');
  });
});
