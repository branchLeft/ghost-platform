import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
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

/** True when another connection cannot take the write lock this moment. Zero timeout: it never waits. */
function writeLockHeld(): boolean {
  const other = new Database(file, { timeout: 0 });
  try {
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
    return false;
  } catch {
    return true;
  } finally {
    other.close();
  }
}

const HOLD_MS = 500;
/** The call must have waited for at least this much of the holding time: a lock never held fails this. */
const MIN_WAIT_MS = 200;

/**
 * Starts a child that takes the write lock, waits until it says "held" (its write has returned),
 * then runs `during` while the lock is held for HOLD_MS. `during` is synchronous, so the store
 * under test blocks in it, as the service would, until the child commits.
 */
async function withWriteLockHeld(
  during: () => void
): Promise<{ heldAtStart: boolean; elapsedMs: number }> {
  const child = spawn(process.execPath, [holdPath, file, String(HOLD_MS)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('held')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`lock holder exited ${code}`)));
  });
  const heldAtStart = writeLockHeld();
  const started = Date.now();
  during();
  const elapsedMs = Date.now() - started;
  expect(await exited).toBe(0);
  return { heldAtStart, elapsedMs };
}

describe('a write asked for while another connection holds the write lock', () => {
  it('an enqueue waits for the lock and succeeds, within the busy timeout', async () => {
    const store = createSqliteStore(file);
    let failure: string | undefined;

    const { heldAtStart, elapsedMs } = await withWriteLockHeld(() => {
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

    expect(heldAtStart).toBe(true);
    expect(failure).toBeUndefined();
    expect(elapsedMs).toBeGreaterThanOrEqual(MIN_WAIT_MS);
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

    const { heldAtStart, elapsedMs } = await withWriteLockHeld(() => {
      try {
        claimed = store.claimForDrain(300, 30, 10).length;
      } catch (err) {
        failure = (err as Error).message;
      }
    });

    expect(heldAtStart).toBe(true);
    expect(failure).toBeUndefined();
    expect(elapsedMs).toBeGreaterThanOrEqual(MIN_WAIT_MS);
    expect(claimed).toBe(1);
    store.close();
  });
});
