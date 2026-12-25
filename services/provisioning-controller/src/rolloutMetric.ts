import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { RolloutResult } from './siteRollout.js';

const STOPPED_METRIC = 'ghost_platform_rollout_stopped';
const FIRST_STOPPED_METRIC = 'ghost_platform_rollout_stopped_first_timestamp_seconds';

/** The labels a stop carries: its sanitised word and the first 12 hex digits of the release digest. */
function stopLabels(result: RolloutResult): { reason: string; release: string } {
  const reason = (result.reason ?? 'unknown').replace(/[^a-z0-9-]/g, '-');
  const release =
    result.release === null ? '-' : result.release.replace(/^sha256:/, '').slice(0, 12);
  return { reason, release };
}

/**
 * The textfile metrics one rollout pass leaves for the monitoring host to scrape: the pass time
 * always, and while the pass ended `stopped`, a stop gauge plus the time that same stop was first
 * seen. `firstStoppedSeconds` is the first-stopped time the previous file recorded for this same
 * stop (see `standingFirstStopped`); without it the stop starts now. Labels carry the stop word and
 * the first 12 hex digits of the release digest, never a site slug or tenant name.
 */
export function rolloutMetricText(
  result: RolloutResult,
  nowSeconds: number,
  firstStoppedSeconds?: number
): string {
  const lines = [
    '# TYPE ghost_platform_rollout_pass_timestamp_seconds gauge',
    `ghost_platform_rollout_pass_timestamp_seconds ${String(Math.floor(nowSeconds))}`,
  ];
  if (result.state === 'stopped') {
    const { reason, release } = stopLabels(result);
    const labels = `{reason="${reason}",release="${release}"}`;
    const first = Math.floor(firstStoppedSeconds ?? nowSeconds);
    lines.push(
      `# TYPE ${STOPPED_METRIC} gauge`,
      `${STOPPED_METRIC}${labels} 1`,
      `# TYPE ${FIRST_STOPPED_METRIC} gauge`,
      `${FIRST_STOPPED_METRIC}${labels} ${String(first)}`
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The first-stopped time the previous textfile recorded for the same stop (same reason and release),
 * or undefined when that file names no such stop. A stop that goes on across a controller restart
 * keeps its first time, because the file is on disk; a different stop, or a pass that was not
 * stopped in between (the file then names no stop), starts again.
 */
export function standingFirstStopped(previous: string, result: RolloutResult): number | undefined {
  const { reason, release } = stopLabels(result);
  const labels = `{reason="${reason}",release="${release}"}`;
  const pattern = new RegExp(
    `^${FIRST_STOPPED_METRIC}${labels.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (\\d+)$`,
    'm'
  );
  const match = pattern.exec(previous);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/**
 * Writes the textfile atomically: the body goes to a sibling temporary file, which is then renamed
 * over the target, so node_exporter never reads half a file. A failed write throws to the caller.
 */
export function writeRolloutMetricsFile(path: string, text: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text, { mode: 0o644 });
  // The mode given to writeFileSync is masked by the process umask (the controller unit sets 0077),
  // so the file is made readable to node_exporter explicitly.
  chmodSync(temporary, 0o644);
  renameSync(temporary, path);
}

/**
 * Writes one pass's textfile. It reads the previous file first, so a stop that continues keeps the
 * time it was first seen (also across a controller restart). A missing or unreadable previous file
 * counts as no standing stop.
 */
export function writeRolloutPassMetrics(
  path: string,
  result: RolloutResult,
  nowSeconds: number
): void {
  let previous = '';
  try {
    previous = readFileSync(path, 'utf8');
  } catch {
    previous = '';
  }
  const first = result.state === 'stopped' ? standingFirstStopped(previous, result) : undefined;
  writeRolloutMetricsFile(path, rolloutMetricText(result, nowSeconds, first));
}
