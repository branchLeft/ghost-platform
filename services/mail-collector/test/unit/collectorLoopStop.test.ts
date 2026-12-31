import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime, type CollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker, type SubmittedTracker } from '../../src/dedupe.js';
import { createDrainClient, type DrainClient } from '../../src/drainClient.js';
import { createDeliveryClient, type DeliveryClient } from '../../src/deliveryClient.js';
import { createDemoCeilings } from '../../src/demoCeilings.js';
import { createDemoContainment, descriptorOwnerRecipients } from '../../src/demoContainment.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { createHealthState } from '../../src/health.js';
import type { Ip2Lane } from '../../src/ip2Lane.js';
import { createLogger, type Logger } from '../../src/log.js';
import { createThrottle, type Throttle } from '../../src/throttle.js';
import { FakeShimServer, type QueuedMessage } from '../helpers/fakeShimServer.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtpSink.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { DRAIN_TOKEN, settle, until } from '../helpers/loopHarness.js';

// Stop behaviour of the collector loop: a stop ends the message in flight,
// starts no other, aborts a long poll and a token wait, and gives back what a
// message took before a wait that it never got past.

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

/** Resolves when `stop()` settles, or with 'still running' after `ms`. */
function stopWithin(runtime: CollectorRuntime, ms: number): Promise<'stopped' | 'still running'> {
  return Promise.race([
    runtime.stop().then(() => 'stopped' as const),
    new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), ms)),
  ]);
}

/** Records every log line, so a test can read which events were written. */
function recordingLog(): { log: Logger; events: string[] } {
  const events: string[] = [];
  const log = createLogger((line) => {
    events.push((JSON.parse(line) as { event: string }).event);
  });
  return { log, events };
}

/** A throttle that grants nothing until `grant()`, and rejects its wait when the signal aborts. */
function gatedThrottle(): { throttle: Throttle; grant: () => void; waits: () => number } {
  const grants: Array<() => void> = [];
  let waitCalls = 0;
  const throttle: Throttle = {
    tryTake: () => false,
    waitForToken(signal?: AbortSignal) {
      waitCalls += 1;
      return new Promise<void>((resolve, reject) => {
        grants.push(resolve);
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('waitForToken aborted')),
          { once: true }
        );
      });
    },
    empty() {},
    reload() {},
    currentRate: () => 0,
  };
  return {
    throttle,
    grant: () => grants.forEach((g) => g()),
    waits: () => waitCalls,
  };
}

describe('collector loop stop -- against real local shim servers and a real SMTP sink', () => {
  let shim: FakeShimServer;
  let baseUrl: string;
  let sink: SmtpSink;
  let stateDir: string;
  let target: DrainTarget;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN);
    baseUrl = await shim.listen();
    target = { id: 'tenant-a', baseUrl, route: 'mx1' };
    sink = await startSmtpSink('collector', 'sink-secret');
    stateDir = mkdtempSync(join(tmpdir(), 'collector-stop-'));
  });

  afterEach(async () => {
    await shim.close();
    await sink.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function trackerAt(statePath: string): SubmittedTracker {
    return createSubmittedTracker(60_000, Date.now, { statePath });
  }

  function buildRuntime(overrides: {
    drainClient?: DrainClient;
    throttle?: Throttle;
    dedupe?: SubmittedTracker;
    log?: Logger;
    emptyPollBackoffMs?: number;
    demoContainment?: ReturnType<typeof createDemoContainment>;
    ip2Lane?: Ip2Lane;
    deliveryClient?: DeliveryClient;
  }) {
    const deliveryClient =
      overrides.deliveryClient ??
      createDeliveryClient({
        host: '127.0.0.1',
        port: sink.port,
        secure: false,
        user: 'collector',
        pass: 'sink-secret',
      });
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore([target]),
      drainClient:
        overrides.drainClient ??
        createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 15_000 }),
      deliveryClient,
      throttle: overrides.throttle ?? createThrottle({ messagesPerHour: 360_000 }),
      demoContainment: overrides.demoContainment,
      ip2Lane: overrides.ip2Lane,
      dedupe: overrides.dedupe ?? createSubmittedTracker(60_000),
      health: createHealthState(),
      log: overrides.log ?? createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: overrides.emptyPollBackoffMs ?? 20,
    });
    return { runtime, deliveryClient };
  }

  it('STOP-BATCH: a stop during the first of three ends that message, starts no other, acks it, and a second runtime delivers the rest once', async () => {
    shim.enqueue(message('m1'));
    shim.enqueue(message('m2'));
    shim.enqueue(message('m3'));
    const statePath = join(stateDir, 'submitted.json');

    // The first delivery is held in flight until the test has called stop().
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => (firstStarted = resolve));
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const real = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    let calls = 0;
    const heldFirst: DeliveryClient = {
      async deliver(msg, targetId) {
        calls += 1;
        if (calls === 1) {
          firstStarted();
          await firstGate;
        }
        return real.deliver(msg, targetId);
      },
      close: () => real.close(),
    };

    const first = buildRuntime({
      deliveryClient: heldFirst,
      dedupe: trackerAt(statePath),
    });
    first.runtime.start();
    await started;
    const stopping = first.runtime.stop();
    releaseFirst();
    await stopping;
    first.deliveryClient.close();

    expect(
      sink.messages.map((m) => m.envelopeTo[0]),
      'a stop starts no second message of the batch'
    ).toEqual(['reader-m1@example.com']);
    expect(
      shim.ackRequests.flat().map((a) => a.id),
      'the message that was submitted is acked, and nothing else'
    ).toEqual(['m1']);

    // The shim's lease lapses on m2 and m3, which were drained and never acked.
    shim.simulateLostAck();
    const second = buildRuntime({ dedupe: trackerAt(statePath) });
    second.runtime.start();
    await sink.waitForCount(3, 3000);
    await settle();
    await second.runtime.stop();
    second.deliveryClient.close();

    const recipients = sink.messages.map((m) => m.envelopeTo[0]).sort();
    expect(recipients, 'each of the three messages reaches the sink exactly once').toEqual([
      'reader-m1@example.com',
      'reader-m2@example.com',
      'reader-m3@example.com',
    ]);
  });

  it('STOP-LONG-POLL: a stop aborts a poll that would hold for 10 s, quickly, with no drain_failed', async () => {
    const { log, events } = recordingLog();
    let polls = 0;
    const holdingDrain: DrainClient = {
      drain: (_t, signal) => {
        polls += 1;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve([]), 10_000);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('drain aborted'));
            },
            { once: true }
          );
        });
      },
      ack: async () => ({ acked: [], alreadyHandled: [], unknown: [] }),
    };
    const { runtime, deliveryClient } = buildRuntime({ drainClient: holdingDrain, log });
    runtime.start();
    await until(() => polls > 0, 'the first long poll began');

    const startedAt = Date.now();
    const outcome = await stopWithin(runtime, 2000);
    deliveryClient.close();

    expect(outcome, 'stop ends the long poll at once, not after its 10 s hold').toBe('stopped');
    expect(Date.now() - startedAt, 'stop took under 2 s').toBeLessThan(2000);
    expect(events, 'an aborted poll is not logged as a failed drain').not.toContain('drain_failed');
  });

  it('STOP-DEAD-POLL: a message claimed by a poll the stop has just aborted is offered again when its lease lapses, and sent once', async () => {
    const leasedShim = new FakeShimServer(DRAIN_TOKEN, { leaseMs: 300 });
    const leasedUrl = await leasedShim.listen();
    target = { id: 'tenant-a', baseUrl: leasedUrl, route: 'mx1' };

    // The order that loses the claim: the poll's request is on the wire, the
    // stop aborts it, a message is queued, and only then does the spool read the
    // request. fetch publishes `sendHeaders` as it writes the request, so the
    // microtask below runs after the write and before the spool, which shares
    // this event loop, can read it.
    const first = buildRuntime({});
    let stopped: Promise<void> | undefined;
    const onSendHeaders = (event: unknown): void => {
      const { request } = event as { request: { origin: unknown; path: string } };
      if (stopped === undefined && request.path === '/drain' && request.origin === leasedUrl) {
        stopped = Promise.resolve().then(() => {
          const stopping = first.runtime.stop();
          leasedShim.enqueue(message('m1'));
          return stopping;
        });
      }
    };
    subscribe('undici:client:sendHeaders', onSendHeaders);
    try {
      first.runtime.start();
      await until(() => stopped !== undefined, 'the first poll was written');
      await stopped;
    } finally {
      unsubscribe('undici:client:sendHeaders', onSendHeaders);
      first.deliveryClient.close();
    }

    const second = buildRuntime({});
    try {
      second.runtime.start();
      await until(() => leasedShim.ackRequests.length > 0, 'the second runtime acked the message');
      await settle();
    } finally {
      await second.runtime.stop();
      second.deliveryClient.close();
      await leasedShim.close();
    }

    expect(
      leasedShim.ackRequests,
      'claim 1 went to the aborted poll, claim 2 to the second runtime'
    ).toEqual([[{ id: 'm1', drainCount: 2 }]]);
    expect(
      sink.messages.map((m) => m.envelopeTo[0]),
      'the message is sent once'
    ).toEqual(['reader-m1@example.com']);
  });

  it('STOP-BACKOFF: a stop ends the wait between empty polls at once', async () => {
    const { runtime, deliveryClient } = buildRuntime({ emptyPollBackoffMs: 10_000 });
    runtime.start();
    await settle();
    await settle();

    const startedAt = Date.now();
    const outcome = await stopWithin(runtime, 2000);
    deliveryClient.close();

    expect(outcome, 'stop ends the empty-poll backoff at once').toBe('stopped');
    expect(Date.now() - startedAt, 'stop took under 2 s').toBeLessThan(2000);
  });

  it('STOP-TOKEN: a stop while waiting for a token does not send, ack or mark the message, and a second runtime sends it once', async () => {
    shim.enqueue(message('m1', { emailId: 'email-m1' }));
    const statePath = join(stateDir, 'submitted.json');
    const gate = gatedThrottle();

    const first = buildRuntime({ throttle: gate.throttle, dedupe: trackerAt(statePath) });
    first.runtime.start();
    await until(() => gate.waits() > 0, 'the message began waiting for a token');

    const outcome = await stopWithin(first.runtime, 2000);
    gate.grant();
    first.deliveryClient.close();

    expect(outcome, 'stop ends the token wait at once').toBe('stopped');
    expect(sink.messages, 'a message waiting for a token is not sent').toHaveLength(0);
    expect(shim.ackRequests, 'a message waiting for a token is not acked').toEqual([]);

    shim.simulateLostAck();
    const second = buildRuntime({ dedupe: trackerAt(statePath) });
    second.runtime.start();
    await sink.waitForCount(1, 3000);
    await settle();
    await second.runtime.stop();
    second.deliveryClient.close();

    expect(
      sink.messages.map((m) => m.envelopeTo[0]),
      'the message is sent once, by the second runtime'
    ).toEqual(['reader-m1@example.com']);
  });

  it('STOP-DEMO-PLACE: a demo message stopped at the token wait gives its ceiling place back', async () => {
    shim.enqueue(message('d1', { to: 'owner@example.com' }));
    const gate = gatedThrottle();
    const ceilings = createDemoCeilings({
      estateCeiling: { transactional: 10, bulk: 10 },
      defaultSlotCeiling: { transactional: 10, bulk: 10 },
      windowMs: 3_600_000,
    });
    const demoContainment = createDemoContainment({
      trustedCeiling: 30,
      recipients: descriptorOwnerRecipients,
      ceilings,
    });
    const demoTarget: DrainTarget = {
      id: 'demo-a',
      baseUrl,
      route: 'mx1',
      demo: true,
      sendingDomain: 'demo.example',
      senderLocalPart: 'slot',
      ownerEmail: 'owner@example.com',
      mailCeiling: 5,
    };
    const store = createFakeTargetStore([demoTarget]);
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    const runtime = createCollectorRuntime({
      store,
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 15_000 }),
      deliveryClient,
      throttle: gate.throttle,
      demoContainment,
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    await until(() => gate.waits() > 0, 'the demo message began waiting for a token');
    expect(ceilings.size, 'the place is taken while the message waits').toBe(1);

    const outcome = await stopWithin(runtime, 2000);
    gate.grant();
    deliveryClient.close();

    expect(outcome, 'stop ends the token wait at once').toBe('stopped');
    expect(ceilings.size, 'the demo place is given back, since nothing was sent').toBe(0);
  });

  it('STOP-DEMO-HELD: a demo place held by an earlier offer is not given back when a stop ends a later offer', async () => {
    shim.enqueue(message('d2', { to: 'owner@example.com' }));
    const gate = gatedThrottle();
    const ceilings = createDemoCeilings({
      estateCeiling: { transactional: 10, bulk: 10 },
      defaultSlotCeiling: { transactional: 10, bulk: 10 },
      windowMs: 3_600_000,
    });
    // An earlier offer of d2 took the place: this offer finds it already held.
    expect(ceilings.reserve('demo-a', 'd2', 'transactional', 5)).toBe('ok');
    const demoContainment = createDemoContainment({
      trustedCeiling: 30,
      recipients: descriptorOwnerRecipients,
      ceilings,
    });
    const deliveryClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore([
        {
          id: 'demo-a',
          baseUrl,
          route: 'mx1',
          demo: true,
          sendingDomain: 'demo.example',
          senderLocalPart: 'slot',
          ownerEmail: 'owner@example.com',
          mailCeiling: 5,
        },
      ]),
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 15_000 }),
      deliveryClient,
      throttle: gate.throttle,
      demoContainment,
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    await until(() => gate.waits() > 0, 'the held demo message began waiting for a token');

    const outcome = await stopWithin(runtime, 2000);
    gate.grant();
    deliveryClient.close();

    expect(outcome, 'stop ends the token wait at once').toBe('stopped');
    expect(ceilings.size, 'a place held by an earlier offer is left taken').toBe(1);
  });

  it('STOP-IP2: a newsletter message stopped at the token wait settles its IP2 place as not sent', async () => {
    shim.enqueue(message('n1', { emailId: 'email-n1' }));
    const gate = gatedThrottle();
    const settled: string[] = [];
    const ip2Lane: Ip2Lane = {
      reserve: () => ({ ok: true, slot: { settle: (outcome) => settled.push(outcome) } }),
      state: () => ({ stage: 1, sentToday: 0, cap: 100, held: false }),
    };

    const { runtime, deliveryClient } = buildRuntime({ throttle: gate.throttle, ip2Lane });
    runtime.start();
    await until(() => gate.waits() > 0, 'the newsletter message began waiting for a token');

    const outcome = await stopWithin(runtime, 2000);
    gate.grant();
    deliveryClient.close();

    expect(outcome, 'stop ends the token wait at once').toBe('stopped');
    expect(settled, 'the IP2 place is given back as not sent').toEqual(['not-sent']);
  });
});
