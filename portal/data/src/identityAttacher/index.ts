import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { readDatabaseError } from '../databaseError.js';
import { isPendingOrganisation } from '../signup.js';

export { isPendingOrganisation };

/** One sign-up waiting for an identity organisation. Nothing else of the customer is here. */
export interface AwaitingSignup {
  accountId: string;
  siteName: string;
  /** The SHA-256 of the sign-in subject, 64 lower-case hex characters. */
  signupKey: string;
}

/**
 * What a recording came to. `recorded`: the account holds the organisation given (now, or already).
 * `not_attachable`: the account still holds its placeholder, because the tenant departed or was
 * never approved and placed. `drift`: the account already holds a different, real organisation.
 */
export type AttachOutcome = 'recorded' | 'not_attachable' | 'drift';

/** The organisation id was refused: it is not a plain id, another account holds it, or the account is unknown. */
export class OrganisationRefusedError extends Error {
  constructor(readonly reason: 'shape' | 'taken' | 'account') {
    super(`the organisation was refused: ${reason}`);
    this.name = 'OrganisationRefusedError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The identity attach step's database side: a separate entry point on purpose, used by the two
 * small programs that write the work list and record the result, and by nothing else. The pool it
 * takes is connected as a login that is a member of `portal_identity_attacher` alone, a role that
 * holds no table privilege and may only execute the two functions below (see the README).
 */
export class IdentityAttacherDb {
  private readonly db: PortalDb;

  constructor(pool: Pool) {
    this.db = connect(pool);
  }

  /** One unit of work as the `portal_identity_attacher` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_identity_attacher');
      return work(tx);
    });
  }

  /**
   * The sign-ups waiting for an organisation, oldest first, at most 100: real tenants with a name,
   * an onboarding approval and a placement, still holding the placeholder, and neither departed nor
   * under an erasure request. It writes nothing.
   */
  async awaiting(): Promise<AwaitingSignup[]> {
    return this.run(async (tx) => {
      const result = await tx.execute(
        sql`SELECT account_id, site_name, signup_key FROM portal.signups_awaiting_organisation()`
      );
      return result.rows.map((row) => ({
        accountId: String(row['account_id']),
        siteName: String(row['site_name']),
        signupKey: String(row['signup_key']),
      }));
    });
  }

  /**
   * Records the organisation made for an account's sign-up: changes the placeholder to the real id
   * once, on the account and on its register rows that have not departed. Never replaces a real id.
   *
   * @throws OrganisationRefusedError
   */
  async attach(accountId: string, organisationId: string): Promise<AttachOutcome> {
    if (!UUID.test(accountId)) throw new OrganisationRefusedError('account');
    try {
      return await this.run(async (tx) => {
        const result = await tx.execute(
          sql`SELECT portal.attach_organisation(${accountId}::uuid, ${organisationId}) AS held`
        );
        const held = result.rows[0]?.['held'];
        if (typeof held !== 'string') throw new Error('the attach answered with no organisation');
        if (held === organisationId) return 'recorded';
        return isPendingOrganisation(held) ? 'not_attachable' : 'drift';
      });
    } catch (error) {
      switch (readDatabaseError(error)?.constraint) {
        case 'attach_organisation_shape':
          throw new OrganisationRefusedError('shape');
        case 'attach_organisation_taken':
          throw new OrganisationRefusedError('taken');
        case 'attach_organisation_account_known':
          throw new OrganisationRefusedError('account');
        default:
          throw error;
      }
    }
  }
}
