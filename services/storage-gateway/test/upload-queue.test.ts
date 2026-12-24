import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUploadQueue, type Place, type UploadQueue } from '../src/upload-queue.js';

// The queue that decides which upload may take a place. Each test drives it
// with a fake clock, so the time bound is checked without waiting for it.

const MAX_WAIT_MS = 1_000;
const MAX_WAITING = 2;

function queue(maxConcurrent: number, maxPerTenant: number): UploadQueue {
  return createUploadQueue({
    maxConcurrent,
    maxPerTenant,
    maxWaitingPerTenant: MAX_WAITING,
    maxWaitMs: MAX_WAIT_MS,
  });
}

/** Tracks whether a pending acquire has settled, and with what. */
function track<T>(promise: Promise<T>): { settled: () => T | undefined; done: Promise<T> } {
  let value: T | undefined;
  const done = promise.then((v) => {
    value = v;
    return v;
  });
  return { settled: () => value, done };
}

function granted(result: unknown): Place {
  if (typeof result !== 'object' || result === null || !('release' in result)) {
    throw new Error(`expected a place, got ${JSON.stringify(result)}`);
  }
  return result as Place;
}

describe('the upload queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes a place at once while both limits have room, and gives it back', async () => {
    const q = queue(4, 2);
    const place = granted(await q.acquire('a'));
    expect(q.snapshot()).toEqual({ inFlight: 1, tenants: new Map([['a', 1]]), waiting: 0 });
    place.release();
    expect(q.snapshot()).toEqual({ inFlight: 0, tenants: new Map(), waiting: 0 });
  });

  it('a tenant with no place waits when the gateway is full, then is refused upstream-throttled', async () => {
    const q = queue(2, 2);
    granted(await q.acquire('a'));
    granted(await q.acquire('b'));
    const c = track(q.acquire('c'));
    await vi.advanceTimersByTimeAsync(10);
    expect(c.settled()).toBeUndefined();
    expect(q.snapshot().waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(await c.done).toEqual({ granted: false, code: 'upstream-throttled' });
    expect(q.snapshot().waiting).toBe(0);
  });

  it('refuses upstream-throttled at once past the number bound for a tenant with no place', async () => {
    const q = queue(1, 1);
    granted(await q.acquire('a'));
    const w1 = track(q.acquire('b'));
    const w2 = track(q.acquire('b'));
    expect(await q.acquire('b')).toEqual({ granted: false, code: 'upstream-throttled' });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    expect(await w1.done).toEqual({ granted: false, code: 'upstream-throttled' });
    expect(await w2.done).toEqual({ granted: false, code: 'upstream-throttled' });
  });

  it('a freed place goes to the waiter whose tenant holds fewest, ahead of an older waiter', async () => {
    const q = queue(2, 2);
    const a1 = granted(await q.acquire('a'));
    const a2 = granted(await q.acquire('a'));
    const wa = track(q.acquire('a'));
    const wc = track(q.acquire('c'));
    await vi.advanceTimersByTimeAsync(10);
    a1.release();
    // Synchronously: c, holding none, has the place; a, still holding one, waits on.
    expect(q.snapshot()).toEqual({
      inFlight: 2,
      tenants: new Map([
        ['a', 1],
        ['c', 1],
      ]),
      waiting: 1,
    });
    expect(wa.settled()).toBeUndefined();
    granted(await wc.done).release();
    granted(await wa.done).release();
    a2.release();
    expect(q.snapshot()).toEqual({ inFlight: 0, tenants: new Map(), waiting: 0 });
  });

  it('between waiters of equal holdings, the oldest goes first', async () => {
    const q = queue(2, 2);
    const a1 = granted(await q.acquire('a'));
    const b1 = granted(await q.acquire('b'));
    const wc = track(q.acquire('c'));
    const wd = track(q.acquire('d'));
    await vi.advanceTimersByTimeAsync(10);
    a1.release();
    expect(q.snapshot().tenants).toEqual(
      new Map([
        ['b', 1],
        ['c', 1],
      ])
    );
    expect(q.snapshot().waiting).toBe(1);
    b1.release();
    granted(await wd.done).release();
    granted(await wc.done).release();
  });

  it('makes a tenant at its cap wait, and grants the place to the longest waiter', async () => {
    const q = queue(8, 1);
    const first = granted(await q.acquire('a'));
    const second = track(q.acquire('a'));
    const third = track(q.acquire('a'));
    await vi.advanceTimersByTimeAsync(10);
    expect(second.settled()).toBeUndefined();
    expect(third.settled()).toBeUndefined();

    first.release();
    const winner = granted(await second.done);
    expect(third.settled()).toBeUndefined();
    winner.release();
    granted(await third.done).release();
    expect(q.snapshot()).toEqual({ inFlight: 0, tenants: new Map(), waiting: 0 });
  });

  it('takes the place synchronously when it is freed, before any waiter resumes', async () => {
    const q = queue(8, 1);
    const first = granted(await q.acquire('a'));
    const waiting = track(q.acquire('a'));
    first.release();
    // Without awaiting anything: the waiter already holds the place.
    expect(q.snapshot()).toEqual({ inFlight: 1, tenants: new Map([['a', 1]]), waiting: 0 });
    granted(await waiting.done).release();
  });

  it('does not count a waiter against the gateway limit until it holds a place', async () => {
    const q = queue(2, 1);
    const first = granted(await q.acquire('a'));
    const other = granted(await q.acquire('b'));
    const waiting = track(q.acquire('a'));
    await vi.advanceTimersByTimeAsync(10);
    expect(q.snapshot()).toEqual({
      inFlight: 2,
      tenants: new Map([
        ['a', 1],
        ['b', 1],
      ]),
      waiting: 1,
    });
    first.release();
    granted(await waiting.done).release();
    other.release();
  });

  it('refuses with tenant-upload-limit at once past the number bound for one tenant', async () => {
    const q = queue(8, 1);
    granted(await q.acquire('a'));
    const w1 = track(q.acquire('a'));
    const w2 = track(q.acquire('a'));
    expect(await q.acquire('a')).toEqual({ granted: false, code: 'tenant-upload-limit' });
    expect(q.snapshot().waiting).toBe(MAX_WAITING);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    expect(await w1.done).toEqual({ granted: false, code: 'tenant-upload-limit' });
    expect(await w2.done).toEqual({ granted: false, code: 'tenant-upload-limit' });
  });

  it('refuses with tenant-upload-limit once the time bound has passed, and leaves the queue', async () => {
    const q = queue(8, 1);
    granted(await q.acquire('a'));
    const waiting = track(q.acquire('a'));
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
    expect(waiting.settled()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting.done).toEqual({ granted: false, code: 'tenant-upload-limit' });
    expect(q.snapshot()).toEqual({ inFlight: 1, tenants: new Map([['a', 1]]), waiting: 0 });
  });

  it('lets another tenant through while one tenant has waiters', async () => {
    const q = queue(8, 1);
    granted(await q.acquire('a'));
    const waiting = track(q.acquire('a'));
    const b = granted(await q.acquire('b'));
    expect(b).toBeDefined();
    expect(waiting.settled()).toBeUndefined();
    b.release();
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1);
    expect(await waiting.done).toEqual({ granted: false, code: 'tenant-upload-limit' });
  });

  it('leaves the queue when the client goes, and takes no place', async () => {
    const q = queue(8, 1);
    const first = granted(await q.acquire('a'));
    const controller = new AbortController();
    const gone = track(q.acquire('a', controller.signal));
    expect(q.snapshot().waiting).toBe(1);
    controller.abort();
    expect(await gone.done).toEqual({ granted: false, code: 'abandoned' });
    expect(q.snapshot()).toEqual({ inFlight: 1, tenants: new Map([['a', 1]]), waiting: 0 });
    first.release();
    expect(q.snapshot()).toEqual({ inFlight: 0, tenants: new Map(), waiting: 0 });
  });

  it('gives a freed place to the next live waiter when an earlier one has gone', async () => {
    const q = queue(8, 1);
    const first = granted(await q.acquire('a'));
    const controller = new AbortController();
    const gone = track(q.acquire('a', controller.signal));
    const live = track(q.acquire('a'));
    controller.abort();
    await gone.done;
    first.release();
    granted(await live.done).release();
    expect(q.snapshot()).toEqual({ inFlight: 0, tenants: new Map(), waiting: 0 });
  });

  it('ignores a second release, so a place is never freed twice', async () => {
    const q = queue(8, 2);
    const a = granted(await q.acquire('a'));
    const b = granted(await q.acquire('a'));
    a.release();
    a.release();
    expect(q.snapshot()).toEqual({ inFlight: 1, tenants: new Map([['a', 1]]), waiting: 0 });
    b.release();
  });
});
