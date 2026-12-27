import type { AccountCapState } from './sweegoUsage.js';
import type { WaitSnapshot } from './sweegoWaits.js';

/**
 * The Sweego readings as Prometheus text, for the monitoring stack to scrape
 * or to read from a textfile. Four gauges at most, a fixed number of lines
 * whatever the queue holds. Names, values and times only: no address, slug or
 * tenant, so nothing here identifies a customer. Written in the style of the
 * mailgun shim's /metrics (services/mailgun-shim/src/metrics.ts): an age in
 * seconds is 0 when nothing waits.
 */
export function renderCollectorMetrics(
  nowMs: number,
  waiting?: WaitSnapshot,
  cap?: AccountCapState
): string {
  const lines: string[] = [];
  if (cap) {
    lines.push(
      '# HELP mail_collector_sweego_account_cap_reached 1 when the account-wide Sweego cap is reached this month, 0 otherwise.',
      '# TYPE mail_collector_sweego_account_cap_reached gauge',
      `mail_collector_sweego_account_cap_reached ${cap.reached ? 1 : 0}`
    );
  }
  if (waiting) {
    lines.push(
      '# HELP mail_collector_sweego_newsletters_waiting Newsletters of Sweego customers waiting now. 0 when none waits.',
      '# TYPE mail_collector_sweego_newsletters_waiting gauge',
      `mail_collector_sweego_newsletters_waiting ${waiting.newsletters}`,
      '# HELP mail_collector_sweego_newsletters_oldest_wait_seconds Age in seconds of the oldest waiting newsletter. 0 when none waits.',
      '# TYPE mail_collector_sweego_newsletters_oldest_wait_seconds gauge',
      `mail_collector_sweego_newsletters_oldest_wait_seconds ${Math.floor(waiting.newsletterOldestAgeMs / 1000)}`
    );
  }
  lines.push(
    '# HELP mail_collector_sweego_reading_timestamp_seconds Epoch seconds when these readings were made.',
    '# TYPE mail_collector_sweego_reading_timestamp_seconds gauge',
    `mail_collector_sweego_reading_timestamp_seconds ${Math.floor(nowMs / 1000)}`
  );
  return lines.join('\n') + '\n';
}
