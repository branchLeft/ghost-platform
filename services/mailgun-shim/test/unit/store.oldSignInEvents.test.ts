import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { events } from '../../src/schema.js';
import { createSqliteStore, type QueueBatchPayload } from '../../src/store.js';

const DOMAIN = 'tenant.example.com';
const ADDRESS = 'member@example.com';

const PAYLOAD: QueueBatchPayload = {
  from: 'noreply@tenant.example.com',
  subject: 'Sign in',
  html: '<p>sign in</p>',
  text: 'sign in',
  headers: {},
  recipientVariables: {},
};

describe('old temporary reports with no queue row and no email id are not counted', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shim-old-signin-test-'));
    file = join(dir, 'store.sqlite');
    createSqliteStore(file).close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('four old sign-in reports plus one new report on a sign-in message do not suppress', () => {
    // Written before queue_id existed: no queue row, no email id, so no message identity.
    const raw = new Database(file);
    const db = drizzle(raw);
    for (let i = 0; i < 4; i += 1) {
      db.insert(events)
        .values({
          id: `old-${i}`,
          domain: DOMAIN,
          type: 'failed',
          severity: 'temporary',
          recipient: ADDRESS,
          timestamp: 1,
        })
        .run();
    }
    raw.close();

    const store = createSqliteStore(file);
    try {
      store.enqueueBatch({
        batchId: 'sign-in-now',
        domain: DOMAIN,
        emailId: null,
        payload: PAYLOAD,
        recipients: [ADDRESS],
        now: 10,
      });
      const row = store.claimForDrain(10, 30, 10).find((r) => r.batchId === 'sign-in-now');
      if (!row) {
        throw new Error('expected the sign-in message to be drained');
      }
      store.ackDrain([{ id: row.id, drainCount: row.drainCount }], 10);
      store.recordOutcomes(
        [{ id: row.id, drainCount: row.drainCount, outcome: 'failed', severity: 'temporary' }],
        11
      );
      expect(store.isSuppressed(DOMAIN, 'bounces', ADDRESS)).toBe(false);
    } finally {
      store.close();
    }
  });
});
