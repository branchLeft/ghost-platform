import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStore, type ShimStore } from '../../src/store.js';

/**
 * A drainer that leaves rows unacked (the collector does, for a newsletter over
 * its day's cap) is offered those rows again once each lease lapses. Within the
 * newsletter class a row never offered before goes ahead of any row offered before,
 * so a held backlog cannot crowd out a later newsletter: the later one is claimed
 * first, and the backlog follows it, each row on a longer hold. Sign-in mail is
 * claimed ahead of all bulk and is not crowded out.
 */

const DOMAIN = 'tenant.example.com';
const LEASE_SECONDS = 30;
const BATCH_LIMIT = 25;

function enqueue(
  store: ShimStore,
  batchId: string,
  emailId: string | null,
  recipients: string[],
  now: number
): void {
  store.enqueueBatch({
    batchId,
    domain: DOMAIN,
    emailId,
    payload: {
      from: 'noreply@tenant.example.com',
      subject: 'Hi',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
      recipientVariables: {},
    },
    recipients,
    now,
  });
}

describe('unacked bulk rows and the drain batch limit', () => {
  let store: ShimStore;

  beforeEach(() => {
    store = createSqliteStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('offers a later newsletter ahead of an unacked full batch, then the backlog follows it', () => {
    const backlog = Array.from({ length: BATCH_LIMIT }, (_, i) => `old${i}@example.com`);
    enqueue(store, 'older', 'email-older', backlog, 0);
    enqueue(store, 'later', 'email-later', ['later@example.com'], 10);

    const firstClaim = store.claimForDrain(100, LEASE_SECONDS, BATCH_LIMIT);
    expect(firstClaim.map((r) => r.recipient)).toEqual(backlog);

    // Nothing acked. The later newsletter was never offered, so it is claimed first.
    const claim = store.claimForDrain(131, LEASE_SECONDS, BATCH_LIMIT);
    expect(claim[0]!.recipient).toBe('later@example.com');
    expect(claim.slice(1).map((r) => r.recipient)).toEqual(backlog.slice(0, BATCH_LIMIT - 1));
  });

  it('offers a fewer-than-limit held backlog after the later newsletter', () => {
    enqueue(store, 'older', 'email-older', ['old0@example.com', 'old1@example.com'], 0);
    enqueue(store, 'later', 'email-later', ['later@example.com'], 10);
    // Only the backlog is offered at 100; the later newsletter has never been offered.
    store.claimForDrain(100, LEASE_SECONDS, 2);
    expect(store.claimForDrain(131, LEASE_SECONDS, BATCH_LIMIT).map((r) => r.recipient)).toEqual([
      'later@example.com',
      'old0@example.com',
      'old1@example.com',
    ]);
  });

  it('claims sign-in mail ahead of a held bulk backlog', () => {
    const backlog = Array.from({ length: BATCH_LIMIT }, (_, i) => `old${i}@example.com`);
    enqueue(store, 'older', 'email-older', backlog, 0);
    store.claimForDrain(100, LEASE_SECONDS, BATCH_LIMIT);
    enqueue(store, 'login', null, ['member@example.com'], 120);
    const claim = store.claimForDrain(131, LEASE_SECONDS, BATCH_LIMIT);
    expect(claim[0]!.recipient).toBe('member@example.com');
    expect(claim).toHaveLength(BATCH_LIMIT);
  });
});
