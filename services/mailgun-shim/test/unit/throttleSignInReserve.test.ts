import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MailClass } from '../../src/mailClass.js';
import { type QueueBatchPayload, type ShimStore, createSqliteStore } from '../../src/store.js';
import { SIGN_IN_RESERVED_PER_HOUR, createThrottle } from '../../src/throttle.js';

// Sign-in mail (transactional) may use every token; newsletters (bulk) may use only
// the tokens above the reserve, so a busy newsletter hour cannot starve a sign-in link.

function drainAll(take: (c: MailClass) => boolean, cls: MailClass): number {
  let n = 0;
  while (take(cls)) n += 1;
  return n;
}

describe('throttle sign-in reserve: the bucket', () => {
  it('reserves 10 of 50 an hour for sign-in mail, so bulk stops at 40', () => {
    let clock = 0;
    const t = createThrottle({ envMessagesPerHour: 50, now: () => clock });
    clock += 3600;
    expect(SIGN_IN_RESERVED_PER_HOUR).toBe(10);
    expect(drainAll((c) => t.tryTake(c), 'bulk')).toBe(40);
    expect(drainAll((c) => t.tryTake(c), 'transactional')).toBe(10);
  });

  it('keeps the total at the configured rate', () => {
    let clock = 0;
    const t = createThrottle({ envMessagesPerHour: 50, now: () => clock });
    clock += 3600;
    expect(drainAll((c) => t.tryTake(c), 'transactional')).toBe(50);
  });

  it('honours an explicit reserve of 0', () => {
    let clock = 0;
    const t = createThrottle({
      envMessagesPerHour: 50,
      signInReservedPerHour: 0,
      now: () => clock,
    });
    clock += 3600;
    expect(drainAll((c) => t.tryTake(c), 'bulk')).toBe(50);
  });

  it.each([
    [5, 1],
    [10, 1],
    [11, 1],
  ])(
    'at a rate of %i an hour, bulk still gets %i send an hour from a full bucket',
    (rate, bulk) => {
      let clock = 0;
      const t = createThrottle({ envMessagesPerHour: rate, now: () => clock });
      clock += 3600;
      expect(drainAll((c) => t.tryTake(c), 'bulk')).toBe(bulk);
      expect(drainAll((c) => t.tryTake(c), 'transactional')).toBe(rate - bulk);
    }
  );
});

describe('throttle sign-in reserve: a reload of the rate', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'throttle-reserve-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies a lowered rate from the override file at once, and bulk keeps a share', () => {
    let clock = 0;
    const configPath = join(dir, 'throttle.json');
    const t = createThrottle({ envMessagesPerHour: 50, configPath, now: () => clock });
    writeFileSync(configPath, JSON.stringify({ messagesPerHour: 10 }));
    t.reload();
    expect(t.currentRate()).toBe(10);
    clock += 3600;
    expect(drainAll((c) => t.tryTake(c), 'bulk')).toBe(1);
  });
});

describe('throttle sign-in reserve: the drain wiring', () => {
  let store: ShimStore;
  const domain = 'tenant.example.com';
  const payload: QueueBatchPayload = {
    from: 'noreply@tenant.example.com',
    subject: 'Hi',
    html: '<p>hi</p>',
    text: 'hi',
    headers: {},
    recipientVariables: {},
  };

  beforeEach(() => {
    store = createSqliteStore(':memory:');
  });

  it('a newsletter burst cannot take the reserved share that a later sign-in link needs', () => {
    let clock = 0;
    const t = createThrottle({ envMessagesPerHour: 50, now: () => clock });
    clock += 3600;
    // Mirrors the callback in routes/drain.ts; that file is pinned by drainPassesSignInClass.test.ts.
    const take = (messageClass: MailClass) => t.tryTake(messageClass);

    const bulk = Array.from({ length: 60 }, (_, i) => `news-${i}@example.com`);
    store.enqueueBatch({
      batchId: 'news-batch',
      domain,
      emailId: 'newsletter-1',
      payload,
      recipients: bulk,
      now: 1,
    });
    const first = store.claimForDrain(3600, 30, 1000, (messageClass) => take(messageClass));
    expect(first).toHaveLength(40);
    expect(first.every((r) => r.emailId === 'newsletter-1')).toBe(true);

    store.enqueueBatch({
      batchId: 'login-batch',
      domain,
      emailId: null,
      payload,
      recipients: ['member@example.com'],
      now: 2,
    });
    const login = store.claimForDrain(3600, 30, 1000, (messageClass) => take(messageClass));
    expect(login.map((r) => r.recipient)).toEqual(['member@example.com']);
  });
});
