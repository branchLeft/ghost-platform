import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_WAIT_MS, createUploadQueue, type Place } from '../src/upload-queue.js';

// With the service's default wait, a ninth upload behind eight places waits
// for one rather than being refused at the old 10 s bound.

afterEach(() => {
  vi.useRealTimers();
});

describe('the default upload wait', () => {
  it('is longer than the old 10 s bound and well inside the 300 s request timeout', () => {
    expect(MAX_WAIT_MS).toBeGreaterThan(10_000);
    expect(MAX_WAIT_MS).toBeLessThan(300_000);
  });

  it('keeps a ninth upload waiting past 10 s, then grants it when a place frees', async () => {
    vi.useFakeTimers();
    const queue = createUploadQueue({ maxConcurrent: 8, maxPerTenant: 8 });
    const held: Place[] = [];
    for (let i = 0; i < 8; i += 1) {
      const got = await queue.acquire(`tenant-${i}`);
      if (!got.granted) throw new Error('the first eight must be granted');
      held.push(got);
    }

    let settled: unknown;
    void queue.acquire('tenant-8').then((r) => {
      settled = r;
    });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(settled).toBeUndefined();

    held[0]?.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toMatchObject({ granted: true, waited: true });
  });
});
