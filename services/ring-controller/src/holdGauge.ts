import { join } from 'node:path';
import { writeFileAtomic } from './atomicFile.js';
import type { HoldRecord } from './holdRecordStore.js';

/**
 * The hold gauge, in the Prometheus textfile format `node_exporter` reads. Two
 * families, both labelled by reason and ring only (never a digest or a member
 * id), so one series stands for every hold sharing them:
 *
 * - `ring_controller_hold_open`: how many holds are open, which a warning rule
 *   turns into the alert.
 * - `ring_controller_hold_unfiled_age_seconds`: the age of the oldest hold
 *   with no filed item, which a second rule turns into the "never filed" alert.
 */

export const GAUGE_FILE_NAME = 'ring_controller_holds.prom';

interface Counted {
  count: number;
  oldestUnfiledMs: number | undefined;
}

function quoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labels(reason: string, ring: string): string {
  return `{reason="${quoted(reason)}",ring="${quoted(ring)}"}`;
}

/** The whole file for `records` at `nowMs`. Always both families' header lines, so a cleared hold leaves no series. */
export function renderHoldGauge(
  records: readonly HoldRecord[],
  nowMs: number,
  unreadable = 0
): string {
  const open = new Map<string, Counted>();
  const unfiled = new Map<string, Counted>();
  const bump = (map: Map<string, Counted>, record: HoldRecord): Counted => {
    const id = labels(record.reason, record.ring);
    const entry = map.get(id) ?? { count: 0, oldestUnfiledMs: undefined };
    map.set(id, entry);
    return entry;
  };
  for (const record of records) {
    if (record.resolvedAt === undefined) bump(open, record).count += 1;
    if (record.filed === undefined) {
      const entry = bump(unfiled, record);
      entry.oldestUnfiledMs = Math.min(entry.oldestUnfiledMs ?? record.raisedAt, record.raisedAt);
    }
  }
  const lines = [
    '# HELP ring_controller_hold_open Open holds on a release, by reason and ring.',
    '# TYPE ring_controller_hold_open gauge',
    ...[...open].sort().map(([id, e]) => `ring_controller_hold_open${id} ${e.count}`),
    '# HELP ring_controller_hold_unfiled_age_seconds Age of the oldest hold with no filed item, by reason and ring.',
    '# TYPE ring_controller_hold_unfiled_age_seconds gauge',
    ...[...unfiled]
      .sort()
      .map(
        ([id, e]) =>
          `ring_controller_hold_unfiled_age_seconds${id} ${Math.max(0, Math.floor((nowMs - (e.oldestUnfiledMs ?? nowMs)) / 1000))}`
      ),
    '# HELP ring_controller_hold_records_unreadable Hold record files on this host that cannot be read; each is an alert of its own.',
    '# TYPE ring_controller_hold_records_unreadable gauge',
    `ring_controller_hold_records_unreadable ${unreadable}`,
  ];
  return `${lines.join('\n')}\n`;
}

/** Writes the gauge atomically, so `node_exporter` never reads half a file. */
export async function writeHoldGauge(
  dir: string,
  records: readonly HoldRecord[],
  nowMs: number,
  unreadable = 0
): Promise<void> {
  await writeFileAtomic(
    join(dir, GAUGE_FILE_NAME),
    renderHoldGauge(records, nowMs, unreadable),
    0o644
  );
}
