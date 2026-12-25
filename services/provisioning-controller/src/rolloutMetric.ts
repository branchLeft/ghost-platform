import { renameSync, writeFileSync } from 'node:fs';
import type { RolloutResult } from './siteRollout.js';

/**
 * The textfile metrics one rollout pass leaves for the monitoring host to scrape: the pass time
 * always, and a stop gauge while the pass ended `stopped`. Labels carry the stop word and the first
 * 12 hex digits of the release digest, never a site slug or tenant name.
 */
export function rolloutMetricText(result: RolloutResult, nowSeconds: number): string {
  const lines = [
    '# TYPE ghost_platform_rollout_pass_timestamp_seconds gauge',
    `ghost_platform_rollout_pass_timestamp_seconds ${String(Math.floor(nowSeconds))}`,
  ];
  if (result.state === 'stopped') {
    const reason = (result.reason ?? 'unknown').replace(/[^a-z0-9-]/g, '-');
    const release =
      result.release === null ? '-' : result.release.replace(/^sha256:/, '').slice(0, 12);
    lines.push(
      '# TYPE ghost_platform_rollout_stopped gauge',
      `ghost_platform_rollout_stopped{reason="${reason}",release="${release}"} 1`
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Writes the textfile atomically: the body goes to a sibling temporary file, which is then renamed
 * over the target, so node_exporter never reads half a file. A failed write throws to the caller.
 */
export function writeRolloutMetricsFile(path: string, text: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text, { mode: 0o644 });
  renameSync(temporary, path);
}
