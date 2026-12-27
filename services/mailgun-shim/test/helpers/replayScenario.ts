import { expect } from 'vitest';
import type { QueueBatchPayload, ShimStore } from '../../src/store.js';

// The one replay scenario, run on any store: the named test runs it on the real
// store, and the sabotage test runs it on a copy with the refusal broken.

const DOMAIN = 'tenant.example.com';
const EMAIL_ID = 'newsletter-1';
const RECIPIENTS = ['a@example.com', 'b@example.com'];

const PAYLOAD: QueueBatchPayload = {
  from: 'noreply@tenant.example.com',
  subject: 'Hi',
  html: '<p>hi</p>',
  text: 'hi',
  headers: {},
  recipientVariables: {},
};

/**
 * Queues one newsletter, queues the same newsletter again, and asserts that only
 * the first copy is drained. Throws (an assertion error) when the replay is queued
 * a second time.
 */
export function assertReplayRefused(store: ShimStore): void {
  for (const batchId of ['first', 'replay']) {
    store.enqueueBatch({
      batchId,
      domain: DOMAIN,
      emailId: EMAIL_ID,
      payload: PAYLOAD,
      recipients: RECIPIENTS,
      now: 100,
    });
  }
  expect(store.claimForDrain(200, 30, 100).map((r) => r.recipient)).toEqual(RECIPIENTS);
}
