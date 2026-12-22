/**
 * Sabotage proof for the replay refusal in `enqueueBatch`: a second accept of
 * the same email id to the same recipient, for one domain, is refused because
 * the earlier copy is found by the status lookup (`REPLAY_REFUSING_STATUSES`).
 *
 * This file takes a copy of the real `src/store.ts`, makes that one lookup find
 * nothing, and shows the duplicate is then queued twice. The real module, in the
 * same scenario, queues it once and returns without error, which is what lets
 * the route answer "Queued" to Ghost. Assertions are on what is in the queue.
 */
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/store.js';
import type { QueueBatchPayload, ShimStore } from '../../src/store.js';

type StoreModule = typeof real;

const here = dirname(fileURLToPath(import.meta.url)); // services/mailgun-shim/test/unit
const srcDir = join(here, '..', '..', 'src');
// One level under test/, so the copy resolves the package's node_modules and "../../src/".
const tmpDir = join(here, '..', '.sabotage-tmp');

const DOMAIN = 'tenant.example.com';
const EMAIL_ID = 'newsletter-1';
const RECIPIENT = 'a@example.com';

const PAYLOAD: QueueBatchPayload = {
  from: 'noreply@tenant.example.com',
  subject: 'Hi',
  html: '<p>hi</p>',
  text: 'hi',
  headers: {},
  recipientVariables: {},
};

// The status check: the lookup for an earlier copy in the same transaction.
const STATUS_CHECK = 'inArray(queueRecipients.status, REPLAY_REFUSING_STATUSES)';
// The same place, with a status list that matches no row, so no copy is ever found.
const NO_EARLIER_COPY =
  'inArray(queueRecipients.status, REPLAY_REFUSING_STATUSES.filter(() => false))';

function accept(store: ShimStore, batchId: string): void {
  store.enqueueBatch({
    batchId,
    domain: DOMAIN,
    emailId: EMAIL_ID,
    payload: PAYLOAD,
    recipients: [RECIPIENT],
    now: 100,
  });
}

/** Accepts the same email id to the same recipient twice; returns what is queued to drain. */
function queuedAfterSecondAccept(mod: StoreModule): string[] {
  const store = mod.createSqliteStore(':memory:');
  try {
    accept(store, 'first');
    accept(store, 'second');
    return store.claimForDrain(200, 30, 100).map((row) => row.recipient);
  } finally {
    store.close();
  }
}

/** A copy of the real store.ts with only the status check replaced, loaded as its own module. */
async function storeWithoutStatusCheck(): Promise<StoreModule> {
  const original = readFileSync(join(srcDir, 'store.ts'), 'utf-8');
  const found = original.split(STATUS_CHECK).length - 1;
  if (found !== 1) {
    throw new Error(
      `replay-refusal sabotage: expected "${STATUS_CHECK}" exactly once in src/store.ts, found ${found}. ` +
        'The refusal moved or changed: update this sabotage to the new text.'
    );
  }
  const mutated = original
    .replace(STATUS_CHECK, NO_EARLIER_COPY)
    .replace(/from '\.\//g, "from '../../src/");
  mkdirSync(tmpDir, { recursive: true });
  const outPath = join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}-store.ts`);
  writeFileSync(outPath, mutated);
  try {
    return (await import(/* @vite-ignore */ outPath)) as StoreModule;
  } finally {
    rmSync(outPath, { force: true });
  }
}

afterAll(() => {
  // Removes the temporary folder only if it is empty: never a recursive removal.
  try {
    rmdirSync(tmpDir);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
  }
});

describe('sabotage: the replay refusal is the status check in enqueueBatch', () => {
  it('the real enqueueBatch queues a second accept of the same email id to the same recipient once', () => {
    expect(queuedAfterSecondAccept(real)).toEqual([RECIPIENT]);
  });

  it('the real enqueueBatch answers success on that second accept: it returns without throwing', () => {
    const store = real.createSqliteStore(':memory:');
    try {
      accept(store, 'first');
      expect(() => accept(store, 'second')).not.toThrow();
    } finally {
      store.close();
    }
  });

  it('with the status check replaced, the same second accept is queued twice: the refusal test would be red', async () => {
    const mutant = await storeWithoutStatusCheck();
    expect(queuedAfterSecondAccept(mutant)).toEqual([RECIPIENT, RECIPIENT]);
  });
});
