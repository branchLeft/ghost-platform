import type { SweepReport } from 'ghost-platform-broker/demo-reaper';

/** The metric the dead-man's switch reads: Unix seconds of the last sweep that reset every expired lease. */
export const REAPER_METRIC = 'branchleft_demo_reaper_last_success_timestamp_seconds';
/** The file the node exporter's textfile collector reads, beside the lifecycle state. */
export const REAPER_METRIC_FILE = 'reaper-success.prom';

/**
 * True only for a sweep that ran and left no lease behind: a held or failed reset, or a
 * slot binding that is unknown (that lease is never reset), all count as not succeeded.
 */
export function sweepSucceeded(report: SweepReport): boolean {
  if (report.skipped) return false;
  for (const outcome of report.outcomes.values()) {
    if (outcome === 'held' || outcome === 'failed' || outcome === 'slot-unknown') return false;
  }
  return true;
}

/** Textfile-collector body for one success time. */
export function successMetricText(nowSeconds: number): string {
  return [
    `# HELP ${REAPER_METRIC} Unix time of the last demo reaper sweep that reset every expired lease.`,
    `# TYPE ${REAPER_METRIC} gauge`,
    `${REAPER_METRIC} ${nowSeconds}`,
    '',
  ].join('\n');
}
