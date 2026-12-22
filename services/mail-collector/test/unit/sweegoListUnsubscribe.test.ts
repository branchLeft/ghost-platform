import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import type { DeliveryClient } from '../../src/deliveryClient.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { createFailureCounter } from '../../src/submissionFailures.js';
import { createSweegoDeliveryClient } from '../../src/sweegoDeliveryClient.js';
import { createThrottle } from '../../src/throttle.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { startFakeSweegoRelay, type FakeRelay } from '../helpers/fakeSweegoRelay.js';
import {
  DRAIN_TOKEN,
  QUOTA_FREE,
  countingThrottle,
  fakeClient,
  until,
} from '../helpers/loopHarness.js';

const RELAY_USER = 'RELAY_USER_PLACEHOLDER';
const RELAY_PASS = 'relay-pass-7c1e9d-placeholder';
const UNSUBSCRIBE = '<https://tenant.example/unsubscribe/news-1>';
const UNSUBSCRIBE_POST = 'List-Unsubscribe=One-Click';

/** A newsletter as the spool hands it over: the one-click pair Ghost sets on every bulk send. */
const NEWSLETTER: QueuedMessage = {
  id: 'news-1',
  domain: 'tenant.example',
  emailId: 'email-news-1',
  from: 'noreply@tenant.example',
  to: 'reader-news-1@example.com',
  subject: 'Subject news-1',
  html: '<p>news-1</p>',
  text: 'news-1',
  headers: {
    'List-Unsubscribe': UNSUBSCRIBE,
    'List-Unsubscribe-Post': UNSUBSCRIBE_POST,
  },
};

describe('a newsletter keeps its one-click unsubscribe headers to the Sweego relay', () => {
  let shim: FakeShimServer;
  let baseUrl: string;
  let dir: string;
  let relay: FakeRelay;
  let stop: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN);
    baseUrl = await shim.listen();
    dir = mkdtempSync(join(tmpdir(), 'collector-unsubscribe-'));
    writeFileSync(join(dir, 'relay-credential'), RELAY_PASS, { mode: 0o600 });
    relay = await startFakeSweegoRelay(RELAY_USER, RELAY_PASS);
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await shim.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers List-Unsubscribe and List-Unsubscribe-Post exactly as drained', async () => {
    const sweego: DeliveryClient = createSweegoDeliveryClient({
      host: '127.0.0.1',
      port: relay.port,
      secure: false,
      user: RELAY_USER,
      passFile: join(dir, 'relay-credential'),
      timeoutMs: 5000,
      requireTls: false,
    });
    shim.enqueue({ ...NEWSLETTER });
    const store = createFakeTargetStore([{ id: 'tenant-a', baseUrl, route: 'sweego' }]);
    const runtime = createCollectorRuntime({
      store,
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient: fakeClient(),
      sweegoDeliveryClient: sweego,
      sweegoThrottle: countingThrottle(),
      sweegoQuota: QUOTA_FREE,
      sweegoFailures: createFailureCounter(),
      throttle: createThrottle({ messagesPerHour: 360_000 }),
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    stop = () => runtime.stop();
    await until(() => shim.ackRequests.flat().length === 1, 'the newsletter acked');

    expect(relay.accepted).toHaveLength(1);
    const accepted = relay.accepted[0]!;
    // The parser folds every List-* header into one `list` object, so the headers are read as sent.
    const sent = (key: string): string | undefined =>
      accepted.headerLines
        .find((header) => header.key === key)
        ?.line.replace(/\r?\n[ \t]+/g, ' ')
        .replace(/^[^:]*:\s*/, '');
    expect(sent('list-unsubscribe')).toBe(UNSUBSCRIBE);
    expect(sent('list-unsubscribe-post')).toBe(UNSUBSCRIBE_POST);
  });
});
