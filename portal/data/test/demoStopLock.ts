import type pg from 'pg';

// The advisory lock the move-approval trigger and claimStop / markKilled share, per demo.
// A test holds it on its own connection and checks that the guarded call waits.

const DEMO_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))';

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
 * The lock is always released, even when the attempt misbehaves.
 */
export async function attemptAgainstDemoLock(
  admin: pg.Pool,
  demoId: string,
  attempt: () => Promise<unknown>,
  ms = 1000
): Promise<LockedAttempt> {
  const holder = await admin.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(DEMO_LOCK_SQL, [demoId]);
    const pending = attempt();
    const settledWhileHeld = await settlesWithin(pending, ms);
    await holder.query('COMMIT');
    const outcome = await pending.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    return { settledWhileHeld, outcome };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}
