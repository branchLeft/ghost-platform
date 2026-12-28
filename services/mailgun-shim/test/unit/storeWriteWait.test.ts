import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStore, type QueueBatchPayload } from '../../src/store.js';

const holdPath = join(__dirname, '..', 'helpers', 'holdWriteLock.mjs');
const DOMAIN = 'tenant.example.com';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'writewait-'));
  file = join(dir, 'shim.sqlite');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function payload(): QueueBatchPayload {
  return {
    from: 'noreply@tenant.example.com',
    subject: 'Hi',
    html: '<p>hi</p>',
    text: 'hi',
    headers: {},
    recipientVariables: {},
  };
}

/**
 * Holds the database's write lock from a child process for holdMs, and runs `during` while
 * it is held. `during` is synchronous, so the store under test blocks in it, as it would in
 * the service, until the lock is released.
 */
async function withWriteLockHeld(holdMs: number, during: () => void): Promise<void> {
  const child = spawn(process.execPath, [holdPath, file, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('locked')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`lock holder exited ${code}`)));
  });
  during();
  expect(await exited).toBe(0);
}

describe('a write asked for while another connection holds the write lock', () => {
  it('an enqueue waits for the lock and succeeds, within the busy timeout', async () => {
    const store = createSqliteStore(file);
    let failure: string | undefined;

    await withWriteLockHeld(800, () => {
      try {
        store.enqueueBatch({
          batchId: 'batch-waiting',
          domain: DOMAIN,
          emailId: null,
          payload: payload(),
          recipients: ['reader@example.com'],
          now: 100,
        });
      } catch (err) {
        failure = (err as Error).message;
      }
    });

    expect(failure).toBeUndefined();
    expect(store.countUndrainedRecipients()).toBe(1);
    store.close();
  });

  it('a claim for drain waits for the lock and succeeds, within the busy timeout', async () => {
    const store = createSqliteStore(file);
    store.enqueueBatch({
      batchId: 'batch-before',
      domain: DOMAIN,
      emailId: null,
      payload: payload(),
      recipients: ['reader@example.com'],
      now: 100,
    });
    let failure: string | undefined;
    let claimed = 0;

    await withWriteLockHeld(800, () => {
      try {
        claimed = store.claimForDrain(300, 30, 10).length;
      } catch (err) {
        failure = (err as Error).message;
      }
    });

    expect(failure).toBeUndefined();
    expect(claimed).toBe(1);
    store.close();
  });
});
