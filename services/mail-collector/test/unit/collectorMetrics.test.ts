import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { DescriptorTargetStore } from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';
import { renderCollectorMetrics } from '../../src/collectorMetrics.js';
import { createSweegoWaits } from '../../src/sweegoWaits.js';

const HOUR = 60 * 60 * 1000;
const NOW = 1_700_000_500_000;

const reading = {
  waiting: {
    count: 3,
    oldestAgeMs: 90_500,
    expired: 0,
    newsletters: 2,
    newsletterOldestAgeMs: 90_500,
  },
  cap: { reached: true, sinceMs: NOW - HOUR, sentAboveCap: 4 },
};

describe('renderCollectorMetrics', () => {
  it('gives the four readings with the spool-style names and values', () => {
    const text = renderCollectorMetrics(NOW, reading.waiting, reading.cap);
    expect(text).toContain('\nmail_collector_sweego_account_cap_reached 1\n');
    expect(text).toContain('\nmail_collector_sweego_newsletters_waiting 2\n');
    expect(text).toContain('\nmail_collector_sweego_newsletters_oldest_wait_seconds 90\n');
    expect(text).toContain(`\nmail_collector_sweego_reading_timestamp_seconds ${NOW / 1000}\n`);
  });

  it('gives 0 for the cap and the wait when neither is reached or waiting', () => {
    const text = renderCollectorMetrics(
      NOW,
      { count: 0, oldestAgeMs: 0, expired: 0, newsletters: 0, newsletterOldestAgeMs: 0 },
      { reached: false, sinceMs: undefined, sentAboveCap: 0 }
    );
    expect(text).toContain('\nmail_collector_sweego_account_cap_reached 0\n');
    expect(text).toContain('\nmail_collector_sweego_newsletters_waiting 0\n');
    expect(text).toContain('\nmail_collector_sweego_newsletters_oldest_wait_seconds 0\n');
  });

  it('is a fixed number of lines whatever the queue holds', () => {
    const small = renderCollectorMetrics(NOW, reading.waiting, reading.cap);
    const huge = renderCollectorMetrics(
      NOW,
      {
        count: 50_000,
        oldestAgeMs: 9 * HOUR,
        expired: 7,
        newsletters: 40_000,
        newsletterOldestAgeMs: 9 * HOUR,
      },
      { reached: true, sinceMs: NOW - HOUR, sentAboveCap: 9_999 }
    );
    expect(huge.split('\n').length).toBe(small.split('\n').length);
    expect(small.split('\n').length).toBe(13);
  });

  it('carries no address, slug or tenant name', () => {
    const text = renderCollectorMetrics(NOW, reading.waiting, reading.cap);
    expect(text).not.toMatch(/@|tenant|slug|\.co\.uk|sweego-[a-z]/i);
  });

  it('omits the cap reading when the collector does not count Sweego use', () => {
    const text = renderCollectorMetrics(NOW, reading.waiting, undefined);
    expect(text).not.toContain('account_cap_reached');
    expect(text).toContain('newsletters_waiting 2');
  });
});

describe('the waits snapshot by mail class', () => {
  it('counts newsletters and their oldest age apart from single emails', () => {
    const waits = createSweegoWaits({
      initialPauseMs: 1,
      maxPauseMs: 1,
      maxWaitMs: 31 * 24 * HOUR,
      maxSingleWaitMs: HOUR,
    });
    waits.waited('login', 0, 'transactional');
    waits.waited('news', 10_000, 'bulk');
    const snap = waits.snapshot(60_000);
    expect(snap.count).toBe(2);
    expect(snap.newsletters).toBe(1);
    expect(snap.newsletterOldestAgeMs).toBe(50_000);
    expect(snap.oldestAgeMs).toBe(60_000);
  });
});

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise((r) => server!.close(r));
    server = undefined;
  }
});

describe('GET /metrics', () => {
  it('serves the readings as Prometheus text on the existing port', async () => {
    const store = new DescriptorTargetStore({
      descriptorDir: '/does/not/exist',
      shimScheme: 'http',
      shimPort: 8080,
      maxStalenessMs: 60_000,
      log: createLogger(() => {}),
    });
    const app = createApp(
      store,
      () => reading.waiting,
      () => reading.cap
    );
    const baseUrl = await new Promise<string>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
      });
      server.on('error', reject);
    });
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toContain('mail_collector_sweego_account_cap_reached 1');
  });
});
