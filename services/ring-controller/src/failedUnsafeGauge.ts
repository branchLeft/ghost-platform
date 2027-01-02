import { readFile } from 'node:fs/promises';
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
 * - `ring_controller_tenant_failed_unsafe_first_timestamp_seconds`: when that
 *   page was first raised. The alert rule pages only within 45 minutes of this,
 *   so a restart or a retried page does not page a second time.
 */

export const FAILED_UNSAFE_GAUGE_FILE_NAME = 'ring_controller_failed_unsafe.prom';
export const FAILED_UNSAFE_METRIC = 'ring_controller_tenant_failed_unsafe';
export const FAILED_UNSAFE_FIRST_SEEN_METRIC = 'ring_controller_tenant_failed_unsafe_first_timestamp_seconds';

const RING_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const FIRST_SEEN_LINE = new RegExp(`^${FAILED_UNSAFE_FIRST_SEEN_METRIC}\\{ring="([a-z0-9-]+)"\\} (\\d+)$`);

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

/** Reads the first-seen times already in the file, so a second page at the ring keeps the first time. A missing file is empty. */
async function readFirstSeen(path: string): Promise<Map<string, number>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw err;
  }
  const found = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = FIRST_SEEN_LINE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) found.set(match[1], Number(match[2]));
  }
  return found;
}

/** Raises the gauge for `ring`, keeping its first-seen time if one is already recorded. Atomic, so `node_exporter` never reads half a file. */
export async function markFailedUnsafe(dir: string, ring: string, nowMs: number): Promise<void> {
  if (!RING_PATTERN.test(ring)) {
    throw new FailedUnsafeGaugeConfigError(`ring label "${ring}" is not a plain ring name`);
  }
  const path = join(dir, FAILED_UNSAFE_GAUGE_FILE_NAME);
  const firstSeen = await readFirstSeen(path);
  if (!firstSeen.has(ring)) firstSeen.set(ring, Math.floor(nowMs / 1000));
  await writeFileAtomic(path, renderFailedUnsafeGauge(firstSeen), 0o644);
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
