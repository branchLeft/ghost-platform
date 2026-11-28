import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStore, type ShimStore, type StoredEvent } from '../../src/store.js';

// Event pruning deletes event rows older than a threshold and nothing else.
// Suppressions are deliberately exempt; see store.md#pruning-events.

const DOMAIN = 'sender.example.test';

function event(timestamp: number, recipient: string): Omit<StoredEvent, 'id'> {
  return {
    domain: DOMAIN,
    type: 'delivered',
    severity: null,
    recipient,
    emailId: null,
    providerMessageId: null,
    timestamp,
    errorCode: null,
    errorMessage: null,
  };
}

describe('pruneEvents', () => {
  let store: ShimStore;

  beforeEach(() => {
    store = createSqliteStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('deletes events strictly older than the threshold and returns how many', () => {
    store.recordEvent(event(100, 'old@example.test'));
    store.recordEvent(event(200, 'boundary@example.test'));
    store.recordEvent(event(300, 'new@example.test'));

    expect(store.pruneEvents(200)).toBe(1);
    const left = store.listEvents(DOMAIN, { limit: 10, offset: 0 }).events;
    expect(left.map((e) => e.recipient).sort()).toEqual([
      'boundary@example.test',
      'new@example.test',
    ]);
  });

  it('returns 0 when nothing is old enough', () => {
    store.recordEvent(event(300, 'new@example.test'));
    expect(store.pruneEvents(200)).toBe(0);
  });

  it('never touches suppressions, however old the address was suppressed', () => {
    store.addSuppression(DOMAIN, 'bounces', 'suppressed@example.test');
    store.recordEvent(event(100, 'old@example.test'));

    expect(store.pruneEvents(1_000_000)).toBe(1);
    expect(store.isSuppressed(DOMAIN, 'bounces', 'suppressed@example.test')).toBe(true);
  });
});
