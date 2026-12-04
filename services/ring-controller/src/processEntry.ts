import type { RingBakeConfig } from './rings.js';
import {
  runRelease,
  type Release,
  type ReleaseOutcome,
  type RingControllerDependencies,
} from './ringController.js';
import type { ReleaseProgressStore } from './releaseProgress.js';
import { runReleaseTick, type TickDependencies, type TickOutcome } from './releaseTick.js';
import type { ModelFreeEnvironment } from './modelFreeEnvironment.js';
import { acquireProcessLock, type ProcessLockOptions } from './processLock.js';

/**
 * The one read of the process environment in this package. Both process
 * entries take their environment from here: the release controller hands it to
 * `runRelease` as it stands, and the host entry reads its configuration from
 * it. A caller cannot pass a scrubbed environment while the process itself
 * holds a model key, because it passes none.
 */
const env: ModelFreeEnvironment = process.env;

/** The process environment, as the one process entry reads it. */
export function processEnvironment(): ModelFreeEnvironment {
  return env;
}

export function runReleaseFromProcess(
  release: Release,
  deps: RingControllerDependencies,
  config: RingBakeConfig
): Promise<ReleaseOutcome> {
  return runRelease(release, deps, config, env);
}

/**
 * One tick of a release, from the process's own environment: the entry the unit runs.
 * The process lock is held for the whole tick, so a second tick on this machine
 * is refused (`ProcessLockHeldError`) before it reads the progress file, and two
 * overlapping ticks cannot both read a tenant as pending and bump it twice.
 */
export async function runReleaseTickFromProcess(
  release: Release,
  deps: TickDependencies,
  config: RingBakeConfig,
  store: ReleaseProgressStore,
  lock: ProcessLockOptions = {}
): Promise<TickOutcome> {
  const held = await acquireProcessLock(lock);
  try {
    return await runReleaseTick(release, deps, config, env, store);
  } finally {
    await held.release();
  }
}
