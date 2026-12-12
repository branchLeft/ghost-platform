import { eq, sql } from 'drizzle-orm';
import type { PortalDb, Tx } from '../src/db.js';
import { tenantRegister } from '../src/schema.js';

/** A transaction held open on its own connection, so a test can hold a lock or a row. */
export interface HeldTransaction {
  /** Ends it: `rollback` undoes what `setup` did, `commit` keeps it. */
  end(how: 'commit' | 'rollback'): Promise<void>;
}

class Undone extends Error {}

/** Runs `setup` in a transaction and keeps the transaction open until `end` is called. */
export async function holdTransaction(
  db: PortalDb,
  setup: (tx: Tx) => Promise<void>
): Promise<HeldTransaction> {
  let finish!: (how: 'commit' | 'rollback') => void;
  const ending = new Promise<'commit' | 'rollback'>((resolve) => (finish = resolve));
  let ready!: () => void;
  let failed!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const whole = db.transaction(async (tx) => {
    try {
      await setup(tx);
    } catch (error) {
      failed(error);
      throw error;
    }
    ready();
    if ((await ending) === 'rollback') throw new Undone();
  });
  whole.catch(() => undefined);
  await started;
  return {
    async end(how) {
      finish(how);
      await whole.catch((error: unknown) => {
        if (!(error instanceof Undone)) throw error;
      });
    },
  };
}

/** Holds a tenant's row, with this placement written but not committed. */
export function holdPlacement(
  db: PortalDb,
  tenantId: string,
  placement: { ring: 'slot-0' | 'demos' | 'entry' | 'professional'; host: string; slot: number }
): Promise<HeldTransaction> {
  return holdTransaction(db, async (tx) => {
    await tx.update(tenantRegister).set(placement).where(eq(tenantRegister.tenantId, tenantId));
  });
}

/** Ends every session of this login that is waiting on a lock; returns how many it ended. */
export async function endSessionsWaitingOnALock(db: PortalDb, login: string): Promise<number> {
  const ended = await db.execute(
    sql`select pg_terminate_backend(pid) from pg_stat_activity
      where usename = ${login} and wait_event_type = 'Lock'`
  );
  return ended.rows.length;
}
