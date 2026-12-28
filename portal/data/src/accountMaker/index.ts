import { asc, eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import { connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { accountRequest } from '../schema.js';

/** A stranger's request for an account, as it was stored. */
export type WaitingAccountRequest = typeof accountRequest.$inferSelect;

/**
 * The requests for an account: a separate entry point on purpose, used only by the program
 * that makes the accounts. The pool it takes is connected as a login that is a member of
 * `portal_account_maker` alone, a role that can read and delete these requests and holds
 * nothing on any other table (see the README).
 */
export class AccountMakerDb {
  private readonly db: PortalDb;

  constructor(pool: Pool) {
    this.db = connect(pool);
  }

  /** One unit of work as the `portal_account_maker` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_account_maker');
      return work(tx);
    });
  }

  /** The requests that wait, oldest first, at most `limit`. */
  waiting(limit: number): Promise<WaitingAccountRequest[]> {
    return this.run((tx) =>
      tx
        .select()
        .from(accountRequest)
        .orderBy(asc(accountRequest.requestedAt), asc(accountRequest.address))
        .limit(limit)
    );
  }

  /** Deletes a request that needs nothing more. */
  async remove(address: string): Promise<void> {
    await this.run((tx) => tx.delete(accountRequest).where(eq(accountRequest.address, address)));
  }
}
