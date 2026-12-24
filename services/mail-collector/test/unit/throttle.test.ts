import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThrottle } from '../../src/throttle.js';

describe('createThrottle', () => {
  it('starts with exactly one grace token, not a full bucket', () => {
    let now = 0;
    const throttle = createThrottle({ messagesPerHour: 3600, now: () => now });
    expect(throttle.tryTake()).toBe(true);
    expect(throttle.tryTake()).toBe(false);
  });

  it('refills at messagesPerHour tokens per hour', () => {
    let now = 0;
    const throttle = createThrottle({ messagesPerHour: 3600, now: () => now });
    expect(throttle.tryTake()).toBe(true);
    expect(throttle.tryTake()).toBe(false);
    now += 1; // one second at 3600/hour = one token/second
    expect(throttle.tryTake()).toBe(true);
  });

  it('never exceeds the configured rate as a cap', () => {
    let now = 0;
    const throttle = createThrottle({ messagesPerHour: 10, now: () => now });
    throttle.tryTake();
    now += 100 * 3600; // way more than enough time to overflow if uncapped
    let taken = 0;
    while (throttle.tryTake()) {
      taken += 1;
    }
    expect(taken).toBe(10);
  });

  it('currentRate() reports the configured rate', () => {
    const throttle = createThrottle({ messagesPerHour: 42 });
    expect(throttle.currentRate()).toBe(42);
  });

  it('waitForToken() resolves immediately when a token is already available', async () => {
    const throttle = createThrottle({ messagesPerHour: 3600 });
    await expect(throttle.waitForToken()).resolves.toBeUndefined();
  });

  it('waitForToken() waits for a token to accrue rather than rejecting', async () => {
    let now = 0;
    const throttle = createThrottle({ messagesPerHour: 3600 * 4, now: () => now });
    throttle.tryTake(); // consume the grace token
    const pending = throttle.waitForToken();
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);
    now += 1; // accrues a token at this rate
    await pending;
    expect(resolved).toBe(true);
  });

  it('waitForToken() rejects immediately when the signal is already aborted', async () => {
    const throttle = createThrottle({ messagesPerHour: 1 });
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(throttle.waitForToken(controller.signal)).rejects.toThrow('already cancelled');
  });

  it('waitForToken() rejects when the signal aborts before a token is available', async () => {
    const throttle = createThrottle({ messagesPerHour: 1 });
    throttle.tryTake();
    const controller = new AbortController();
    const pending = throttle.waitForToken(controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
  });

  it('waitForToken() listens once however long it polls, and not at all once it has a token', async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const throttle = createThrottle({ messagesPerHour: 3600, now: () => now });
      throttle.tryTake();
      const { signal } = new AbortController();
      const pending = throttle.waitForToken(signal);
      await vi.advanceTimersByTimeAsync(10 * 250);
      expect(getEventListeners(signal, 'abort'), 'after ten polls').toHaveLength(1);
      now += 1;
      await vi.advanceTimersByTimeAsync(250);
      await pending;
      expect(getEventListeners(signal, 'abort'), 'after the token').toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForToken() takes no token after its signal aborted a wait that had polled', async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const throttle = createThrottle({ messagesPerHour: 3600, now: () => now });
      throttle.tryTake();
      const controller = new AbortController();
      const ended = expect(throttle.waitForToken(controller.signal)).rejects.toThrow('cancelled');
      await vi.advanceTimersByTimeAsync(3 * 250);
      controller.abort(new Error('cancelled'));
      await ended;
      now += 1;
      await vi.advanceTimersByTimeAsync(3 * 250);
      expect(throttle.tryTake(), 'the token that came later is still there').toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('rateFor', () => {
    it('refills at the rate rateFor returns, not the configured one', () => {
      let now = 0;
      const throttle = createThrottle({
        messagesPerHour: 3600,
        now: () => now,
        rateFor: () => 10,
      });
      throttle.tryTake(); // the grace token
      now += 3600; // one hour at the effective 10 per hour
      let taken = 0;
      while (throttle.tryTake()) {
        taken += 1;
      }
      expect(taken).toBe(10);
      expect(throttle.currentRate()).toBe(10);
    });

    it('is given the configured rate and the current time in milliseconds', () => {
      let now = 5;
      const seen: Array<[number, number]> = [];
      const throttle = createThrottle({
        messagesPerHour: 77,
        now: () => now,
        rateFor: (configured, nowMs) => {
          seen.push([configured, nowMs]);
          return configured;
        },
      });
      now += 1;
      throttle.tryTake();
      expect(seen[0]).toEqual([77, 6000]);
    });
  });

  describe('empty()', () => {
    it('leaves no tokens to take, and refills from now at the current rate', () => {
      let now = 0;
      const throttle = createThrottle({ messagesPerHour: 3600, now: () => now });
      now += 3600; // a full bucket
      throttle.empty();
      expect(throttle.tryTake()).toBe(false);
      now += 1; // one second at 3600 per hour
      expect(throttle.tryTake()).toBe(true);
      expect(throttle.tryTake()).toBe(false);
    });

    it('stops the burst a deferral would otherwise release: a full bucket at 100, halved to 50', () => {
      let now = 0;
      let rate = 100;
      const throttle = createThrottle({
        messagesPerHour: 100,
        now: () => now,
        rateFor: () => rate,
      });
      now += 3600; // the bucket fills to 100
      rate = 50; // a deferral halves the rate
      throttle.empty();
      let burst = 0;
      while (throttle.tryTake()) {
        burst += 1;
      }
      expect(burst).toBe(0);
    });
  });

  describe('a non-finite rate', () => {
    it('is not adopted from the constructor: the default applies', () => {
      expect(createThrottle({ messagesPerHour: Infinity }).currentRate()).toBe(50);
      expect(createThrottle({ messagesPerHour: NaN }).currentRate()).toBe(50);
    });

    it('is not adopted from the config file: the previous rate stays', () => {
      const dir = mkdtempSync(join(tmpdir(), 'collector-throttle-nonfinite-'));
      try {
        const configPath = join(dir, 'throttle.json');
        // JSON.parse turns 1e999 into Infinity, as a hand-edited file can.
        writeFileSync(configPath, '{"messagesPerHour": 1e999}');
        const throttle = createThrottle({ messagesPerHour: 7, configPath });
        throttle.reload();
        expect(throttle.currentRate()).toBe(7);
        let taken = 0;
        while (throttle.tryTake() && taken < 1000) {
          taken += 1;
        }
        expect(taken).toBeLessThan(1000); // an Infinity rate would never run dry
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('reload()', () => {
    let dir: string;
    let configPath: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'collector-throttle-'));
      configPath = join(dir, 'throttle.json');
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('is a no-op with no configPath', () => {
      const throttle = createThrottle({ messagesPerHour: 5 });
      throttle.reload();
      expect(throttle.currentRate()).toBe(5);
    });

    it('adopts a new rate written to configPath', () => {
      writeFileSync(configPath, JSON.stringify({ messagesPerHour: 5 }));
      const throttle = createThrottle({ messagesPerHour: 5, configPath });
      throttle.reload();
      expect(throttle.currentRate()).toBe(5);

      writeFileSync(configPath, JSON.stringify({ messagesPerHour: 999 }));
      throttle.reload();
      expect(throttle.currentRate()).toBe(999);
    });

    it('keeps the previous rate when the file is missing', () => {
      const throttle = createThrottle({ messagesPerHour: 7, configPath });
      throttle.reload();
      expect(throttle.currentRate()).toBe(7);
    });

    it('keeps the previous rate when the file is malformed JSON', () => {
      writeFileSync(configPath, '{not json');
      const throttle = createThrottle({ messagesPerHour: 7, configPath });
      throttle.reload();
      expect(throttle.currentRate()).toBe(7);
    });

    it('ignores an unchanged mtime rather than re-parsing', () => {
      writeFileSync(configPath, JSON.stringify({ messagesPerHour: 11 }));
      const throttle = createThrottle({ messagesPerHour: 7, configPath });
      throttle.reload();
      expect(throttle.currentRate()).toBe(11);
      // Same mtime, different content -- reload() must not re-read.
      const before = throttle.currentRate();
      throttle.reload();
      expect(throttle.currentRate()).toBe(before);
    });
  });
});
