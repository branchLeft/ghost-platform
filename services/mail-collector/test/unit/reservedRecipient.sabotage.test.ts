import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { createFailureCounter } from '../../src/submissionFailures.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import {
  DRAIN_TOKEN,
  NEWSLETTER,
  QUOTA_FREE,
  countingThrottle,
  fakeClient,
  until,
} from '../helpers/loopHarness.js';

// The sabotage, kept as a test. The refusal is switched off for this file
// only, and the same reserved-class message the sibling test sends then
// reaches the relay. So the refusal in the collector loop is the one thing
// that stops it: the sibling test cannot pass because of some other gate.
vi.mock('../../src/reservedRecipient.js', () => ({
  isReservedTestRecipient: (): boolean => false,
}));

const SCOPE = 'tenant-a.example';
const RESERVED = 'visitor-1@demo-run.invalid';

const toReserved = (id: string): QueuedMessage => ({
  ...NEWSLETTER(id),
  from: `hello@${SCOPE}`,
  to: RESERVED,
});

describe('the collector loop with the reserved-class refusal switched off', () => {
  let shim: FakeShimServer;
  let url: string;
  let stop: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN);
    url = await shim.listen();
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await shim.close();
  });

  it('submits the reserved-class message to the relay', async () => {
    const mx1 = fakeClient();
    const target: DrainTarget = {
      id: 'tenant-a',
      baseUrl: url,
      route: 'mx1',
      sendingDomain: SCOPE,
    };
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore([target]),
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient: mx1,
      sweegoFailures: createFailureCounter(),
      enforceHeaderFrom: true,
      throttle: countingThrottle(),
      sweegoQuota: QUOTA_FREE,
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => undefined),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    stop = () => runtime.stop();

    shim.enqueue(toReserved('reserved-1'));
    await until(() => shim.ackRequests.flat().some((ack) => ack.id === 'reserved-1'), 'acked');
    expect(mx1.calls).toEqual(['reserved-1']);
  });
});
