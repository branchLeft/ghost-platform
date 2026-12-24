import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSqliteStore,
  holdSecondsAfter,
  NEWSLETTER_HOLD_CAP_SECONDS,
  SINGLE_HOLD_CAP_SECONDS,
  type ShimStore,
} from '../../src/store.js';

/**
 * A drainer that refuses a row (a definite `450` at the sending host) leaves it
 * unacked; the row is offered again once its hold lapses. These tests use a made-up
 * clock in seconds and a throttle of one token every 72 seconds (50 an hour).
 * Nothing here is sent twice: an ack names the claim generation it answers.
 */

const DOMAIN = 'tenant.example.com';
const LEASE = 30;
const LIMIT = 50;

const PAYLOAD = {
  from: 'noreply@tenant.example.com',
  subject: 'Hi',
  html: '<p>hi</p>',
  text: 'hi',
  headers: {},
  recipientVariables: {},
};

function enqueue(
  store: ShimStore,
  batchId: string,
  emailId: string | null,
  recipients: string[],
  now: number
): void {
  store.enqueueBatch({ batchId, domain: DOMAIN, emailId, payload: PAYLOAD, recipients, now });
}

/** A throttle with exactly one token at the moment of the claim (one per TOKEN_SECONDS, made up). */
function oneToken(): () => boolean {
  let spent = false;
  return () => {
    if (spent) {
      return false;
    }
    spent = true;
    return true;
  };
}

describe('a refused row does not hold back the rows behind it', () => {
  let store: ShimStore;

  beforeEach(() => {
    store = createSqliteStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('offers a log-in asked for a minute after a refused row within one token, and it is sent once', () => {
    enqueue(store, 'x', null, ['x@example.com'], 0);
    // x is refused with a 450 and never acked: offered at 0, then 30 (its hold is 60 s from there).
    expect(store.claimForDrain(0, LEASE, LIMIT).map((r) => r.recipient)).toEqual(['x@example.com']);
    expect(store.claimForDrain(30, LEASE, LIMIT).map((r) => r.recipient)).toEqual([
      'x@example.com',
    ]);

    // y asks at 60. x is due again at 90, together with y: the one token at 90 goes to y.
    enqueue(store, 'y', null, ['y@example.com'], 60);
    const offered = store.claimForDrain(90, LEASE, 1, oneToken());
    expect(offered.map((r) => r.recipient)).toEqual(['y@example.com']);
    // The ack is taken once; a second ack for the same claim is a duplicate, not a second send.
    const ack = { id: offered[0]!.id, drainCount: offered[0]!.drainCount };
    expect(store.ackDrain([ack], 91).acked).toEqual([ack.id]);
    expect(store.ackDrain([ack], 92)).toEqual({ acked: [], alreadyHandled: [ack.id], unknown: [] });
  });

  it('offers a log-in past 50 stuck single emails at the next token, not behind them', () => {
    const stuck = Array.from({ length: LIMIT }, (_, i) => `stuck${i}@example.com`);
    enqueue(store, 'stuck', null, stuck, 0);
    expect(store.claimForDrain(0, LEASE, LIMIT)).toHaveLength(LIMIT);

    enqueue(store, 'login', null, ['member@example.com'], 60);
    const offered = store.claimForDrain(72, LEASE, LIMIT, oneToken());
    expect(offered.map((r) => r.recipient)).toEqual(['member@example.com']);
  });

  it('does not let 50 stuck newsletters delay a log-in', () => {
    const news = Array.from({ length: LIMIT }, (_, i) => `news${i}@example.com`);
    enqueue(store, 'news', 'campaign-1', news, 0);
    expect(store.claimForDrain(0, LEASE, LIMIT)).toHaveLength(LIMIT);

    enqueue(store, 'login', null, ['member@example.com'], 60);
    const offered = store.claimForDrain(72, LEASE, 1, oneToken());
    expect(offered.map((r) => r.recipient)).toEqual(['member@example.com']);
  });

  it('takes an ack that arrives inside the longer hold, and a stale ack changes nothing', () => {
    enqueue(store, 'x', null, ['x@example.com'], 0);
    const first = store.claimForDrain(0, LEASE, LIMIT)[0]!;
    const second = store.claimForDrain(30, LEASE, LIMIT)[0]!; // drainCount 2, held 60 s
    expect(second.drainCount).toBe(2);

    // Inside the second hold (until 90), the ack for the current claim is taken.
    expect(store.ackDrain([{ id: first.id, drainCount: first.drainCount }], 40).unknown).toEqual([
      first.id,
    ]);
    expect(store.claimForDrain(45, LEASE, LIMIT)).toEqual([]);
    expect(store.ackDrain([{ id: second.id, drainCount: second.drainCount }], 80).acked).toEqual([
      second.id,
    ]);
    // Once acked it is never offered again: nothing is sent twice.
    expect(store.claimForDrain(200, LEASE, LIMIT)).toEqual([]);
  });
});

describe('the hold after each offer', () => {
  it('doubles from the caller lease, and keeps the first hold as it is', () => {
    expect([1, 2, 3, 4].map((n) => holdSecondsAfter(n, LEASE, null))).toEqual([30, 60, 120, 240]);
    expect(holdSecondsAfter(1, 600, null)).toBe(600);
    expect(holdSecondsAfter(2, 600, null)).toBe(600);
  });

  it('is capped at 5 minutes for a single email and 15 minutes for a newsletter', () => {
    expect(holdSecondsAfter(5, LEASE, null)).toBe(SINGLE_HOLD_CAP_SECONDS);
    expect(holdSecondsAfter(40, LEASE, '')).toBe(SINGLE_HOLD_CAP_SECONDS);
    expect(holdSecondsAfter(5, LEASE, 'campaign-1')).toBe(480);
    expect(holdSecondsAfter(9, LEASE, 'campaign-1')).toBe(NEWSLETTER_HOLD_CAP_SECONDS);
  });
});
