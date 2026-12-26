import { sql } from 'drizzle-orm';
import type { PortalDb } from '../src/db.js';

// The advisory lock the move-approval trigger and claimStop / markKilled share, per demo.
// A test holds it on its own connection and checks that the guarded call waits.

/** Resolves true when `attempt` settles within `ms`, false when it is still pending. */
export async function settlesWithin(attempt: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  const settled = attempt.then(
    () => 'settled' as const,
    () => 'settled' as const
  );
  try {
    return (await Promise.race([settled, pending])) === 'settled';
  } finally {
    clearTimeout(timer);
  }
}

export interface LockedAttempt {
  /** Whether the attempt had settled while the demo's lock was still held. */
  readonly settledWhileHeld: boolean;
  /** How the attempt ended, once the lock has been released. */
  readonly outcome: PromiseSettledResult<unknown>;
}

/**
 * Holds the demo's advisory lock in an open transaction on its own connection,
 * starts `attempt`, waits `ms`, then releases the lock and reports the outcome.
 * The transaction ends, and so releases the lock, even when the attempt misbehaves.
 */
export async function attemptAgainstDemoLock(
  admin: PortalDb,
  demoId: string,
  attempt: () => Promise<unknown>,
  ms = 1000
): Promise<LockedAttempt> {
  const { settledWhileHeld, outcome } = await admin.transaction(async (holder) => {
    await holder.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${demoId}::uuid::text, 0))`
    );
    // Settled into a value at once, so a rejection while the lock is held is never unhandled.
    const ending: Promise<PromiseSettledResult<unknown>> = attempt().then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    return { settledWhileHeld: await settlesWithin(ending, ms), outcome: ending };
  });
  return { settledWhileHeld, outcome: await outcome };
}
