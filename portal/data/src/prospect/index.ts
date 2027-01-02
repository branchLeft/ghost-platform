import { randomUUID } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { bind, connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { UNIQUE_VIOLATION, readDatabaseError } from '../databaseError.js';
import {
  DemoRequestErasureOwedError,
  DemoRequestExistsError,
  DemoRequestIdTakenError,
  deriveOwnRequestView,
  parseDemoRequest,
  parseVerifiedAddress,
  type DemoRequestInput,
  type OwnRequestView,
} from '../demoRequest.js';
import {
  DemoExtensionExistsError,
  NoDemoToExtendError,
  parseDemoExtension,
  type DemoExtensionInput,
} from '../demoExtension.js';
import { DemoEndHeldError, NoDemoToEndError, isHeldRefusal } from '../demoEnd.js';
import { isReservedTestAddress } from '../reservedTestAddress.js';
import { ExtensionRefusedError, assertExtensionAllowed } from '../demoLifecycle.js';
import type { DemoState } from '../demoStates.js';
import {
  parseSignupName,
  parseSignupSubject,
  signupRefusal,
  type SignupOutcome,
} from '../signup.js';
import { parseSiteWords, type SiteWordsInput } from '../siteWords.js';
import type { NewAccountRequest } from '../accountRequest.js';
import {
  accountRequest,
  demoEndRequest,
  demoExtensionRequest,
  demoOpenTerm,
  demoRequest,
  demoStateEvent,
  hostnameRegister,
} from '../schema.js';

/** The request's place in line (from 1, null when not waiting) and the five places' taken flags, 1 to 5. */
export type OwnQueueView = {
  readonly position: number | null;
  readonly places: readonly boolean[];
};

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OwnTrialView = {
  readonly label: string;
  readonly startsAt: Date;
  /** Null when the owner has given the trial no end date (migration 0051). */
  readonly endsAt: Date | null;
  readonly state: string;
};

export {
  DemoRequestErasureOwedError,
  DemoRequestExistsError,
  DemoRequestIdTakenError,
  InvalidDemoRequestError,
  type DemoRequestInput,
  type OwnRequestView,
} from '../demoRequest.js';
export {
  CURATED_AUDIENCE_SIZES,
  CURATED_FONTS,
  CURATED_MOVE_WHEN,
  CURATED_OUTLET_TYPES,
  CURATED_PLATFORMS,
  CURATED_THEMES,
  OTHER,
  isListed,
  type CuratedChoice,
} from '../curatedLists.js';
export { isReservedTestAddress } from '../reservedTestAddress.js';
export {
  DemoExtensionExistsError,
  InvalidDemoExtensionError,
  NoDemoToExtendError,
  type DemoExtensionInput,
} from '../demoExtension.js';
export { DemoEndHeldError, NoDemoToEndError } from '../demoEnd.js';
export { ExtensionRefusedError } from '../demoLifecycle.js';
export {
  InvalidAccountRequestError,
  parseAccountRequest,
  type AccountRequestInput,
  type NewAccountRequest,
} from '../accountRequest.js';
export {
  InvalidSignupError,
  InvalidTenantNameError,
  TenantNameTakenError,
  SignupAlreadyOpenError,
  SignupErasureOwedError,
  SignupCapacityError,
  TenantNameLookalikeError,
  TenantNameReservedError,
  type SignupOutcome,
  PENDING_ORGANISATION_PREFIX,
  isPendingOrganisation,
  pendingOrganisationFor,
  signupKeyFor,
} from '../signup.js';
export {
  BYLINE_MAX,
  InvalidSiteWordsError,
  PUBLICATION_NAME_MAX,
  TAGLINE_MAX,
  type SiteWordsInput,
} from '../siteWords.js';

/**
 * The front door's path: a separate entry point on purpose, used by the
 * internet-facing prospect application alone. The pool it takes is connected
 * as a login that is a member of `portal_prospect` alone, a role that can
 * insert a request, can read the one row whose address the transaction has
 * bound, and can neither update nor delete anything (see the README). It holds
 * no tenant, no register and no signing key. The time of a request is the
 * database's clock and is never taken from a caller.
 */
export class ProspectDb {
  private readonly db: PortalDb;

  /** `newId` is the seam for a test; by default a demo id comes from the random source. */
  constructor(
    pool: Pool,
    private readonly newId: () => string = randomUUID
  ) {
    this.db = connect(pool);
  }

  /** One unit of work as the `portal_prospect` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_prospect');
      return work(tx);
    });
  }

  /**
   * Records a prospect's request and returns the opaque id the demo will run
   * under. The table refuses a second request for the same verified address
   * while an earlier one is open, whichever process sends it; an address whose
   * earlier demo FAILED may request again.
   *
   * @throws InvalidDemoRequestError
   * @throws DemoRequestExistsError
   * @throws DemoRequestIdTakenError
   */
  async submit(input: DemoRequestInput): Promise<{ demoId: string }> {
    const row = parseDemoRequest(input);
    const demoId = this.newId();
    return this.run(async (tx) => {
      try {
        await tx.insert(demoRequest).values({ ...row, demoId });
      } catch (error) {
        const found = readDatabaseError(error);
        if (found?.constraint === 'demo_request_erasure_owed')
          throw new DemoRequestErasureOwedError();
        if (found?.code === UNIQUE_VIOLATION) {
          if (found.constraint === 'demo_request_pkey') throw new DemoRequestIdTakenError();
          throw new DemoRequestExistsError();
        }
        throw error;
      }
      return { demoId };
    });
  }

  /**
   * The request recorded for the signed-in address, or undefined when there is
   * none. The address is bound to the transaction and the table's row policy
   * does the filtering: no `WHERE` here chooses the row, so a statement that
   * forgot one still sees this address's row and no other.
   *
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   */
  async ownRequest(verifiedAddress: string): Promise<OwnRequestView | undefined> {
    const address = parseVerifiedAddress(verifiedAddress);
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      // Newest first: a second request is accepted only once the earlier demo FAILED,
      // so the newest row is the open claim.
      const [found] = await tx
        .select({
          demoId: demoRequest.demoId,
          publicationName: demoRequest.publicationName,
          submittedAt: demoRequest.submittedAt,
        })
        .from(demoRequest)
        .orderBy(desc(demoRequest.submittedAt), desc(demoRequest.demoId))
        .limit(1);
      return found === undefined ? undefined : deriveOwnRequestView(found);
    });
  }

  /**
   * Whether `submit` would refuse the signed-in address because its earlier request still holds the
   * one claim an address has: a request waiting, a trial running, or one that has ended. A FAILED
   * demo gives the claim back, and so does a PURGED one of a reserved test address. The front door
   * holds no grant on `claim_open`, so this reads the newest state, which is what clears it.
   *
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   */
  async hasOpenRequest(verifiedAddress: string): Promise<boolean> {
    const address = parseVerifiedAddress(verifiedAddress);
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      const [own] = await tx
        .select({ demoId: demoRequest.demoId })
        .from(demoRequest)
        .orderBy(desc(demoRequest.submittedAt), desc(demoRequest.demoId))
        .limit(1);
      if (own === undefined) return false;
      const [latest] = await tx
        .select({ toState: demoStateEvent.toState })
        .from(demoStateEvent)
        .where(eq(demoStateEvent.demoId, own.demoId))
        .orderBy(desc(demoStateEvent.sequence))
        .limit(1);
      if (latest?.toState === 'FAILED') return false;
      return !(latest?.toState === 'PURGED' && isReservedTestAddress(address));
    });
  }

  /**
   * The queue position of the signed-in address's own request, and whether each of the five admitted
   * places is taken (`true`), in place order 1 to 5. The position is null when the request is not
   * waiting. Undefined when the demo id is not this address's request, or is not a demo id at all:
   * the function of migration 0055 returns no row then, so another visitor's id reads as nothing.
   *
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   */
  async ownQueue(verifiedAddress: string, demoId: string): Promise<OwnQueueView | undefined> {
    const address = parseVerifiedAddress(verifiedAddress);
    if (!UUID_SHAPE.test(demoId)) return undefined;
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      const rows = await tx.execute<{ queue_position: number | null; places: boolean[] }>(
        sql`SELECT queue_position, places FROM portal.own_request_queue(${demoId}::uuid)`
      );
      const [found] = rows.rows;
      if (found === undefined) return undefined;
      return { position: found.queue_position, places: found.places };
    });
  }

  /**
   * The signed-in address's own trial: its label, when it started (the request's submit time),
   * when it ends (the newest state event's lease end) and its state. Undefined when there is no
   * request at all. NOT_STARTED when the request is in but has no state event with a lease end,
   * or no label, yet. The column grants of migration 0049 and the
   * row policies admit only this address's demo, so a statement names the demo and the policy
   * still chooses the row.
   *
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   */
  async ownTrial(verifiedAddress: string): Promise<OwnTrialView | 'NOT_STARTED' | undefined> {
    const address = parseVerifiedAddress(verifiedAddress);
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      const [request] = await tx
        .select({ demoId: demoRequest.demoId, submittedAt: demoRequest.submittedAt })
        .from(demoRequest)
        .orderBy(desc(demoRequest.submittedAt), desc(demoRequest.demoId))
        .limit(1);
      if (request === undefined) return undefined;
      // Only the columns migration 0049 grants to the front door: no `select *`.
      const [event] = await tx
        .select({ toState: demoStateEvent.toState, leaseEndsAt: demoStateEvent.leaseEndsAt })
        .from(demoStateEvent)
        .where(eq(demoStateEvent.demoId, request.demoId))
        .orderBy(desc(demoStateEvent.sequence))
        .limit(1);
      if (event === undefined || event.leaseEndsAt === null) return 'NOT_STARTED';
      const [label] = await tx
        .select({ label: hostnameRegister.label })
        .from(hostnameRegister)
        .where(eq(hostnameRegister.demoId, request.demoId))
        .limit(1);
      if (label === undefined) return 'NOT_STARTED';
      // The owner's "no end date" (0051) applies only while the trial runs. A customer's own end
      // (EXPIRING) or the owner's stop (KILLED) ends it whatever the mark says. The front door
      // reads only this demo's own row (0054).
      const [openTerm] = await tx
        .select({ demoId: demoOpenTerm.demoId })
        .from(demoOpenTerm)
        .where(eq(demoOpenTerm.demoId, request.demoId))
        .limit(1);
      const running = event.toState === 'LIVE' || event.toState === 'EXTENDED';
      return {
        label: label.label,
        startsAt: request.submittedAt,
        endsAt: openTerm !== undefined && running ? null : event.leaseEndsAt,
        state: event.toState,
      };
    });
  }

  /**
   * Records the signed-in address's request to extend its demo, with the
   * consent and the wording it was shown, and returns the demo's id. The
   * demo is found through the address's own request under the row policy, and
   * the table's insert policy admits the row only for that demo. A request
   * with no consent is refused before any statement is spent and nothing is
   * written. The time is the database's.
   *
   * @throws InvalidDemoExtensionError
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   * @throws NoDemoToExtendError
   * @throws ExtensionRefusedError when the demo is not LIVE or EXPIRING; nothing is written
   * @throws DemoExtensionExistsError
   */
  async requestExtension(
    verifiedAddress: string,
    input: DemoExtensionInput
  ): Promise<{ demoId: string }> {
    const row = parseDemoExtension(input);
    const address = parseVerifiedAddress(verifiedAddress);
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      // The newest row is the open claim (see ownRequest).
      const [own] = await tx
        .select({ demoId: demoRequest.demoId })
        .from(demoRequest)
        .orderBy(desc(demoRequest.submittedAt), desc(demoRequest.demoId))
        .limit(1);
      if (own === undefined) throw new NoDemoToExtendError();
      // Refused before anything is written: only a LIVE or EXPIRING demo takes a request.
      const [latest] = await tx
        .select({ toState: demoStateEvent.toState })
        .from(demoStateEvent)
        .where(eq(demoStateEvent.demoId, own.demoId))
        .orderBy(desc(demoStateEvent.sequence))
        .limit(1);
      if (latest === undefined) throw new ExtensionRefusedError(own.demoId, 'state');
      assertExtensionAllowed(own.demoId, latest.toState as DemoState, 0);
      try {
        await tx.insert(demoExtensionRequest).values({ ...row, demoId: own.demoId });
      } catch (error) {
        if (readDatabaseError(error)?.code === UNIQUE_VIOLATION) {
          throw new DemoExtensionExistsError();
        }
        throw error;
      }
      return { demoId: own.demoId };
    });
  }

  /**
   * Records the signed-in address's request to end its own demo now, and
   * returns the demo's id. The demo is found through the address's own request
   * under the row policy, and the table's insert policy admits the row only for
   * that demo, so no other address's demo can be ended from here. Asking twice
   * is the same as asking once. The time is the database's. This records the
   * prospect's say-so and nothing more: the lifecycle worker ends the demo, and
   * the reaper resets the slot.
   *
   * @throws InvalidDemoRequestError when the address is not one the table could hold
   * @throws NoDemoToEndError
   * @throws DemoEndHeldError while an upgrade hold is open on the demo
   */
  async requestEnd(verifiedAddress: string): Promise<{ demoId: string }> {
    const address = parseVerifiedAddress(verifiedAddress);
    return this.run(async (tx) => {
      await bind(tx, 'portal.prospect_address', address);
      // The newest row is the open claim (see ownRequest).
      const [own] = await tx
        .select({ demoId: demoRequest.demoId })
        .from(demoRequest)
        .orderBy(desc(demoRequest.submittedAt), desc(demoRequest.demoId))
        .limit(1);
      if (own === undefined) throw new NoDemoToEndError();
      try {
        await tx.insert(demoEndRequest).values({ demoId: own.demoId }).onConflictDoNothing();
      } catch (error) {
        if (isHeldRefusal(error)) throw new DemoEndHeldError();
        throw error;
      }
      return { demoId: own.demoId };
    });
  }

  /**
   * Stores a visitor's request for an account, or nothing when there is none to
   * store. Either way it goes to the database as this role, so an outage answers
   * both alike and says nothing about whose request was taken. An address that is
   * already waiting keeps its first row. The result is never read back.
   */
  async requestAccount(row: NewAccountRequest | undefined): Promise<void> {
    await this.run(async (tx) => {
      if (row !== undefined) await tx.insert(accountRequest).values(row).onConflictDoNothing();
    });
  }

  /**
   * Accepts a sign-up: makes the customer's record and reserves its site name,
   * through the one function the database gives this role (`portal.accept_signup`).
   * The subject is the identity service's, from the session; the name is the
   * visitor's, normalised here and held to the same rules by the function. The words
   * for the site are the visitor's too, kept as typed (`siteWords.ts`). The address
   * is the one the identity service verified, kept so an approval can name the new
   * site's owner. Nothing else is sent, so nothing else can be set: the record is a real tenant with no
   * place, no tier and a placeholder for its identity organisation. The same
   * sign-up again is answered `repeat` and writes nothing. A refusal says which
   * rule and never carries a name, and leaves no row.
   *
   * @throws InvalidTenantNameError
   * @throws InvalidSiteWordsError
   * @throws InvalidSignupError
   * @throws TenantNameTakenError
   * @throws TenantNameReservedError
   * @throws TenantNameLookalikeError
   * @throws SignupAlreadyOpenError
   * @throws SignupCapacityError
   */
  async signUp(
    verifiedSubject: string,
    name: string,
    site?: SiteWordsInput,
    verifiedAddress?: string
  ): Promise<SignupOutcome> {
    const subject = parseSignupSubject(verifiedSubject);
    const tenantName = parseSignupName(name);
    const words = site === undefined ? undefined : parseSiteWords(site);
    const publicationName = words?.publicationName ?? null;
    const tagline = words?.tagline ?? null;
    const address =
      verifiedAddress === undefined ? undefined : parseVerifiedAddress(verifiedAddress);
    const byline = words?.byline ?? null;
    // With neither an address nor a byline the four-argument form is the one called, as before.
    const call =
      address === undefined && byline === null
        ? sql`SELECT portal.accept_signup(${subject}, ${tenantName}, ${publicationName}::text, ${tagline}::text) AS outcome`
        : sql`SELECT portal.accept_signup(${subject}, ${tenantName}, ${publicationName}::text, ${tagline}::text, ${address ?? null}::text, ${byline}::text) AS outcome`;
    try {
      return await this.run(async (tx) => {
        const result = await tx.execute(call);
        const outcome = result.rows[0]?.['outcome'];
        if (outcome !== 'created' && outcome !== 'repeat') {
          throw new Error('the sign-up answered with no outcome');
        }
        return outcome;
      });
    } catch (error) {
      throw signupRefusal(error);
    }
  }
}
