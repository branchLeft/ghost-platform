import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('a report recorded after a delivery counts from that point', () => {
    // A report carries no time of its own: the store orders by the time it records it.
    delivered(DOMAIN, ADDRESS, 10);
    failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT, 11);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('a failure recorded at exactly the time of a delivery does not count', () => {
    delivered(DOMAIN, ADDRESS, 20);
    for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT; i += 1) {
      temporary(DOMAIN, ADDRESS, 20);
    }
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
      store.addSuppression(DOMAIN, 'bounces', ADDRESS);
      store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 60);

      failTimes(DOMAIN, ADDRESS, REPEATED_TEMPORARY_FAILURE_LIMIT - 1, 61);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

      temporary(DOMAIN, ADDRESS, 65);
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
    });
  });
});

describe('temporary failures — messages with no email id (sign-in, welcome)', () => {
  let store: ShimStore;
  let messages = 0;

  /** Queues one sign-in message (no email id), claims and acks it. */
  function signIn(recipient: string, now: number) {
    messages += 1;
    const batchId = `signin-${messages}`;
    store.enqueueBatch({
      batchId,
      domain: DOMAIN,
      emailId: null,
      payload: PAYLOAD,
      recipients: [recipient],
      now,
    });
    const row = store.claimForDrain(now, 30, 10).find((r) => r.batchId === batchId);
    if (!row) {
      throw new Error('expected the sign-in message to be drained');
    }
    store.ackDrain([{ id: row.id, drainCount: row.drainCount }], now);
    return { id: row.id, drainCount: row.drainCount };
  }

  function report(sent: { id: string; drainCount: number }, now: number): void {
    store.recordOutcomes([{ ...sent, outcome: 'failed', severity: 'temporary' }], now);
  }

  beforeEach(() => {
    store = createSqliteStore(':memory:');
    messages = 0;
  });

  afterEach(() => {
    store.close();
  });

  it('five temporary reports on one sign-in message do not suppress the address', () => {
    const sent = signIn(ADDRESS, 10);
    for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT; i += 1) {
      report(sent, 11 + i);
    }
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
  });

  it('two sign-in messages with three reports each do not suppress the address', () => {
    const first = signIn(ADDRESS, 10);
    const second = signIn(ADDRESS, 10);
    for (let i = 0; i < 3; i += 1) {
      report(first, 11 + i);
      report(second, 11 + i);
    }
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
  });

  it('five different sign-in messages suppress the address', () => {
    for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT; i += 1) {
      report(signIn(ADDRESS, 10 + i), 11 + i);
    }
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });

  it('the same report sent again after a failed retry counts once', () => {
    const sent = signIn(ADDRESS, 10);
    report(sent, 11);
    report(sent, 12);
    for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT - 2; i += 1) {
      report(signIn(ADDRESS, 20 + i), 21 + i);
    }
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);

    report(signIn(ADDRESS, 40), 41);
    expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(true);
  });
});

describe('temporary failures — the log line', () => {
  let store: ShimStore;

  beforeEach(() => {
    store = createSqliteStore(':memory:');
  });

  afterEach(() => {
    store.close();
    vi.restoreAllMocks();
  });

  it('writes one suppression line with the reason and the domain, never the address', () => {
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    for (let i = 0; i < REPEATED_TEMPORARY_FAILURE_LIMIT + 2; i += 1) {
      store.enqueueBatch({
        batchId: `log-${i}`,
        domain: DOMAIN,
        emailId: `log-email-${i}`,
        payload: PAYLOAD,
        recipients: [ADDRESS],
        now: i,
      });
      const row = store.claimForDrain(i, 30, 10).find((r) => r.batchId === `log-${i}`);
      if (row) {
        store.ackDrain([{ id: row.id, drainCount: row.drainCount }], i);
        store.recordOutcomes(
          [{ id: row.id, drainCount: row.drainCount, outcome: 'failed', severity: 'temporary' }],
          i
        );
      }
    }
    const lines = writes.filter((line) => line.includes('address_suppressed'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"domain":"tenant.example.com"');
    expect(lines[0]).toContain('"reason":"repeated_temporary_failures"');
    expect(lines[0]).not.toContain(ADDRESS);
  });
});
