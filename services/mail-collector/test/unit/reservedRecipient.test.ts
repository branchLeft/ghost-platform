import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { isReservedTestRecipient } from '../../src/reservedRecipient.js';
import { createFailureCounter } from '../../src/submissionFailures.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import {
  DRAIN_TOKEN,
  NEWSLETTER,
  QUOTA_FREE,
  countingThrottle,
  fakeClient,
  settle,
  until,
} from '../helpers/loopHarness.js';

const SCOPE = 'tenant-a.example';
const RESERVED = 'visitor-1@demo-run.invalid';

const toRecipient = (id: string, to: string): QueuedMessage => ({
  ...NEWSLETTER(id),
  from: `hello@${SCOPE}`,
  to,
});

describe('the reserved test class predicate', () => {
  it.each([
    ['a plain reserved address', 'a@demo.invalid', true],
    ['a mixed-case reserved address', 'A.B+c@Demo.INVALID', true],
    ['a reserved address with surrounding space', '  a@demo.invalid  ', true],
    ['a real address', 'a@example.com', false],
    ['a .invalid name that is not the top level', 'a@demo.invalid.example', false],
    ['a bare .invalid domain', 'a@invalid', false],
    ['two addresses, one reserved', 'a@demo.invalid, b@example.com', false],
    ['a display name around a reserved address', '"x" <a@demo.invalid>', false],
    ['an empty label', 'a@demo..invalid', false],
  ])('%s -> %s', (_what, address, expected) => {
    expect(isReservedTestRecipient(address)).toBe(expected);
  });
});

describe('the reserved test class in the collector loop', () => {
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

  function start() {
    const mx1 = fakeClient();
    const failures = createFailureCounter();
    const logLines: string[] = [];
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
      sweegoFailures: failures,
      enforceHeaderFrom: true,
      throttle: countingThrottle(),
      sweegoQuota: QUOTA_FREE,
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger((line) => logLines.push(line)),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    stop = () => runtime.stop();
    return { mx1, logLines };
  }

  const acked = (): string[] => shim.ackRequests.flat().map((ack) => ack.id);

  it('refuses a reserved-class recipient: nothing is submitted, and the refusal is acked', async () => {
    shim.enqueue(toRecipient('reserved-1', RESERVED));
    const run = start();
    await until(() => acked().includes('reserved-1'), 'acked');
    await settle();
    expect(run.mx1.calls).toEqual([]);
    expect(run.logLines.some((l) => l.includes('recipient_reserved_refused'))).toBe(true);
    expect(run.logLines.join('\n')).not.toContain('demo-run.invalid');
  });

  it('still delivers an ordinary recipient in the same batch', async () => {
    shim.enqueue(toRecipient('reserved-2', RESERVED));
    shim.enqueue(toRecipient('ordinary-2', `reader@${SCOPE}`));
    const run = start();
    await until(
      () => acked().includes('ordinary-2') && acked().includes('reserved-2'),
      'both acked'
    );
    expect(run.mx1.calls).toEqual(['ordinary-2']);
  });
});
