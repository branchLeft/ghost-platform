import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSqliteStore,
  REPEATED_TEMPORARY_FAILURE_LIMIT,
  type ShimStore,
} from '../../src/store.js';

const DOMAIN = 'tenant.example.com';
const OTHER_DOMAIN = 'other.example.com';
const ADDRESS = 'member@example.com';

const PAYLOAD = {
  from: 'noreply@tenant.example.com',
  subject: 'Hi',
  html: '<p>hi</p>',
  text: 'hi',
  headers: {},
  recipientVariables: {},
};

describe('createSqliteStore — temporary failures in a row', () => {
  let store: ShimStore;
  let messages = 0;

  /** Queues one message to one address, claims and acks it: the drainer holds it as 'sent'. */
  function send(domain: string, recipient: string, now: number) {
    messages += 1;
    const batchId = `batch-${messages}`;
    store.enqueueBatch({
      batchId,
      domain,
      emailId: `email-${messages}`,
      payload: PAYLOAD,
      recipients: [recipient],
      now,
    });
    const row = store.claimForDrain(now, 30, 10).find((r) => r.batchId === batchId);
    if (!row) {
      return undefined;
    }
    store.ackDrain([{ id: row.id, drainCount: row.drainCount }], now);
    return { id: row.id, drainCount: row.drainCount };
  }

  function temporary(domain: string, recipient: string, now: number): void {
    const sent = send(domain, recipient, now);
    if (!sent) {
      throw new Error('expected the message to be drained');
    }
    store.recordOutcomes([{ ...sent, outcome: 'failed', severity: 'temporary' }], now);
  }

  function delivered(domain: string, recipient: string, now: number): void {
    const sent = send(domain, recipient, now);
    if (!sent) {
      throw new Error('expected the message to be drained');
    }
    store.recordOutcomes([{ ...sent, outcome: 'delivered' }], now);
  }

  function failTimes(domain: string, recipient: string, times: number, startAt: number): void {
    for (let i = 0; i < times; i += 1) {
      temporary(domain, recipient, startAt + i);
    }
  }

  beforeEach(() => {
    store = createSqliteStore(':memory:');
    messages = 0;
  });

  afterEach(() => {
    store.close();
  });

  it('the fifth temporary failure in a row suppresses the address', () => {
    failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 10);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

    temporary(DOMAIN, ADDRESS, 20);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('four temporary failures in a row do not suppress', () => {
    failTimes(DOMAIN, ADDRESS, 4, 10);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
  });

  it('the next send after the suppression is held, not drained', () => {
    failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT, 10);
    expect(send(DOMAIN, ADDRESS, 30)).toBeUndefined();
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('a delivery in between resets the count', () => {
    failTimes(DOMAIN, ADDRESS, 4, 10);
    delivered(DOMAIN, ADDRESS, 20);
    failTimes(DOMAIN, ADDRESS, 4, 30);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

    temporary(DOMAIN, ADDRESS, 40);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('two reports about one message count once', () => {
    const sent = send(DOMAIN, ADDRESS, 10);
    if (!sent) {
      throw new Error('expected the message to be drained');
    }
    const report = { ...sent, outcome: 'failed' as const, severity: 'temporary' as const };
    store.recordOutcomes([report], 11);
    store.recordOutcomes([report], 12);

    failTimes(DOMAIN, ADDRESS, 3, 20);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

    temporary(DOMAIN, ADDRESS, 30);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it("another domain's count is untouched", () => {
    failTimes(DOMAIN, ADDRESS, 4, 10);
    failTimes(OTHER_DOMAIN, ADDRESS, 4, 10);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
    expect(store.isSuppressed(OTHER_DOMAIN, 'bounces', ADDRESS)).toBe(false);

    temporary(DOMAIN, ADDRESS, 20);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
    expect(store.isSuppressed(OTHER_DOMAIN, 'bounces', ADDRESS)).toBe(false);
  });

  it('a delivery reported late but made earlier does not reset the count', () => {
    failTimes(DOMAIN, ADDRESS, 4, 10);
    // Recorded now, but its own event time (5) is before the four failures.
    delivered(DOMAIN, ADDRESS, 5);

    temporary(DOMAIN, ADDRESS, 14);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('failures that happened before a delivery, reported after it, do not count', () => {
    delivered(DOMAIN, ADDRESS, 50);
    // Reported after the delivery, but their own event times (1 to 5) are before it.
    failTimes(DOMAIN, ADDRESS, 5, 1);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
  });

  describe('after an operator removes the suppression', () => {
    beforeEach(() => {
      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT, 10);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
      store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 50);
    });

    it('four new failures do not suppress again and the fifth does', () => {
      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 51);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

      temporary(DOMAIN, ADDRESS, 55);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
    });

    it('old failures never bring the suppression back', () => {
      temporary(DOMAIN, ADDRESS, 51);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
    });

    it('a failure at exactly the removal time does not count', () => {
      // Four messages whose event time is exactly the removal time: none counts.
      for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT - 1; i += 1) {
        temporary(DOMAIN, ADDRESS, 50);
      }
      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 51);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

      temporary(DOMAIN, ADDRESS, 55);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
    });

    it('removing again moves the removal time forward', () => {
      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 51);
      store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 60);

      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 61);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

      temporary(DOMAIN, ADDRESS, 65);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
    });
  });
});
