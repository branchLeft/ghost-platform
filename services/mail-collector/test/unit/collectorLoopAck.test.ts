import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { FakeShimServer } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { DRAIN_TOKEN, LOGIN, countingThrottle, fakeClient, until } from '../helpers/loopHarness.js';

// The spool takes an ack's connection and never answers it. The message was
// already sent, so the collector must give the ack up and must not send again.

const ACK_LIMIT_MS = 200;

describe('collector loop -- an ack the spool never answers', () => {
  let shim: FakeShimServer;
  let baseUrl: string;
  let silent: Server;
  let silentUrl: string;
  let silentSockets: Socket[];
  let stateDir: string;
  let events: string[];

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN, { leaseMs: 300 });
    baseUrl = await shim.listen();
    silentSockets = [];
    silent = createServer((socket) => {
      silentSockets.push(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    stateDir = mkdtempSync(join(tmpdir(), 'collector-ack-'));
    events = [];
  });

  afterEach(async () => {
    silentSockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    await shim.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** A runtime whose first `silentAcks` acks go to the server that never answers. */
  function build(silentAcks: number) {
    let left = silentAcks;
    const fetchImpl: typeof fetch = (input, init) => {
      if (String(input).endsWith('/drain/ack') && left > 0) {
        left -= 1;
        return fetch(`${silentUrl}/drain/ack`, init);
      }
      return fetch(input, init);
    };
    const deliveryClient = fakeClient();
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore([{ id: 'tenant-a', baseUrl, route: 'mx1' }]),
      drainClient: createDrainClient({
        drainToken: DRAIN_TOKEN,
        drainTimeoutMs: 5000,
        ackTimeoutMs: ACK_LIMIT_MS,
        fetchImpl,
      }),
      deliveryClient,
      throttle: countingThrottle(),
      dedupe: createSubmittedTracker(60_000, Date.now, {
        statePath: join(stateDir, 'submitted.json'),
      }),
      health: createHealthState(),
      log: createLogger((line) => events.push((JSON.parse(line) as { event: string }).event)),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    return { runtime, deliveryClient };
  }

  it('ACK-SILENT: gives the ack up, says so, and acks the next offer without sending it again', async () => {
    shim.enqueue(LOGIN('m1'));
    const { runtime, deliveryClient } = build(1);
    runtime.start();
    try {
      await until(() => shim.ackRequests.length > 0, 'the message was acked on its next offer');
    } finally {
      silentSockets.forEach((socket) => socket.destroy());
      await runtime.stop();
    }

    expect(deliveryClient.calls, 'the message is sent once').toEqual(['m1']);
    expect(events).toEqual(['submitted', 'ack_failed', 'resubmission_skipped']);
    expect(shim.ackRequests).toEqual([[{ id: 'm1', drainCount: 2 }]]);
  });

  it('ACK-SILENT-STOP: a stop waits no longer than the limit, and the next process acks without sending again', async () => {
    shim.enqueue(LOGIN('m1'));
    const first = build(1);
    first.runtime.start();
    await until(() => silentSockets.length > 0, 'the ack reached the silent spool');

    const stopped = first.runtime.stop().then(() => 'stopped' as const);
    const outcome = await Promise.race([
      stopped,
      new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 2000)),
    ]);
    silentSockets.forEach((socket) => socket.destroy());
    await stopped;
    expect(outcome, 'the stop ends once the ack is given up').toBe('stopped');
    expect(first.deliveryClient.calls).toEqual(['m1']);
    expect(events).toEqual(['submitted', 'ack_failed']);

    const second = build(0);
    second.runtime.start();
    try {
      await until(() => shim.ackRequests.length > 0, 'the next process acked the message');
    } finally {
      await second.runtime.stop();
    }
    expect(second.deliveryClient.calls, 'the next process sends nothing').toEqual([]);
    expect(events).toEqual(['submitted', 'ack_failed', 'resubmission_skipped']);
  });
});
