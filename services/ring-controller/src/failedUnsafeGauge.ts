import { join } from 'node:path';
import { writeFileAtomic } from './atomicFile.js';

/**
 * The failed-unsafe gauge, in the Prometheus textfile format `node_exporter`
 * reads, written beside the hold gauge. A tenant the bump state machine ends in
 * `failed-unsafe` is one the controller could neither verify nor undo, so a
 * person must act. The gauge is written before the one page is sent, and a
 * clean revert never reaches `page()`, so it never writes this file.
 *
 * Two families, both labelled by ring only, since a reason or a tenant id
 * could carry free text or a customer's identity:
 *
 * - `ring_controller_tenant_failed_unsafe`: 1 while a failed-unsafe page has
 *   been raised at the ring.
 * - `ring_controller_tenant_failed_unsafe_first_timestamp_seconds`: when the
 *   latest failure was raised. The alert rule pages only within 45 minutes of
 *   this, so a retried page does not page a second time. Cleared once resolved.
 */

export const FAILED_UNSAFE_GAUGE_FILE_NAME = 'ring_controller_failed_unsafe.prom';
export const FAILED_UNSAFE_METRIC = 'ring_controller_tenant_failed_unsafe';
export const FAILED_UNSAFE_FIRST_SEEN_METRIC = 'ring_controller_tenant_failed_unsafe_first_timestamp_seconds';

const RING_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class FailedUnsafeGaugeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FailedUnsafeGaugeConfigError';
  }
}

/** The whole file for `firstSeen` (ring to Unix seconds), with both families' headers, so a ring with no entry leaves no series. */
export function renderFailedUnsafeGauge(firstSeen: ReadonlyMap<string, number>): string {
  const rings = [...firstSeen.keys()].sort();
  const lines = [
    `# HELP ${FAILED_UNSAFE_METRIC} A tenant is failed-unsafe at this ring: a page was raised.`,
    `# TYPE ${FAILED_UNSAFE_METRIC} gauge`,
    ...rings.map((ring) => `${FAILED_UNSAFE_METRIC}{ring="${ring}"} 1`),
    `# HELP ${FAILED_UNSAFE_FIRST_SEEN_METRIC} When the failed-unsafe page was first raised at this ring, in Unix seconds.`,
    `# TYPE ${FAILED_UNSAFE_FIRST_SEEN_METRIC} gauge`,
    ...rings.map((ring) => `${FAILED_UNSAFE_FIRST_SEEN_METRIC}{ring="${ring}"} ${firstSeen.get(ring)}`),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Raises the gauge for `ring` with the time this failure was raised. Every
 * failure writes a new time, so a later failure at the same ring gets its own
 * page window. One ring per gauge directory: a host runs one ring.
 */
export async function markFailedUnsafe(dir: string, ring: string, nowMs: number): Promise<void> {
  if (!RING_PATTERN.test(ring)) {
    throw new FailedUnsafeGaugeConfigError(`ring label "${ring}" is not a plain ring name`);
  }
  await writeFileAtomic(
    join(dir, FAILED_UNSAFE_GAUGE_FILE_NAME),
    renderFailedUnsafeGauge(new Map([[ring, Math.floor(nowMs / 1000)]])),
    0o644
  );
}

/**
 * Removes the series once the failed-unsafe condition has cleared (the tenant
 * is resolved), so the rule stops seeing it. Headers stay, so the file still
 * parses. Not yet called by the host entry.
 */
export async function clearFailedUnsafe(dir: string): Promise<void> {
  await writeFileAtomic(
    join(dir, FAILED_UNSAFE_GAUGE_FILE_NAME),
    renderFailedUnsafeGauge(new Map()),
    0o644
  );
}

export interface FailedUnsafePageOptions {
  /** The directory `node_exporter` reads textfiles from; it must already exist. */
  readonly gaugeDir: string;
  /** This host's ring, the one label on the gauge. */
  readonly ring: string;
  readonly clock: { now(): number };
}

/**
 * The bump state machine's `page` dependency, wrapped so the gauge is raised
 * before the page goes out. If writing the gauge fails, the page still goes
 * out, and the gauge error is then thrown so the failure is not silent.
 */
export function withFailedUnsafeGauge(
  page: (reason: string, dedupeKey: string) => Promise<void>,
  options: FailedUnsafePageOptions
): (reason: string, dedupeKey: string) => Promise<void> {
  return async (reason, dedupeKey) => {
    let gaugeError: unknown;
    try {
      await markFailedUnsafe(options.gaugeDir, options.ring, options.clock.now());
    } catch (err) {
      gaugeError = err;
    }
    await page(reason, dedupeKey);
    if (gaugeError !== undefined) throw gaugeError;
  };
}
