import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime, type CollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLogger } from '../../src/log.js';
import { TargetSubmissionError } from '../../src/sendingTarget.js';
import { createSweegoUsage, type SweegoUsage } from '../../src/sweegoUsage.js';
import type { Throttle } from '../../src/throttle.js';
import { FakeShimServer } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import {
  DRAIN_TOKEN,
  LOGIN,
  NEWSLETTER,
  countingThrottle,
  fakeClient,
  settle,
  until,
  type FakeClient,
  fastSweegoWaits,
} from '../helpers/loopHarness.js';

/**
 * The allowance latch, tested without Sweego: the counter is the real one
 * over a temp file, the clock is fake, both delivery clients are doubles.
 * See ../../README.md#sweegousage-createsweegousage.
 */

const NOV = Date.parse('2026-11-15T12:00:00.000Z');

describe('the allowance latch in the collector loop', () => {
  let dir: string;
  let statePath: string;
  let clock: number;
  let shims: FakeShimServer[];
  let runtimes: CollectorRuntime[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'collector-latch-'));
    statePath = join(dir, 'usage.json');
    clock = NOV;
    shims = [];
    runtimes = [];
  });

  afterEach(async () => {
    await Promise.allSettled(runtimes.map((runtime) => runtime.stop()));
    await Promise.allSettled(shims.map((shim) => shim.close()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function newShim(): Promise<{ shim: FakeShimServer; baseUrl: string }> {
    const shim = new FakeShimServer(DRAIN_TOKEN);
    shims.push(shim);
    return { shim, baseUrl: await shim.listen() };
  }

  function usageFor(allowances: Record<string, number>, accountCap = 1000): SweegoUsage {
    return createSweegoUsage({
      statePath,
      accountCap,
      allowanceOf: (id) => allowances[id],
      now: () => clock,
    });
  }

  function run(options: {
    targets: DrainTarget[];
    usage: SweegoUsage;
    mx1: FakeClient;
    sweego: FakeClient;
    estateThrottle?: Throttle;
    sweegoThrottle?: Throttle;
    sweegoPins?: ReturnType<typeof createSubmittedTracker>;
  }): { estateTaken: () => number } {
    let taken = 0;
    const estate: Throttle = options.estateThrottle ?? {
      tryTake: () => true,
      waitForToken: async () => {
        taken += 1;
      },
      empty() {},
      reload() {},
      currentRate: () => 0,
    };
    const runtime = createCollectorRuntime({
      sweegoWaits: fastSweegoWaits(),
      store: createFakeTargetStore(options.targets),
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient: options.mx1,
      sweegoDeliveryClient: options.sweego,
      sweegoThrottle: options.sweegoThrottle ?? countingThrottle(),
      sweegoQuota: options.usage,
      ...(options.sweegoPins ? { sweegoPins: options.sweegoPins } : {}),
      throttle: estate,
      dedupe: createSubmittedTracker(60_000),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    runtimes.push(runtime);
    return { estateTaken: () => taken };
  }

  const ackedIn = (shim: FakeShimServer): string[] => shim.ackRequests.flat().map((a) => a.id);
  const tenant = (baseUrl: string, id = 'tenant-a', sweegoAllowance = 2): DrainTarget => ({
    id,
    baseUrl,
    route: 'sweego',
    sweegoAllowance,
  });

  it('keeps sending newsletters through sweego past the allowance: the allowance is only counted', async () => {
    const { shim, baseUrl } = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    for (const id of ['news-1', 'news-2', 'news-3', 'news-4']) shim.enqueue(NEWSLETTER(id));
    const usage = usageFor({ 'tenant-a': 2 });
    const { estateTaken } = run({ targets: [tenant(baseUrl)], usage, mx1, sweego });
    await until(() => ackedIn(shim).length === 4, 'all four acked');
    expect(sweego.calls).toEqual(['news-1', 'news-2', 'news-3', 'news-4']);
    expect(mx1.calls).toEqual([]);
    expect(estateTaken()).toBe(0);
    expect(usage.allowanceReached('tenant-a')).toBe(true);
    expect(usage.accountState().total).toBe(4);
  });

  it('sends login mail through sweego past a used-up allowance, and counts it', async () => {
    const { shim, baseUrl } = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    const usage = usageFor({ 'tenant-a': 1 });
    usage.begin('tenant-a')!.settle(true);
    expect(usage.allowanceReached('tenant-a')).toBe(true);
    shim.enqueue(LOGIN('login-1'));
    shim.enqueue(NEWSLETTER('news-1'));
    shim.enqueue(LOGIN('login-2'));
    const { estateTaken } = run({ targets: [tenant(baseUrl, 'tenant-a', 1)], usage, mx1, sweego });
    await until(() => ackedIn(shim).length === 3, 'all acked');
    expect(sweego.calls.sort()).toEqual(['login-1', 'login-2', 'news-1']);
    expect(mx1.calls).toEqual([]);
    expect(estateTaken()).toBe(0);
  });

  it('counts login mail that sweego took, so the plan total stays true', async () => {
    const { shim, baseUrl } = await newShim();
    const usage = usageFor({ 'tenant-a': 10 });
    shim.enqueue(LOGIN('login-1'));
    shim.enqueue(NEWSLETTER('news-1'));
    run({
      targets: [tenant(baseUrl, 'tenant-a', 10)],
      usage,
      mx1: fakeClient(),
      sweego: fakeClient(),
    });
    await until(() => ackedIn(shim).length === 2, 'both acked');
    expect(usage.accountState().total).toBe(2);
  });

  it('counts nothing for an attempt sweego definitely refused', async () => {
    const { shim, baseUrl } = await newShim();
    const sweego = fakeClient();
    sweego.behaviour = () => new TargetSubmissionError('refused', 'not-accepted');
    const usage = usageFor({ 'tenant-a': 1 });
    shim.enqueue(NEWSLETTER('news-1'));
    run({ targets: [tenant(baseUrl, 'tenant-a', 1)], usage, mx1: fakeClient(), sweego });
    await until(() => sweego.calls.length >= 1, 'a sweego try');
    await settle();
    expect(usage.accountState().total).toBe(0);
    expect(usage.allowanceReached('tenant-a')).toBe(false);
  });

  describe('an attempt that may have been taken', () => {
    it('counts an ambiguous attempt against the tenant allowance and the account total', async () => {
      const { shim, baseUrl } = await newShim();
      const sweego = fakeClient();
      sweego.behaviour = () => new Error('socket hang up');
      const usage = usageFor({ 'tenant-a': 1 });
      shim.enqueue(NEWSLETTER('news-1'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 1)], usage, mx1: fakeClient(), sweego });
      await until(() => sweego.calls.length >= 1, 'a sweego try');
      await settle();
      expect(usage.accountState().total).toBe(1);
      expect(usage.allowanceReached('tenant-a')).toBe(true);
    });

    it('does not count the message twice when a later attempt for it is accepted', async () => {
      const { shim, baseUrl } = await newShim();
      const sweego = fakeClient();
      sweego.behaviour = () => new Error('socket hang up');
      const usage = usageFor({ 'tenant-a': 10 });
      shim.enqueue(NEWSLETTER('news-1'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 10)], usage, mx1: fakeClient(), sweego });
      await until(() => sweego.calls.length >= 1, 'the ambiguous try');
      await settle();
      expect(usage.accountState().total).toBe(1);
      sweego.behaviour = () => undefined;
      shim.simulateLostAck();
      await until(() => ackedIn(shim).length === 1, 'acked after the retry');
      expect(sweego.calls).toEqual(['news-1', 'news-1']);
      expect(usage.accountState().total).toBe(1);
    });

    it('holds bulk once ambiguous attempts have used the account cap: never sent through mx1', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      sweego.behaviour = (message) => (message.id === 'news-1' ? new Error('timeout') : undefined);
      const usage = usageFor({ 'tenant-a': 50 }, 1);
      shim.enqueue(NEWSLETTER('news-1'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 50)], usage, mx1, sweego });
      await until(() => sweego.calls.length >= 1, 'the ambiguous try');
      await settle();
      shim.enqueue(NEWSLETTER('news-2'));
      await settle();
      expect(mx1.calls).toEqual([]);
      expect(sweego.calls).toEqual(['news-1']);
      expect(ackedIn(shim)).toEqual([]);
    });
  });

  describe('a usage file that has vanished', () => {
    it('holds bulk and login while the counters cannot be trusted: nothing goes to sweego or mx1', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      usageFor({ 'tenant-a': 1000 }).begin('tenant-a')!.settle(true);
      rmSync(statePath);
      const usage = usageFor({ 'tenant-a': 1000 });
      shim.enqueue(NEWSLETTER('news-1'));
      shim.enqueue(LOGIN('login-1'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 1000)], usage, mx1, sweego });
      await settle();
      expect(sweego.calls).toEqual([]);
      expect(mx1.calls).toEqual([]);
      expect(ackedIn(shim)).toEqual([]);
    });
  });

  it('the account cap holds across a restart: a new process sends nothing past it, through sweego or mx1', async () => {
    const first = await newShim();
    const usage = usageFor({ 'tenant-a': 1000 }, 1);
    first.shim.enqueue(NEWSLETTER('news-1'));
    const sweego = fakeClient();
    run({ targets: [tenant(first.baseUrl, 'tenant-a', 1000)], usage, mx1: fakeClient(), sweego });
    await until(() => ackedIn(first.shim).length === 1, 'first acked');
    expect(sweego.calls).toEqual(['news-1']);
    await runtimes.pop()!.stop();

    const second = await newShim();
    const restarted = usageFor({ 'tenant-a': 1000 }, 1);
    const mx1 = fakeClient();
    const sweegoAgain = fakeClient();
    second.shim.enqueue(NEWSLETTER('news-2'));
    run({
      targets: [tenant(second.baseUrl, 'tenant-a', 1000)],
      usage: restarted,
      mx1,
      sweego: sweegoAgain,
    });
    await settle();
    expect(mx1.calls).toEqual([]);
    expect(sweegoAgain.calls).toEqual([]);
    expect(ackedIn(second.shim)).toEqual([]);
  });

  it('a newsletter held at the account cap goes to sweego once the month rolls over, never to mx1', async () => {
    const { shim, baseUrl } = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    const usage = usageFor({ 'tenant-a': 1000 }, 1);
    shim.enqueue(NEWSLETTER('news-1'));
    shim.enqueue(NEWSLETTER('news-2'));
    run({ targets: [tenant(baseUrl, 'tenant-a', 1000)], usage, mx1, sweego });
    await until(() => ackedIn(shim).length === 1, 'first acked');
    await settle();
    expect(sweego.calls).toEqual(['news-1']);

    clock = Date.parse('2026-12-01T00:00:00.000Z');
    await until(() => {
      shim.simulateLostAck();
      return ackedIn(shim).includes('news-2');
    }, 'the held newsletter acked after the roll');
    expect(sweego.calls).toEqual(['news-1', 'news-2']);
    expect(mx1.calls).toEqual([]);
  });

  it('counts each tenant on its own allowance: every message stays on sweego, and mx1 is never used', async () => {
    const a = await newShim();
    const b = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    for (const id of ['a-1', 'a-2']) a.shim.enqueue(NEWSLETTER(id));
    for (const id of ['b-1', 'b-2']) b.shim.enqueue(NEWSLETTER(id));
    const usage = usageFor({ 'tenant-a': 1, 'tenant-b': 5 });
    run({
      targets: [tenant(a.baseUrl, 'tenant-a', 1), tenant(b.baseUrl, 'tenant-b', 5)],
      usage,
      mx1,
      sweego,
    });
    await until(() => ackedIn(a.shim).length === 2 && ackedIn(b.shim).length === 2, 'all acked');
    expect(sweego.calls.sort()).toEqual(['a-1', 'a-2', 'b-1', 'b-2']);
    expect(mx1.calls).toEqual([]);
  });

  describe('pin beats latch', () => {
    it('keeps a message already pinned to sweego on sweego, and sends the next one there too: both counted', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const usage = usageFor({ 'tenant-a': 1 });
      usage.begin('tenant-a')!.settle(true);
      expect(usage.allowanceReached('tenant-a')).toBe(true);
      const sweegoPins = createSubmittedTracker(60_000);
      sweegoPins.markSubmitted('news-pinned');
      shim.enqueue(NEWSLETTER('news-pinned'));
      shim.enqueue(NEWSLETTER('news-fresh'));
      run({
        targets: [tenant(baseUrl, 'tenant-a', 1)],
        usage,
        mx1,
        sweego,
        sweegoPins,
      });
      await until(() => ackedIn(shim).length === 2, 'both acked');
      expect(sweego.calls.sort()).toEqual(['news-fresh', 'news-pinned']);
      expect(mx1.calls).toEqual([]);
      expect(usage.accountState().total).toBe(3);
    });
  });

  describe('pinned retries and the account cap', () => {
    it('holds a pinned message at the cap: not sent to sweego above it, not sent to mx1, not acked, and sent when the month rolls', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const usage = usageFor({ 'tenant-a': 50 }, 1);
      usage.begin('tenant-a')!.settle(true);
      expect(usage.accountCapReached()).toBe(true);
      const sweegoPins = createSubmittedTracker(60_000);
      sweegoPins.markSubmitted('news-pinned');
      shim.enqueue(NEWSLETTER('news-pinned'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 50)], usage, mx1, sweego, sweegoPins });
      await settle();
      expect(sweego.calls).toEqual([]);
      expect(mx1.calls).toEqual([]);
      expect(ackedIn(shim)).toEqual([]);
      expect(usage.accountState().total).toBe(1);

      clock = Date.parse('2026-12-01T00:00:00.000Z');
      shim.simulateLostAck();
      await until(() => ackedIn(shim).length === 1, 'acked in the new month');
      expect(sweego.calls).toEqual(['news-pinned']);
      expect(mx1.calls).toEqual([]);
    });

    it('sends a pinned login message past the cap, through sweego and never mx1', async () => {
      const { shim, baseUrl } = await newShim();
      const sweego = fakeClient();
      const mx1 = fakeClient();
      const usage = usageFor({ 'tenant-a': 50 }, 1);
      usage.begin('tenant-a')!.settle(true);
      const sweegoPins = createSubmittedTracker(60_000);
      sweegoPins.markSubmitted('login-pinned');
      shim.enqueue(LOGIN('login-pinned'));
      run({ targets: [tenant(baseUrl, 'tenant-a', 50)], usage, mx1, sweego, sweegoPins });
      await until(() => ackedIn(shim).length === 1, 'pinned log-in acked');
      expect(sweego.calls).toEqual(['login-pinned']);
      expect(mx1.calls).toEqual([]);
      expect(usage.accountState().total).toBe(2);
    });

    it('lets a backlog of pinned messages take only the places left under the cap', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const usage = usageFor({ 'tenant-a': 50 }, 3);
      const sweegoPins = createSubmittedTracker(60_000);
      for (const id of ['p-1', 'p-2', 'p-3', 'p-4', 'p-5']) {
        sweegoPins.markSubmitted(id);
        shim.enqueue(NEWSLETTER(id));
      }
      run({ targets: [tenant(baseUrl, 'tenant-a', 50)], usage, mx1, sweego, sweegoPins });
      await until(() => ackedIn(shim).length === 3, 'three acked');
      await settle();
      expect(sweego.calls).toHaveLength(3);
      expect(mx1.calls).toEqual([]);
      expect(ackedIn(shim)).toHaveLength(3);
      expect(usage.accountState().total).toBe(3);
    });

    it('counts a pinned retry in the same reservation as any other attempt: one in flight leaves no place for the next', async () => {
      const { shim, baseUrl } = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inner = sweego.deliver.bind(sweego);
      sweego.deliver = async (message, targetId) => {
        await inner(message, targetId);
        await gate;
      };
      const usage = usageFor({ 'tenant-a': 50, 'tenant-b': 50 }, 1);
      const sweegoPins = createSubmittedTracker(60_000);
      const other = await newShim();
      sweegoPins.markSubmitted('p-1');
      sweegoPins.markSubmitted('p-2');
      shim.enqueue(NEWSLETTER('p-1'));
      run({
        targets: [tenant(baseUrl, 'tenant-a', 50), tenant(other.baseUrl, 'tenant-b', 50)],
        usage,
        mx1,
        sweego,
        sweegoPins,
      });
      await until(() => sweego.calls.length === 1, 'p-1 in flight at sweego');
      other.shim.enqueue(NEWSLETTER('p-2'));
      await settle();
      expect(sweego.calls).toEqual(['p-1']);
      expect(ackedIn(other.shim)).toEqual([]);
      expect(mx1.calls).toEqual([]);
      release();
      await until(() => ackedIn(shim).length === 1, 'p-1 acked');
      expect(usage.accountState().total).toBe(1);
    });
  });

  describe('the account-wide cap', () => {
    it('holds the newsletters of every tenant once the total reaches the cap, sends a log-in past it, and never uses mx1', async () => {
      const a = await newShim();
      const b = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      const usage = usageFor({ 'tenant-a': 50, 'tenant-b': 50 }, 2);
      a.shim.enqueue(NEWSLETTER('a-1'));
      b.shim.enqueue(NEWSLETTER('b-1'));
      run({
        targets: [tenant(a.baseUrl, 'tenant-a', 50), tenant(b.baseUrl, 'tenant-b', 50)],
        usage,
        mx1,
        sweego,
      });
      await until(() => ackedIn(a.shim).length === 1 && ackedIn(b.shim).length === 1, 'acked');
      expect(sweego.calls.sort()).toEqual(['a-1', 'b-1']);
      a.shim.enqueue(NEWSLETTER('a-2'));
      b.shim.enqueue(LOGIN('b-login'));
      await until(() => ackedIn(b.shim).length === 2, 'b-login acked past the cap');
      expect(sweego.calls.sort()).toEqual(['a-1', 'b-1', 'b-login']);
      expect(mx1.calls).toEqual([]);
      expect(ackedIn(a.shim)).toEqual(['a-1']);
      expect(ackedIn(b.shim).sort()).toEqual(['b-1', 'b-login']);
      expect(usage.accountState().total).toBe(3);
    });

    it('holds the total inside the cap when two tenants have a message in flight at once: the second waits, never mx1', async () => {
      const a = await newShim();
      const b = await newShim();
      const mx1 = fakeClient();
      const sweego = fakeClient();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inner = sweego.deliver.bind(sweego);
      sweego.deliver = async (message, targetId) => {
        await inner(message, targetId);
        await gate;
      };
      const usage = usageFor({ 'tenant-a': 50, 'tenant-b': 50 }, 1);
      a.shim.enqueue(NEWSLETTER('a-1'));
      run({
        targets: [tenant(a.baseUrl, 'tenant-a', 50), tenant(b.baseUrl, 'tenant-b', 50)],
        usage,
        mx1,
        sweego,
      });
      await until(() => sweego.calls.length === 1, 'a-1 in flight at sweego');
      b.shim.enqueue(NEWSLETTER('b-1'));
      await settle();
      expect(mx1.calls).toEqual([]);
      release();
      await until(() => ackedIn(a.shim).length === 1, 'a-1 acked');
      expect(sweego.calls).toEqual(['a-1']);
      expect(ackedIn(b.shim)).toEqual([]);
      expect(usage.accountState().total).toBe(1);
    });
  });

  it('asks again after waiting on the sweego throttle: a cap that arrived meanwhile holds the newsletter, never mx1', async () => {
    const { shim, baseUrl } = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    let open: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      open = resolve;
    });
    let reached = false;
    const gatedThrottle: Throttle = {
      tryTake: () => true,
      waitForToken: async () => {
        reached = true;
        await waiting;
      },
      empty() {},
      reload() {},
      currentRate: () => 0,
    };
    const usage = usageFor({ 'tenant-a': 1000 }, 1);
    shim.enqueue(NEWSLETTER('news-1'));
    run({
      targets: [tenant(baseUrl, 'tenant-a', 1000)],
      usage,
      mx1,
      sweego,
      sweegoThrottle: gatedThrottle,
    });
    await until(() => reached, 'the message is waiting on the sweego throttle');
    usage.begin('tenant-a')!.settle(true);
    open();
    await settle();
    expect(mx1.calls).toEqual([]);
    expect(sweego.calls).toEqual([]);
    expect(ackedIn(shim)).toEqual([]);
  });

  it('holds everything while the counter file is corrupt: nothing goes to sweego or mx1', async () => {
    const { shim, baseUrl } = await newShim();
    const mx1 = fakeClient();
    const sweego = fakeClient();
    writeFileSync(statePath, '{broken');
    const usage = usageFor({ 'tenant-a': 1000 });
    shim.enqueue(NEWSLETTER('news-1'));
    shim.enqueue(LOGIN('login-1'));
    run({ targets: [tenant(baseUrl, 'tenant-a', 1000)], usage, mx1, sweego });
    await settle();
    expect(sweego.calls).toEqual([]);
    expect(mx1.calls).toEqual([]);
    expect(ackedIn(shim)).toEqual([]);
    expect(usage.reasons()['state-corrupt']).toBe(1);
  });
});
