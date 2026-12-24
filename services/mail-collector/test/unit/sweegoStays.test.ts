import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import { DescriptorTargetStore, type DrainTarget } from '../../src/descriptorTargets.js';
import { createDrainClient } from '../../src/drainClient.js';
import type { DropDetail, DroppedOutcomes } from '../../src/droppedOutcomes.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import {
  TargetSubmissionError,
  resolveSendingTarget,
  type SendingContext,
  type SubmissionFailureKind,
  type SweegoQuota,
} from '../../src/sendingTarget.js';
import { createSweegoWaits, pauseAfter, type SweegoWaitOptions } from '../../src/sweegoWaits.js';
import type { UsageSlot, SweegoUseCounter } from '../../src/sweegoUsage.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { FakeShimServer } from '../helpers/fakeShimServer.js';
import {
  ADMIT_ALL_DEMO_MAIL,
  DRAIN_TOKEN,
  LOGIN,
  NEWSLETTER,
  countingThrottle,
  fakeClient,
  settle,
  until,
  type FakeClient,
} from '../helpers/loopHarness.js';

/*
 * A Sweego customer's mail never goes through our own server. Four cases make
 * it wait rather than move: Sweego off or suspended, the account cap, the
 * newsletter threshold, and a refusal by Sweego. The allowance is only counted.
 * The loop is driven here with its own pauses, short enough to see the retries.
 */

const FAST_WAITS: SweegoWaitOptions = {
  initialPauseMs: 5,
  maxPauseMs: 5,
  maxWaitMs: 60_000,
  maxSingleWaitMs: 60_000,
};

interface Quota extends SweegoQuota, SweegoUseCounter {
  allowance: boolean;
  cap: boolean;
  threshold: boolean;
  off: boolean;
  begun: string[];
}

function liveQuota(): Quota {
  const quota: Quota = {
    allowance: false,
    cap: false,
    threshold: false,
    off: false,
    begun: [],
    allowanceReached: () => quota.allowance,
    accountCapReached: () => quota.cap,
    newsletterThresholdReached: () => quota.threshold,
    suspended: () => quota.off,
    holdsPlace: () => false,
    begin(_tenant: string, messageId?: string): UsageSlot {
      quota.begun.push(messageId ?? '');
      return { settle() {}, ambiguous() {} };
    },
  };
  return quota;
}

function dropRecorder(): DroppedOutcomes & { details: Array<{ id: string; detail?: DropDetail }> } {
  const details: Array<{ id: string; detail?: DropDetail }> = [];
  return {
    details,
    dropped(_targetId, id, _drainCount, detail) {
      details.push({ id, ...(detail ? { detail } : {}) });
    },
    offered() {},
    acked() {},
    async flush() {},
    pending: 0,
    stateErrors: 0,
  };
}

describe('sweego customers: mail waits, never goes through our own server', () => {
  let shim: FakeShimServer;
  let baseUrl: string;
  let stop: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN);
    baseUrl = await shim.listen();
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await shim.close();
  });

  const acked = (): string[] => shim.ackRequests.flat().map((ack) => ack.id);

  /** Waits until `count` messages are acked, offering the held ones again on each look: the shim's own lease is 30 seconds. */
  const ackedWithin = (count: number, label: string): Promise<void> =>
    until(() => {
      shim.simulateLostAck();
      return acked().length >= count;
    }, label);

  function start(options: {
    mx1: FakeClient;
    sweego?: FakeClient;
    quota?: Quota;
    waits?: ReturnType<typeof createSweegoWaits>;
    dropped?: DroppedOutcomes;
    target?: Partial<DrainTarget>;
  }) {
    const store = createFakeTargetStore([
      { id: 'tenant-a', baseUrl, route: 'sweego', ...options.target } as DrainTarget,
    ]);
    const waits = options.waits ?? createSweegoWaits(FAST_WAITS);
    const runtime = createCollectorRuntime({
      store,
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient: options.mx1,
      sweegoDeliveryClient: options.sweego,
      sweegoThrottle: countingThrottle(),
      sweegoQuota: options.quota,
      sweegoWaits: waits,
      droppedOutcomes: options.dropped,
      demoContainment: ADMIT_ALL_DEMO_MAIL,
      throttle: countingThrottle(),
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    stop = () => runtime.stop();
    return { waits };
  }

  describe('the four cases each wait, and are tried at Sweego again', () => {
    it('case 1: Sweego suspended waits, then goes to Sweego once it is lifted', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.off = true;
      shim.enqueue(LOGIN('login-1'));
      shim.enqueue(NEWSLETTER('news-1'));
      start({ mx1, sweego, quota });
      await settle();
      expect(mx1.calls).toEqual([]);
      expect(sweego.calls).toEqual([]);
      expect(acked()).toEqual([]);

      quota.off = false;
      await ackedWithin(2, 'both acked after suspension lifted');
      expect(sweego.calls.sort()).toEqual(['login-1', 'news-1']);
      expect(mx1.calls).toEqual([]);
    });

    it('case 1: no Sweego client at all waits, and never reaches mx1', async () => {
      const mx1 = fakeClient();
      shim.enqueue(LOGIN('login-1'));
      shim.enqueue(NEWSLETTER('news-1'));
      start({ mx1, quota: liveQuota() });
      await settle();
      await settle();
      expect(mx1.calls).toEqual([]);
      expect(acked()).toEqual([]);
    });

    it('case 2: a used-up allowance does not stop mail; it is counted and the mail goes to Sweego', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.allowance = true;
      shim.enqueue(LOGIN('login-1'));
      shim.enqueue(NEWSLETTER('news-1'));
      start({ mx1, sweego, quota });
      await until(() => acked().length === 2, 'both acked through sweego');
      expect(sweego.calls.sort()).toEqual(['login-1', 'news-1']);
      expect(mx1.calls).toEqual([]);
      expect(quota.begun.sort()).toEqual(['login-1', 'news-1']);
    });

    it('case 3: the account cap waits for a newsletter, sends a log-in email past it, and sends the newsletter once the cap is lifted', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.cap = true;
      shim.enqueue(LOGIN('login-1'));
      shim.enqueue(NEWSLETTER('news-1'));
      start({ mx1, sweego, quota });
      await ackedWithin(1, 'log-in acked through sweego past the cap');
      expect(sweego.calls).toEqual(['login-1']);
      expect(mx1.calls).toEqual([]);

      quota.cap = false;
      await ackedWithin(2, 'newsletter acked after the cap lifts');
      expect(sweego.calls.sort()).toEqual(['login-1', 'news-1']);
      expect(mx1.calls).toEqual([]);
    });

    it('case 3b: the newsletter threshold waits for a newsletter but sends a log-in email', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.threshold = true;
      shim.enqueue(NEWSLETTER('news-1'));
      shim.enqueue(LOGIN('login-1'));
      start({ mx1, sweego, quota });
      await ackedWithin(1, 'log-in acked through sweego');
      expect(sweego.calls).toEqual(['login-1']);
      expect(acked()).toEqual(['login-1']);
      expect(mx1.calls).toEqual([]);
    });

    it('case 4: a log-in email Sweego does not accept waits and is tried at Sweego again, never mx1', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      sweego.behaviour = () => new TargetSubmissionError('connection refused', 'not-accepted');
      shim.enqueue(LOGIN('login-1'));
      start({ mx1, sweego, quota: liveQuota() });
      await until(() => sweego.calls.length >= 1, 'first sweego try');
      await settle();
      expect(mx1.calls).toEqual([]);
      expect(acked()).toEqual([]);

      sweego.behaviour = () => undefined;
      shim.simulateLostAck();
      await until(() => acked().length === 1, 'log-in acked after Sweego accepts');
      expect(sweego.calls.at(-1)).toBe('login-1');
      expect(mx1.calls).toEqual([]);
    });
  });

  describe('the pauses', () => {
    it('does not offer a waiting message to Sweego again until its pause has passed', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      sweego.behaviour = () => new TargetSubmissionError('refused', 'not-accepted');
      shim.enqueue(NEWSLETTER('news-1'));
      start({
        mx1,
        sweego,
        quota: liveQuota(),
        waits: createSweegoWaits({
          initialPauseMs: 60_000,
          maxPauseMs: 60_000,
          maxWaitMs: 600_000,
          maxSingleWaitMs: 600_000,
        }),
      });
      await until(() => sweego.calls.length >= 1, 'first sweego try');
      for (let i = 0; i < 5; i += 1) {
        shim.simulateLostAck();
        await settle();
      }
      expect(sweego.calls).toEqual(['news-1']);
      expect(mx1.calls).toEqual([]);
    });

    it('grows the pause after each wait, up to the longest pause', () => {
      const options = {
        initialPauseMs: 30_000,
        maxPauseMs: 120_000,
        maxWaitMs: 1,
        maxSingleWaitMs: 1,
      } as const;
      expect([1, 2, 3, 4, 5].map((n) => pauseAfter(n, options))).toEqual([
        30_000, 60_000, 120_000, 120_000, 120_000,
      ]);
    });

    it('refuses pauses that are not positive or whose longest is below the first', () => {
      expect(() =>
        createSweegoWaits({ initialPauseMs: 0, maxPauseMs: 1, maxWaitMs: 1, maxSingleWaitMs: 1 })
      ).toThrow();
      expect(() =>
        createSweegoWaits({ initialPauseMs: 10, maxPauseMs: 5, maxWaitMs: 1, maxSingleWaitMs: 1 })
      ).toThrow();
    });
  });

  describe('the longest wait ends as failed, counted, and is never re-routed', () => {
    it('acks an expired message with a failure for the spool, and never sends it through mx1', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      sweego.behaviour = () => new TargetSubmissionError('refused', 'not-accepted');
      const dropped = dropRecorder();
      const waits = createSweegoWaits({
        initialPauseMs: 1,
        maxPauseMs: 1,
        maxWaitMs: 40,
        maxSingleWaitMs: 40,
      });
      shim.enqueue(LOGIN('login-1'));
      start({ mx1, sweego, quota: liveQuota(), waits, dropped });
      await until(() => sweego.calls.length >= 1, 'first sweego try');
      await until(
        () => {
          shim.simulateLostAck();
          return acked().includes('login-1');
        },
        'expired and acked',
        5000
      );
      expect(dropped.details).toEqual([
        {
          id: 'login-1',
          detail: { severity: 'temporary', message: 'SWEEGO_WAIT_EXPIRED_TEXT_PLACEHOLDER' },
        },
      ]);
      expect(waits.snapshot(Date.now())).toEqual({
        count: 0,
        oldestAgeMs: 0,
        expired: 1,
        newsletters: 0,
        newsletterOldestAgeMs: 0,
      });
      const sentBefore = sweego.calls.length;
      shim.simulateLostAck();
      await settle();
      expect(sweego.calls.length).toBe(sentBefore);
      expect(mx1.calls).toEqual([]);
    });
  });

  it('ends a single email after its one-hour wait, once, while a newsletter keeps waiting', async () => {
    const mx1 = fakeClient();
    const sweego = fakeClient();
    sweego.behaviour = () => new TargetSubmissionError('refused', 'not-accepted');
    const dropped = dropRecorder();
    const waits = createSweegoWaits({
      initialPauseMs: 1,
      maxPauseMs: 1,
      maxWaitMs: 60_000,
      maxSingleWaitMs: 40,
    });
    shim.enqueue(LOGIN('login-1'));
    shim.enqueue(NEWSLETTER('news-1'));
    start({ mx1, sweego, quota: liveQuota(), waits, dropped });
    await until(
      () => {
        shim.simulateLostAck();
        return acked().includes('login-1');
      },
      'log-in expired and acked',
      5000
    );
    await settle();
    expect(dropped.details.map((d) => d.id)).toEqual(['login-1']);
    expect(acked()).not.toContain('news-1');
    expect(waits.snapshot(Date.now())).toEqual({
      count: 1,
      oldestAgeMs: expect.any(Number),
      expired: 1,
      newsletters: 1,
      newsletterOldestAgeMs: expect.any(Number),
    });
    // Expired once: the log-in is never tried at Sweego again, even when offered again.
    const loginTries = sweego.calls.filter((id) => id === 'login-1').length;
    shim.simulateLostAck();
    await settle();
    expect(sweego.calls.filter((id) => id === 'login-1')).toHaveLength(loginTries);
    expect(mx1.calls).toEqual([]);
  });

  describe('a log-in email is tried before a newsletter', () => {
    it('sends the log-in first when both wait in one batch and the cap lifts', async () => {
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.cap = true;
      shim.enqueue(NEWSLETTER('news-first'));
      shim.enqueue(LOGIN('login-behind'));
      start({ mx1, sweego, quota });
      await settle();
      quota.cap = false;
      await ackedWithin(2, 'both acked');
      expect(sweego.calls).toEqual(['login-behind', 'news-first']);
      expect(mx1.calls).toEqual([]);
    });
  });

  describe("our server's client is never called for a Sweego customer", () => {
    const SCENARIOS: Array<{ name: string; set: (q: Quota) => void; sweego: boolean }> = [
      { name: 'Sweego has no client', set: () => {}, sweego: false },
      { name: 'Sweego suspended', set: (q) => (q.off = true), sweego: true },
      { name: 'the account cap', set: (q) => (q.cap = true), sweego: true },
      { name: 'the newsletter threshold', set: (q) => (q.threshold = true), sweego: true },
      { name: 'the allowance used up', set: (q) => (q.allowance = true), sweego: true },
    ];

    it.each(SCENARIOS)(
      'under $name, no message reaches mx1',
      async ({ set, sweego: withSweego }) => {
        const mx1 = fakeClient();
        const sweego = fakeClient();
        sweego.behaviour = () => new TargetSubmissionError('refused', 'not-accepted');
        const quota = liveQuota();
        set(quota);
        shim.enqueue(LOGIN('login-1'));
        shim.enqueue(NEWSLETTER('news-1'));
        start({ mx1, sweego: withSweego ? sweego : undefined, quota });
        await settle();
        shim.simulateLostAck();
        await settle();
        expect(mx1.calls).toEqual([]);
      }
    );

    it('under a refusal of every kind, the resolver never names mx1 for a sweego route', () => {
      const kinds: SubmissionFailureKind[] = ['not-accepted', 'recipient-rejected', 'ambiguous'];
      for (const mailClass of ['transactional', 'bulk'] as const) {
        for (const kind of kinds) {
          for (const target of ['sweego', 'mx1'] as const) {
            const context: SendingContext = {
              mailClass,
              demo: false,
              sweegoConfigured: true,
              allowanceReached: true,
              accountCapReached: true,
              newsletterThresholdReached: true,
              suspended: true,
              reachedMx1: false,
              failed: { target, kind },
            };
            expect(resolveSendingTarget('sweego', context)).not.toBe('mx1');
          }
        }
      }
    });
  });

  describe('the gauge', () => {
    it('shows on /healthz how many Sweego customers wait, the oldest age, and the expired count', async () => {
      const waits = createSweegoWaits({
        initialPauseMs: 60_000,
        maxPauseMs: 60_000,
        maxWaitMs: 600_000,
        maxSingleWaitMs: 600_000,
      });
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const quota = liveQuota();
      quota.cap = true;
      shim.enqueue(LOGIN('login-1'));
      shim.enqueue(NEWSLETTER('news-1'));
      start({ mx1, sweego, quota, waits });
      await settle();
      // The newsletter waits at the cap; the log-in email goes through Sweego and is not waiting.
      const store = new DescriptorTargetStore({
        descriptorDir: '/does/not/exist',
        shimScheme: 'http',
        shimPort: 8080,
        maxStalenessMs: 60_000,
        log: createLogger(() => {}),
      });
      const server = createApp(store, () => waits.snapshot(Date.now())).listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      try {
        const body = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as {
          sweegoWaiting: { count: number; oldestAgeSeconds: number; expired: number };
        };
        expect(body.sweegoWaiting.count).toBe(1);
        expect(body.sweegoWaiting.expired).toBe(0);
        expect(body.sweegoWaiting.oldestAgeSeconds).toBeGreaterThanOrEqual(0);
      } finally {
        await new Promise((resolve) => (server as unknown as Server).close(resolve));
      }
    });
  });
});
