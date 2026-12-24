import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker, type SubmittedTracker } from '../../src/dedupe.js';
import { createDrainClient, type DrainAck, type DrainClient } from '../../src/drainClient.js';
import { createDeliveryClient, type DeliveryClient } from '../../src/deliveryClient.js';
import { createHealthState } from '../../src/health.js';
import { createBulkCap, type BulkCap } from '../../src/lanes.js';
import {
  createDeadMansSwitch,
  type DeadMansSwitch,
} from '@branchleft/ghost-platform-deadmans-switch';
import { createThrottle, type Throttle } from '../../src/throttle.js';
import { createLogger } from '../../src/log.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtpSink.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';

const DRAIN_TOKEN = 'estate-drain-token';

function message(id: string, overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id,
    domain: 'tenant.example',
    emailId: null,
    from: 'noreply@tenant.example',
    to: `reader-${id}@example.com`,
    subject: `Subject ${id}`,
    html: `<p>${id}</p>`,
    text: id,
    headers: {},
    ...overrides,
  };
}

describe('collector loop -- against real local shim servers and a real SMTP sink', () => {
  let shimA: FakeShimServer;
  let shimB: FakeShimServer;
  let shimUndescribed: FakeShimServer; // reachable, but never named by any target -- the sabotage control case
  let baseUrlA: string;
  let baseUrlB: string;
  let sink: SmtpSink;

  beforeEach(async () => {
    shimA = new FakeShimServer(DRAIN_TOKEN);
    shimB = new FakeShimServer(DRAIN_TOKEN);
    shimUndescribed = new FakeShimServer(DRAIN_TOKEN);
    [baseUrlA, baseUrlB] = await Promise.all([
      shimA.listen(),
      shimB.listen(),
      shimUndescribed.listen(),
    ]);
    sink = await startSmtpSink('collector', 'sink-secret');
  });

  afterEach(async () => {
    await Promise.all([shimA.close(), shimB.close(), shimUndescribed.close()]);
    await sink.close();
  });

  function buildRuntime(
    targets: DrainTarget[],
    overrides: {
      drainClient?: DrainClient;
      throttle?: Throttle;
      heartbeat?: DeadMansSwitch;
      dedupe?: SubmittedTracker;
    } = {}
  ) {
    const store = createFakeTargetStore(targets);
    const drainClient =
      overrides.drainClient ?? createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    // Generous by default -- not the throttle test's job, except in the
    // tests below that override it specifically to prove the throttle
    // itself.
    const throttle = overrides.throttle ?? createThrottle({ messagesPerHour: 360_000 });
    const dedupe = overrides.dedupe ?? createSubmittedTracker(60_000);
    const health = createHealthState();
    const log = createLogger(() => {});
    const runtime = createCollectorRuntime({
      store,
      drainClient,
      deliveryClient,
      throttle,
      dedupe,
      health,
      heartbeat: overrides.heartbeat,
      log,
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    return { runtime, store, deliveryClient, dedupe, health, throttle };
  }

  it('a message enqueued on a described host reaches the sink within a second', async () => {
    shimA.enqueue(message('m1'));
    const { runtime, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
    ]);
    const startedAt = Date.now();
    runtime.start();
    const [received] = await sink.waitForCount(1, 1000);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(received!.envelopeTo).toEqual(['reader-m1@example.com']);
    await runtime.stop();
    deliveryClient.close();
  });

  it('drains every described host, not just the first', async () => {
    shimA.enqueue(message('from-a'));
    shimB.enqueue(message('from-b'));
    const { runtime, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
      { id: 'tenant-b', baseUrl: baseUrlB, route: 'mx1' },
    ]);
    runtime.start();
    const received = await sink.waitForCount(2, 2000);
    expect(received.map((r) => r.envelopeTo[0]).sort()).toEqual([
      'reader-from-a@example.com',
      'reader-from-b@example.com',
    ]);
    await runtime.stop();
    deliveryClient.close();
  });

  it('CONTROL CASE: a host reachable on the network but absent from the target list is never drained', async () => {
    shimUndescribed.enqueue(message('should-never-arrive'));
    shimA.enqueue(message('from-a'));
    const { runtime, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
    ]);
    runtime.start();
    await sink.waitForCount(1, 1000); // the described host's message does arrive
    await new Promise((r) => setTimeout(r, 300)); // give the undescribed host every chance to be reached anyway
    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]!.envelopeTo).toEqual(['reader-from-a@example.com']);
    expect(shimUndescribed.drainRequests).toHaveLength(0); // never even polled
    await runtime.stop();
    deliveryClient.close();
  });

  it('a host removed from the target list mid-run stops being drained', async () => {
    const { runtime, store, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
    ]);
    runtime.start();
    await new Promise((r) => setTimeout(r, 100)); // let the loop for tenant-a actually start polling
    store.setTargets([]); // tenant-a's descriptor disappears
    await new Promise((r) => setTimeout(r, 150)); // let reconcile() retire its loop
    const requestsAtRemoval = shimA.drainRequests.length;
    shimA.enqueue(message('too-late'));
    await new Promise((r) => setTimeout(r, 300));
    expect(shimA.drainRequests.length).toBe(requestsAtRemoval); // no further polls
    expect(sink.messages).toHaveLength(0);
    await runtime.stop();
    deliveryClient.close();
  });

  it('STALE THEN FRESH: a host whose descriptor goes stale and recovers is drained again', async () => {
    const { runtime, store, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
    ]);
    runtime.start();
    await new Promise((r) => setTimeout(r, 100));
    store.setTargets([]); // descriptor goes stale: tenant-a's loop winds down
    await new Promise((r) => setTimeout(r, 150));
    store.setTargets([{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }]); // descriptor is fresh again
    shimA.enqueue(message('after-recovery'));
    await new Promise((r) => setTimeout(r, 400));
    expect(sink.messages.map((m) => m.envelopeTo[0])).toEqual([
      'reader-after-recovery@example.com',
    ]);
    await runtime.stop();
    deliveryClient.close();
  });

  it('a drain loop that throws is removed from the running set, so the next refresh restarts it', async () => {
    const real = createThrottle({ messagesPerHour: 360_000 });
    let reloads = 0;
    const crashOnFirstReload: Throttle = {
      tryTake: () => real.tryTake(),
      waitForToken: (signal) => real.waitForToken(signal),
      currentRate: () => real.currentRate(),
      empty: () => real.empty(),
      reload() {
        reloads += 1;
        if (reloads === 1) {
          throw new Error('simulated loop crash');
        }
        real.reload();
      },
    };
    shimA.enqueue(message('after-crash'));
    const { runtime, deliveryClient } = buildRuntime(
      [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
      {
        throttle: crashOnFirstReload,
      }
    );
    runtime.start();
    await new Promise((r) => setTimeout(r, 400));
    expect(reloads).toBeGreaterThanOrEqual(2); // the first loop crashed; a second one ran
    expect(sink.messages.map((m) => m.envelopeTo[0])).toEqual(['reader-after-crash@example.com']);
    await runtime.stop();
    deliveryClient.close();
  });

  it('CONTROL CASE: repeated reconciles never run two drain loops for one host at once', async () => {
    const real = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    let inFlight = 0;
    let maxInFlight = 0;
    const countingDrainClient: DrainClient = {
      async drain(target, signal) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await real.drain(target, signal);
        } finally {
          inFlight -= 1;
        }
      },
      ack: (target, acks, signal) => real.ack(target, acks, signal),
    };
    const { runtime, deliveryClient } = buildRuntime(
      [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
      {
        drainClient: countingDrainClient,
      }
    );
    runtime.start();
    await new Promise((r) => setTimeout(r, 500)); // about ten refresh-driven reconciles
    await runtime.stop();
    deliveryClient.close();
    expect(maxInFlight).toBe(1);
  });

  it('a message the sink accepts is acknowledged exactly once', async () => {
    shimA.enqueue(message('m1'));
    const { runtime, deliveryClient } = buildRuntime([
      { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
    ]);
    runtime.start();
    await sink.waitForCount(1, 1000);
    await new Promise((r) => setTimeout(r, 200)); // let the ack round-trip complete
    await runtime.stop();
    deliveryClient.close();

    const ackedIds = shimA.ackRequests.flat().map((a) => a.id);
    expect(ackedIds).toEqual(['m1']);
    // The shim's own queue is empty -- acked, not merely submitted.
    const remaining = await createDrainClient({
      drainToken: DRAIN_TOKEN,
      drainTimeoutMs: 5000,
    }).drain({
      id: 'tenant-a',
      baseUrl: baseUrlA,
      route: 'mx1',
    });
    expect(remaining).toEqual([]);
  });

  it('LOST ACK: a message whose acknowledgement never lands reaches the sink once, not twice', async () => {
    shimA.enqueue(message('m1'));

    let ackAttempts = 0;
    const realDrainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const lossyDrainClient: DrainClient = {
      drain: (target, signal) => realDrainClient.drain(target, signal),
      async ack(target, acks: DrainAck[], signal) {
        ackAttempts += 1;
        if (ackAttempts === 1) {
          // The ack never reaches the shim at all -- indistinguishable, from
          // this process's side, from a network drop in flight.
          throw new Error('simulated lost ack');
        }
        return realDrainClient.ack(target, acks, signal);
      },
    };

    const { runtime, deliveryClient } = buildRuntime(
      [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
      {
        drainClient: lossyDrainClient,
      }
    );
    runtime.start();

    // The first delivery happens; its ack is the one that gets lost.
    await sink.waitForCount(1, 1000);
    await new Promise((r) => setTimeout(r, 100));
    expect(ackAttempts).toBeGreaterThanOrEqual(1);

    // The shim never saw the ack, so from its side the row is still held --
    // simulate the lease lapsing, which re-offers the SAME id.
    shimA.simulateLostAck();

    // The second drain-and-ack pass succeeds this time.
    await new Promise((r) => setTimeout(r, 300));
    await runtime.stop();
    deliveryClient.close();

    expect(sink.messages).toHaveLength(1); // submitted exactly once despite the re-offer
    expect(sink.messages[0]!.envelopeTo).toEqual(['reader-m1@example.com']);

    const remaining = await realDrainClient.drain({
      id: 'tenant-a',
      baseUrl: baseUrlA,
      route: 'mx1',
    });
    expect(remaining).toEqual([]); // and eventually acked, clearing the shim's queue
  });

  it('RESTART: a process killed between accept and ack does not resubmit the id after it restarts', async () => {
    shimA.enqueue(message('m1'));
    const stateDir = mkdtempSync(join(tmpdir(), 'collector-dedupe-'));
    const statePath = join(stateDir, 'submitted.json');
    const realDrainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const target: DrainTarget = { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' };

    // First process: mx1 accepts the message, then the process dies before
    // the ack lands -- modelled as an ack that never reaches the shim.
    const dyingDrainClient: DrainClient = {
      drain: (t, signal) => realDrainClient.drain(t, signal),
      async ack() {
        throw new Error('process killed before the ack landed');
      },
    };
    const first = buildRuntime([target], {
      drainClient: dyingDrainClient,
      dedupe: createSubmittedTracker(60_000, Date.now, { statePath }),
    });
    first.runtime.start();
    await sink.waitForCount(1, 1000);
    await first.runtime.stop();
    first.deliveryClient.close();

    // The shim never saw the ack, so its lease lapses and it re-offers the id.
    shimA.simulateLostAck();

    // Second process: a brand-new tracker, sharing nothing with the first
    // but the state file on the volume.
    const second = buildRuntime([target], {
      dedupe: createSubmittedTracker(60_000, Date.now, { statePath }),
    });
    second.runtime.start();
    await new Promise((r) => setTimeout(r, 400));
    await second.runtime.stop();
    second.deliveryClient.close();

    expect(sink.messages).toHaveLength(1);
    const remaining = await realDrainClient.drain(target);
    expect(remaining).toEqual([]); // re-acked, not resubmitted
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('a failed GET /drain is logged and retried, not fatal to the loop', async () => {
    let drainAttempts = 0;
    const realDrainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const flakyDrainClient: DrainClient = {
      async drain(target, signal) {
        drainAttempts += 1;
        if (drainAttempts === 1) {
          throw new Error('simulated transient network failure');
        }
        return realDrainClient.drain(target, signal);
      },
      ack: (target, acks, signal) => realDrainClient.ack(target, acks, signal),
    };
    shimA.enqueue(message('m1'));
    const { runtime, deliveryClient } = buildRuntime(
      [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
      {
        drainClient: flakyDrainClient,
      }
    );
    runtime.start();
    const received = await sink.waitForCount(1, 2000);
    expect(received[0]!.envelopeTo).toEqual(['reader-m1@example.com']);
    expect(drainAttempts).toBeGreaterThanOrEqual(2);
    await runtime.stop();
    deliveryClient.close();
  });

  it('a delivery failure leaves the message unacked rather than losing or duplicating it', async () => {
    shimA.enqueue(message('m1'));
    const store = createFakeTargetStore([{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }]);
    const drainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    // Wrong credentials -- every delivery attempt fails, as if mx1 rejected the submission.
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'not-the-real-secret',
    });
    const throttle = createThrottle({ messagesPerHour: 360_000 });
    const dedupe = createSubmittedTracker(60_000);
    const health = createHealthState();
    const log = createLogger(() => {});
    const runtime = createCollectorRuntime({
      store,
      drainClient,
      deliveryClient,
      throttle,
      dedupe,
      health,
      log,
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 20,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    await new Promise((r) => setTimeout(r, 300));
    await runtime.stop();
    deliveryClient.close();

    expect(sink.messages).toHaveLength(0); // never submitted
    expect(dedupe.has('m1')).toBe(false); // never marked submitted
    expect(shimA.ackRequests.flat()).toHaveLength(0); // never acked either
    expect(health.consecutiveFailures).toBeGreaterThanOrEqual(1); // the health signal noticed
  });

  it('a descriptor refresh failure is logged and does not stop the loop', async () => {
    shimA.enqueue(message('m1'));
    let refreshCalls = 0;
    const realStore = createFakeTargetStore([{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }]);
    const flakyStore = {
      get targets() {
        return realStore.targets;
      },
      isStale: false,
      async refresh(): Promise<void> {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          throw new Error('simulated descriptor directory outage');
        }
        return realStore.refresh();
      },
    };
    const drainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    const throttle = createThrottle({ messagesPerHour: 360_000 });
    const dedupe = createSubmittedTracker(60_000);
    const health = createHealthState();
    const log = createLogger(() => {});
    const runtime = createCollectorRuntime({
      store: flakyStore,
      drainClient,
      deliveryClient,
      throttle,
      dedupe,
      health,
      log,
      descriptorRefreshMs: 30,
      drainRetryBackoffMs: 20,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    const received = await sink.waitForCount(1, 2000);
    expect(received[0]!.envelopeTo).toEqual(['reader-m1@example.com']);
    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    await runtime.stop();
    deliveryClient.close();
  });

  describe('the estate-wide throttle, proven at the seam it actually changed', () => {
    let throttleDir: string;

    beforeEach(() => {
      throttleDir = mkdtempSync(join(tmpdir(), 'collector-throttle-wiring-'));
    });

    afterEach(() => {
      rmSync(throttleDir, { recursive: true, force: true });
    });

    it('a message queued shortly AFTER an edit, on an otherwise-idle collector, sees the new rate -- proactive reload, not only reload-while-waiting', async () => {
      // Isolates the idle-collector reload path (no in-flight message ever
      // calls waitForToken(), so only collectorLoop.ts's own per-iteration
      // reload can pick up the edit) from the already-covered
      // reload-while-waiting path.
      // See ../../README.md#collectorloop-test-proactive-throttle-reload.
      const configPath = join(throttleDir, 'throttle.json');
      writeFileSync(configPath, JSON.stringify({ messagesPerHour: 5 }));
      const throttle = createThrottle({ configPath, messagesPerHour: 5 });

      const { runtime, deliveryClient } = buildRuntime(
        [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
        {
          throttle,
        }
      );
      runtime.start();
      await new Promise((r) => setTimeout(r, 150)); // several empty-poll iterations with nothing queued

      writeFileSync(configPath, JSON.stringify({ messagesPerHour: 999 }));
      await new Promise((r) => setTimeout(r, 150)); // more idle iterations -- the ONLY way this rate can already be loaded

      expect(throttle.currentRate()).toBe(999);

      await runtime.stop();
      deliveryClient.close();
    });

    it('SHARED BUCKET: two hosts drained concurrently draw from ONE estate-wide ceiling, not one bucket each', async () => {
      const throttle = createThrottle({ messagesPerHour: 3600 }); // 1 token/second of real wall-clock time
      shimA.enqueue(message('from-a'));
      shimB.enqueue(message('from-b'));
      const { runtime, deliveryClient } = buildRuntime(
        [
          { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
          { id: 'tenant-b', baseUrl: baseUrlB, route: 'mx1' },
        ],
        { throttle }
      );
      runtime.start();

      const received = await sink.waitForCount(2, 3000);
      const [first, second] = [...received].sort((a, b) => a.receivedAt - b.receivedAt);
      // One shared bucket starting with exactly one grace token means the
      // FIRST message (whichever host it came from) goes out immediately,
      // and the SECOND -- regardless of which host it is on -- has to wait
      // for the bucket to refill at 1/second. A comfortable margin under
      // the full second accounts for scheduler jitter without weakening
      // the property: two independent per-host buckets (the sabotage
      // below) would both have their own grace token and this gap would
      // read close to zero.
      expect(second!.receivedAt - first!.receivedAt).toBeGreaterThanOrEqual(700);

      await runtime.stop();
      deliveryClient.close();
    });
  });

  describe('the heartbeat reflects real submission health through the running loop', () => {
    it('a collector failing every real submission becomes unhealthy through health.recordFailure(), wired to an actual delivery failure', async () => {
      shimA.enqueue(message('m1'));
      const store = createFakeTargetStore([{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }]);
      const drainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
      // Wrong credentials -- every submission mx1 (the sink) is offered fails, as if the estate's real credential were rejected.
      const deliveryClient = createDeliveryClient({
        host: '127.0.0.1',
        port: sink.port,
        secure: false,
        user: 'collector',
        pass: 'not-the-real-secret',
      });
      const throttle = createThrottle({ messagesPerHour: 360_000 });
      const dedupe = createSubmittedTracker(60_000);
      const health = createHealthState();
      const log = createLogger(() => {});
      const runtime = createCollectorRuntime({
        store,
        drainClient,
        deliveryClient,
        throttle,
        dedupe,
        health,
        log,
        descriptorRefreshMs: 50,
        drainRetryBackoffMs: 20,
        emptyPollBackoffMs: 20,
      });

      runtime.start();
      // m1 is claimed ('held') on the first drain and its delivery fails,
      // leaving it held and unacked -- exactly the real shim's behaviour
      // (routes/drain.ts). Nothing re-offers a held row until its lease
      // lapses; simulateLostAck() stands in for that lapse so the SAME
      // message keeps failing to submit across several real drain/deliver
      // cycles, the way a genuinely wedged credential would in production.
      await vi.waitFor(() => expect(health.consecutiveFailures).toBeGreaterThanOrEqual(1));
      shimA.simulateLostAck();
      await vi.waitFor(() => expect(health.consecutiveFailures).toBeGreaterThanOrEqual(2));
      shimA.simulateLostAck();
      await vi.waitFor(() => expect(health.consecutiveFailures).toBeGreaterThanOrEqual(3));
      expect(health.isHealthy(3)).toBe(false); // this is what a wired heartbeat's shouldPing() would read

      await runtime.stop();
      deliveryClient.close();
    });
  });

  describe("the dead man's switch pings once per completed poll cycle, through the real loop", () => {
    it('an idle host -- reachable, described, nothing queued -- still pings on every empty cycle', async () => {
      const pings = vi.fn();
      const heartbeat: DeadMansSwitch = { onCycleComplete: pings };
      const { runtime, deliveryClient } = buildRuntime(
        [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
        {
          heartbeat,
        }
      );
      runtime.start();
      // emptyPollBackoffMs is 20ms in buildRuntime -- several idle cycles
      // comfortably complete inside this window with nothing ever enqueued.
      await vi.waitFor(() => expect(pings.mock.calls.length).toBeGreaterThanOrEqual(3));
      await runtime.stop();
      deliveryClient.close();
    });

    it('a cycle that actually drains and delivers something still pings, same as an empty one', async () => {
      shimA.enqueue(message('m1'));
      const pings = vi.fn();
      const heartbeat: DeadMansSwitch = { onCycleComplete: pings };
      const { runtime, deliveryClient } = buildRuntime(
        [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
        {
          heartbeat,
        }
      );
      runtime.start();
      await sink.waitForCount(1, 1000);
      await vi.waitFor(() => expect(pings.mock.calls.length).toBeGreaterThanOrEqual(1));
      await runtime.stop();
      deliveryClient.close();
    });

    it('a drain failure against one host never reports a completed cycle for it -- the failing iteration is not counted', async () => {
      // Per-host gating: a host that cannot complete a cycle must not
      // report success, so collectorLoop.ts's drain-failure branch calls
      // heartbeat.onCycleComplete() for NEITHER this host nor the switch
      // as a whole -- the loop keeps retrying (it is not stuck), it just
      // never counts as a success while the failure persists.
      const failingDrainClient: DrainClient = {
        drain: () => Promise.reject(new Error('simulated: host unreachable')),
        ack: () => Promise.resolve({ acked: [], alreadyHandled: [], unknown: [] }),
      };
      const pings = vi.fn();
      const heartbeat: DeadMansSwitch = { onCycleComplete: pings };
      const { runtime, deliveryClient } = buildRuntime(
        [{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }],
        {
          drainClient: failingDrainClient,
          heartbeat,
        }
      );
      runtime.start();
      await new Promise((r) => setTimeout(r, 200)); // several failed-drain retries elapse
      expect(pings).not.toHaveBeenCalled();
      await runtime.stop();
      deliveryClient.close();
    });

    it('with no heartbeat supplied, the loop runs exactly as before -- the dependency is optional, not required', async () => {
      shimA.enqueue(message('m1'));
      const { runtime, deliveryClient } = buildRuntime([
        { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
      ]);
      runtime.start();
      const received = await sink.waitForCount(1, 1000);
      expect(received[0]!.envelopeTo).toEqual(['reader-m1@example.com']);
      await runtime.stop();
      deliveryClient.close();
    });

    it('SABOTAGE CONTROL -- removing the empty-cycle onCycleComplete() call from collectorLoop.ts fails this test at the GREEN assertion', async () => {
      // The control for collectorLoop.ts's empty-cycle onCycleComplete()
      // call, which pings the switch for an idle host. With that call
      // removed, an idle runtime never reaches the switch, so `pings`
      // stays at zero and the final vi.waitFor below fails. The failing
      // assertion is that final one, not any stub earlier in this test.
      // Against a genuinely idle host a missing ping looks like a wedged
      // loop: the switch would go Late then Down for a healthy worker.
      const store = createFakeTargetStore([{ id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' }]);
      const drainClient = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
      const deliveryClient = createDeliveryClient({
        host: '127.0.0.1',
        port: sink.port,
        secure: false,
        user: 'collector',
        pass: 'sink-secret',
      });
      const throttle = createThrottle({ messagesPerHour: 360_000 });
      const dedupe = createSubmittedTracker(60_000);
      const health = createHealthState();
      const log = createLogger(() => {});

      const pings = vi.fn();
      // The real wiring, same idle scenario: nothing is enqueued on shimA,
      // so every cycle is empty and onCycleComplete() must still fire on
      // each one. Removing that call from collectorLoop.ts leaves `pings`
      // at zero and this test fails.
      const realHeartbeat = createDeadMansSwitch({
        minIntervalMs: 0,
        url: 'https://heartbeat.example/ping',
        log,
        getExpectedTargetIds: () => store.targets.map((t) => t.id),
        fetchImpl: (async () => {
          pings();
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch,
      });
      const greenRuntime = createCollectorRuntime({
        store,
        drainClient,
        deliveryClient,
        throttle,
        dedupe,
        health,
        heartbeat: realHeartbeat,
        log,
        descriptorRefreshMs: 50,
        drainRetryBackoffMs: 50,
        emptyPollBackoffMs: 20,
      });
      greenRuntime.start();
      await vi.waitFor(() => expect(pings.mock.calls.length).toBeGreaterThanOrEqual(3)); // GREEN
      await greenRuntime.stop();
      deliveryClient.close();
    });
  });

  describe(
    'PER-HOST GATING: the switch pings only once EVERY described host has ' +
      'completed a cycle since the last ping',
    () => {
      function buildTwoHostRuntime(drainClient: DrainClient, fetchImpl: typeof fetch) {
        const store = createFakeTargetStore([
          { id: 'tenant-a', baseUrl: baseUrlA, route: 'mx1' },
          { id: 'tenant-b', baseUrl: baseUrlB, route: 'mx1' },
        ]);
        const deliveryClient = createDeliveryClient({
          host: '127.0.0.1',
          port: sink.port,
          secure: false,
          user: 'collector',
          pass: 'sink-secret',
        });
        const throttle = createThrottle({ messagesPerHour: 360_000 });
        const dedupe = createSubmittedTracker(60_000);
        const health = createHealthState();
        const log = createLogger(() => {});
        const heartbeat = createDeadMansSwitch({
          minIntervalMs: 0,
          url: 'https://heartbeat.example/ping',
          log,
          fetchImpl,
          getExpectedTargetIds: () => store.targets.map((t) => t.id),
        });
        const runtime = createCollectorRuntime({
          store,
          drainClient,
          deliveryClient,
          throttle,
          dedupe,
          health,
          heartbeat,
          log,
          descriptorRefreshMs: 50,
          drainRetryBackoffMs: 30,
          emptyPollBackoffMs: 20,
        });
        return { runtime, deliveryClient };
      }

      it('ALL HOSTS EMPTY: two idle described hosts still ping -- zero mail across the estate is not a failure', async () => {
        const realDrainClient = createDrainClient({
          drainToken: DRAIN_TOKEN,
          drainTimeoutMs: 5000,
        });
        const pings = vi.fn();
        const fetchImpl = (async () => {
          pings();
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch;
        const { runtime, deliveryClient } = buildTwoHostRuntime(realDrainClient, fetchImpl);
        runtime.start();
        await vi.waitFor(() => expect(pings.mock.calls.length).toBeGreaterThanOrEqual(1));
        await runtime.stop();
        deliveryClient.close();
      });

      it('ONE HOST PERMANENTLY FAILING: tenant-a keeps completing cycles, tenant-b never drains successfully -- no ping ever', async () => {
        const realDrainClient = createDrainClient({
          drainToken: DRAIN_TOKEN,
          drainTimeoutMs: 5000,
        });
        const perTargetDrainClient: DrainClient = {
          drain: (target, signal) => {
            if (target.id === 'tenant-b') {
              return Promise.reject(new Error('simulated: tenant-b permanently unreachable'));
            }
            return realDrainClient.drain(target, signal);
          },
          ack: (target, acks, signal) => realDrainClient.ack(target, acks, signal),
        };
        const pings = vi.fn();
        const fetchImpl = (async () => {
          pings();
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch;
        const { runtime, deliveryClient } = buildTwoHostRuntime(perTargetDrainClient, fetchImpl);
        runtime.start();
        // Give tenant-a several successful empty cycles and tenant-b
        // several failed retries -- if the SABOTAGE (any target completing
        // pings, rather than every target) were still in place, tenant-a
        // alone would already have pinged repeatedly by now.
        await new Promise((r) => setTimeout(r, 250));
        expect(pings).not.toHaveBeenCalled();
        await runtime.stop();
        deliveryClient.close();
      });

      it("ONE HOST WEDGED: tenant-b's drain never resolves at all -- no ping while it is stuck", async () => {
        const realDrainClient = createDrainClient({
          drainToken: DRAIN_TOKEN,
          drainTimeoutMs: 5000,
        });
        // A genuinely wedged host's own drain() call never settles -- and,
        // by construction, nothing can ever cancel it either (production
        // collectorLoop.ts passes no AbortSignal into drain()). unwedge()
        // exists only so this test can let the pending await resolve
        // AFTER the assertion, so runtime.stop() -- which waits for every
        // target loop to notice `stopped` and exit -- does not hang the
        // test suite forever the way a real wedge legitimately would.
        let unwedge: (() => void) | undefined;
        const wedgedDrain = new Promise<never[]>((resolve) => {
          unwedge = () => resolve([]);
        });
        const perTargetDrainClient: DrainClient = {
          drain: (target, signal) => {
            if (target.id === 'tenant-b') {
              return wedgedDrain;
            }
            return realDrainClient.drain(target, signal);
          },
          ack: (target, acks, signal) => realDrainClient.ack(target, acks, signal),
        };
        const pings = vi.fn();
        const fetchImpl = (async () => {
          pings();
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch;
        const { runtime, deliveryClient } = buildTwoHostRuntime(perTargetDrainClient, fetchImpl);
        runtime.start();
        await new Promise((r) => setTimeout(r, 250)); // tenant-a completes several cycles; tenant-b's loop is stuck on its first
        expect(pings).not.toHaveBeenCalled();
        unwedge?.();
        await new Promise((r) => setTimeout(r, 50)); // let tenant-b's now-unstuck iteration reach its next stop-check
        await runtime.stop();
        deliveryClient.close();
      });

      it('RECOVERY: once the failing host starts completing cycles again, pinging resumes', async () => {
        const realDrainClient = createDrainClient({
          drainToken: DRAIN_TOKEN,
          drainTimeoutMs: 5000,
        });
        let tenantBFailing = true;
        const perTargetDrainClient: DrainClient = {
          drain: (target, signal) => {
            if (target.id === 'tenant-b' && tenantBFailing) {
              return Promise.reject(new Error('simulated: tenant-b unreachable for now'));
            }
            return realDrainClient.drain(target, signal);
          },
          ack: (target, acks, signal) => realDrainClient.ack(target, acks, signal),
        };
        const pings = vi.fn();
        const fetchImpl = (async () => {
          pings();
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch;
        const { runtime, deliveryClient } = buildTwoHostRuntime(perTargetDrainClient, fetchImpl);
        runtime.start();
        await new Promise((r) => setTimeout(r, 200));
        expect(pings).not.toHaveBeenCalled(); // silenced while tenant-b fails

        tenantBFailing = false; // tenant-b recovers
        await vi.waitFor(() => expect(pings.mock.calls.length).toBeGreaterThanOrEqual(1));
        await runtime.stop();
        deliveryClient.close();
      });
    }
  );
});

/**
 * A bulk bucket whose waits can be cut short at shutdown. Without this a test
 * that leaves bulk waiting for an hour's token would make runtime.stop() hang.
 */
function gatedThrottle(inner: Throttle): { throttle: Throttle; release: () => void } {
  const controller = new AbortController();
  return {
    throttle: {
      ...inner,
      waitForToken: () => inner.waitForToken(controller.signal),
    },
    release: () => controller.abort(new Error('test shutdown')),
  };
}

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('collector loop -- login and bulk lanes', () => {
  const LOGIN_ID = 'login-m';
  const LOGIN_TO = `reader-${LOGIN_ID}@example.com`;
  let shim: FakeShimServer;
  let baseUrl: string;
  let sink: SmtpSink;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN);
    baseUrl = await shim.listen();
    sink = await startSmtpSink('collector', 'sink-secret');
  });

  afterEach(async () => {
    await shim.close();
    await sink.close();
  });

  function runtimeFor(opts: {
    throttle: Throttle;
    loginThrottle?: Throttle;
    bulkCap?: BulkCap;
    wrapDelivery?: (inner: DeliveryClient) => DeliveryClient;
    wrapDrain?: (inner: DrainClient) => DrainClient;
    dedupe?: SubmittedTracker;
  }) {
    const store = createFakeTargetStore([{ id: 'tenant-a', baseUrl, route: 'mx1' }]);
    const realDrain = createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 });
    const drainClient = opts.wrapDrain ? opts.wrapDrain(realDrain) : realDrain;
    const real = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    const deliveryClient = opts.wrapDelivery ? opts.wrapDelivery(real) : real;
    const runtime = createCollectorRuntime({
      store,
      drainClient,
      deliveryClient,
      throttle: opts.throttle,
      loginThrottle: opts.loginThrottle,
      bulkCap: opts.bulkCap,
      dedupe: opts.dedupe ?? createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    return { runtime, deliveryClient };
  }

  it('login mail in a batch behind a bulk backlog is submitted first', async () => {
    shim.enqueue(message('bulk-1', { emailId: 'campaign-1' }));
    shim.enqueue(message('bulk-2', { emailId: 'campaign-1' }));
    shim.enqueue(message(LOGIN_ID));
    const bulk = gatedThrottle(createThrottle({ messagesPerHour: 1 }));
    const { runtime, deliveryClient } = runtimeFor({
      throttle: bulk.throttle,
      loginThrottle: createThrottle({ messagesPerHour: 360_000 }),
    });
    runtime.start();
    const [first] = await sink.waitForCount(1, 1000);
    expect(first!.envelopeTo).toEqual([LOGIN_TO]);
    bulk.release();
    await runtime.stop();
    deliveryClient.close();
  });

  it('login mail spends its own bucket, so an exhausted bulk bucket does not hold it', async () => {
    const bulkInner = createThrottle({ messagesPerHour: 1 });
    bulkInner.tryTake(); // the bulk bucket is empty before the login message arrives
    const bulk = gatedThrottle(bulkInner);
    shim.enqueue(message(LOGIN_ID));
    const { runtime, deliveryClient } = runtimeFor({
      throttle: bulk.throttle,
      loginThrottle: createThrottle({ messagesPerHour: 360_000 }),
    });
    runtime.start();
    const [first] = await sink.waitForCount(1, 1000);
    expect(first!.envelopeTo).toEqual([LOGIN_TO]);
    bulk.release();
    await runtime.stop();
    deliveryClient.close();
  });

  it('a ramp file holds bulk to its day-0 rate: only the grace token goes in the first second', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'collector-ramp-'));
    try {
      const rampPath = join(dir, 'ramp.json');
      writeFileSync(
        rampPath,
        JSON.stringify({
          startedAt: new Date().toISOString(),
          steps: [
            { afterDays: 0, messagesPerHour: 1 },
            { afterDays: 1, messagesPerHour: 360_000 },
          ],
        })
      );
      const bulkCap = createBulkCap({ rampPath });
      const bulk = gatedThrottle(
        createThrottle({
          messagesPerHour: 360_000,
          rateFor: (configured, nowMs) => bulkCap.rateFor(configured, nowMs),
        })
      );
      for (const id of ['bulk-1', 'bulk-2', 'bulk-3']) {
        shim.enqueue(message(id, { emailId: 'campaign-1' }));
      }
      const { runtime, deliveryClient } = runtimeFor({ throttle: bulk.throttle, bulkCap });
      runtime.start();
      await sink.waitForCount(1, 1000);
      await new Promise((r) => setTimeout(r, 400));
      expect(sink.messages).toHaveLength(1); // ignoring the ramp would drain all three here
      bulk.release();
      await runtime.stop();
      deliveryClient.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a bulk deferral from mx1 halves the bulk rate for the hold period', async () => {
    const bulkCap = createBulkCap();
    let failures = 0;
    const deferOnce = (inner: DeliveryClient): DeliveryClient => ({
      deliver: async (msg, targetId) => {
        if (msg.emailId && failures === 0) {
          failures += 1;
          const reply = '421 4.7.28 Unusual rate, slow down';
          throw Object.assign(new Error(reply), { responseCode: 421, response: reply });
        }
        return inner.deliver(msg, targetId);
      },
      close: () => inner.close(),
    });
    shim.enqueue(message('bulk-1', { emailId: 'campaign-1' }));
    const { runtime, deliveryClient } = runtimeFor({
      throttle: createThrottle({
        messagesPerHour: 3600,
        rateFor: (configured, nowMs) => bulkCap.rateFor(configured, nowMs),
      }),
      bulkCap,
      wrapDelivery: deferOnce,
    });
    runtime.start();
    await waitUntil(() => failures === 1);
    await waitUntil(() => bulkCap.rateFor(3600, Date.now()) === 1800);
    expect(bulkCap.rateFor(3600, Date.now())).toBe(1800);
    await runtime.stop();
    deliveryClient.close();
  });

  it('a login deferral does not slow the bulk lane', async () => {
    const bulkCap = createBulkCap();
    const deferLogin = (inner: DeliveryClient): DeliveryClient => ({
      deliver: async (msg, targetId) => {
        if (!msg.emailId) {
          const reply = '421 4.7.28 Unusual rate, slow down';
          throw Object.assign(new Error(reply), { responseCode: 421, response: reply });
        }
        return inner.deliver(msg, targetId);
      },
      close: () => inner.close(),
    });
    shim.enqueue(message(LOGIN_ID));
    const { runtime, deliveryClient } = runtimeFor({
      throttle: createThrottle({ messagesPerHour: 3600 }),
      bulkCap,
      wrapDelivery: deferLogin,
    });
    runtime.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(bulkCap.rateFor(3600, Date.now())).toBe(3600);
    await runtime.stop();
    deliveryClient.close();
  });
  it('DEFERRAL BURST: a full bucket at 100 per hour, halved to 50 by a deferral, releases nothing at once', async () => {
    let clockSec = 0;
    const bulkCap = createBulkCap({ now: () => clockSec * 1000 });
    const throttle = createThrottle({
      messagesPerHour: 100,
      now: () => clockSec,
      rateFor: (configured, nowMs) => bulkCap.rateFor(configured, nowMs),
    });
    clockSec += 3600; // the bucket is full when the first bulk message arrives
    let deferred = false;
    const deferOnce = (inner: DeliveryClient): DeliveryClient => ({
      deliver: async (msg, targetId) => {
        if (!deferred) {
          deferred = true;
          const reply = '421 4.7.28 Unusual rate, slow down';
          throw Object.assign(new Error(reply), { responseCode: 421, response: reply });
        }
        return inner.deliver(msg, targetId);
      },
      close: () => inner.close(),
    });
    shim.enqueue(message('bulk-1', { emailId: 'campaign-1' }));
    const { runtime, deliveryClient } = runtimeFor({
      throttle,
      bulkCap,
      wrapDelivery: deferOnce,
    });
    runtime.start();
    await waitUntil(() => bulkCap.rateFor(100, clockSec * 1000) === 50);
    await new Promise((r) => setTimeout(r, 50)); // let the loop finish handling the deferral
    let burst = 0;
    while (throttle.tryTake() && burst < 200) {
      burst += 1;
    }
    expect(burst).toBe(0);
    await runtime.stop();
    deliveryClient.close();
  });

  it('LONG BATCH: ids sent in a batch longer than the dedupe TTL are not resent when the ack fails', async () => {
    const TTL_MS = 60 * 60 * 1000;
    const STEP_MS = 40 * 60 * 1000; // one bulk token every 40 minutes: three messages take two hours
    let clockMs = 0;
    const dedupe = createSubmittedTracker(TTL_MS, () => clockMs);
    const slowBucket: Throttle = {
      tryTake: () => true,
      waitForToken: async () => {
        clockMs += STEP_MS; // the fake clock moves, nothing really sleeps
      },
      reload: () => {},
      currentRate: () => 1.5,
      empty: () => {},
    };
    for (const id of ['bulk-1', 'bulk-2', 'bulk-3']) {
      shim.enqueue(message(id, { emailId: 'campaign-1' }));
    }
    let ackAttempts = 0;
    const lossyAck = (inner: DrainClient): DrainClient => ({
      drain: (target, signal) => inner.drain(target, signal),
      ack: async (target, acks, signal) => {
        ackAttempts += 1;
        if (ackAttempts === 1) {
          throw new Error('simulated lost ack');
        }
        return inner.ack(target, acks, signal);
      },
    });
    const { runtime, deliveryClient } = runtimeFor({
      throttle: slowBucket,
      wrapDrain: lossyAck,
      dedupe,
    });
    runtime.start();
    await sink.waitForCount(3, 2000);
    await waitUntil(() => ackAttempts === 1);
    expect(clockMs).toBeGreaterThan(TTL_MS); // the batch really did outlast the TTL
    dedupe.sweep(); // the sweep the runtime runs on its own timer
    shim.simulateLostAck(); // the lease lapses and all three are re-offered
    await waitUntil(() => shim.ackRequests.length === 1);
    await runtime.stop();
    deliveryClient.close();
    expect(sink.messages.map((m) => m.envelopeTo[0]).sort()).toEqual([
      'reader-bulk-1@example.com',
      'reader-bulk-2@example.com',
      'reader-bulk-3@example.com',
    ]);
  });
});
