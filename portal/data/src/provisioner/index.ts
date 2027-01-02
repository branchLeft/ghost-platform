import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  lt,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import { connect, enterRole, type PortalDb, type Tx } from '../db.js';
import {
  demoSlotBindingInsert,
  demoStateEventInsert,
  hostnameRegisterInsert,
  hostnameRetirementInsert,
} from './insertShapes.js';
import { FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, readDatabaseError } from '../databaseError.js';
import {
  AdmissionRefusedError,
  ConcurrentTransitionError,
  DemoExistsError,
  DemoHostnameExistsError,
  EXTENSION_DAYS,
  EndRefusedError,
  ExtensionRefusedError,
  HostnameAllocationRefusedError,
  HostnameRetiredError,
  HostnameReusedError,
  LEASE_DAYS,
  ADMITTED_DEMOS,
  SLOT_HOLDING_STATES,
  TEST_ADDRESS_FREE_SLOTS,
  UnknownDemoError,
  UnknownHostnameError,
  assertEndAllowed,
  assertExtensionAllowed,
  assertTransitionAllowed,
  deriveEventView,
  generateLabel,
  parseDemoId,
  type Admission,
  type DemoEventView,
  type DemoState,
} from '../demoLifecycle.js';
import {
  claimedDemoIdsOldestFirst,
  waitingDemoIdsOldestFirst,
  unadmittedRequestsOldestFirst,
  demoIdsAwaitingExtensionOldestFirst,
  type UnadmittedRequest,
  countDemosIn,
  countFailedHoldingSlot,
  failedHoldingRows,
  dueSlotHolder,
  endRequestExists,
  endRequestedDemoIds,
  eventsOf,
  expiredTermRows,
  stopRequestExists,
  stopRequestedDemoIds,
  heldDemoBindings,
  heldSlotBindings,
  hostnameOf,
  latestEvent,
  requestOf,
  type ExpiredTermRow,
} from '../demoReads.js';
import type { DemoRequestView } from '../demoRequest.js';
import { deriveExtensionView, type DemoExtensionView } from '../demoExtension.js';
import { lockDemoHold, openHoldId, UpgradeHoldRefusedError } from '../upgradeHold.js';
import {
  claimReminder,
  releaseReminder,
  reminderCandidates,
  type ReminderCandidate,
} from '../trialReminder.js';
import {
  claimEndedMail,
  endedCandidates,
  releaseEndedMail,
  type EndedCandidate,
} from '../trialEnded.js';
import { isReservedTestAddress } from '../reservedTestAddress.js';
import {
  demoExtensionRequest,
  demoRequest,
  demoSlotBinding,
  demoStateEvent,
  moveApproval,
} from '../schema.js';
import { RUNNING_STATES } from '../demoStates.js';

export * from '../demoLifecycle.js';
export { isReservedTestAddress } from '../reservedTestAddress.js';

/**
 * The advisory lock every admission takes, so that two requests cannot both
 * see a free slot and take the last one. The value is arbitrary: it only has to
 * be the same everywhere admission is decided. The lock is scoped to the
 * database and held to the end of the transaction.
 */
const ADMISSION_LOCK_KEY = 4_172_906_385;

/**
 * The advisory lock one demo-reaper sweep holds for its whole run, so that two
 * overlapping sweeps cannot both send a reset for the same slot. Session-level,
 * held on a connection the sweep keeps for its duration. Distinct from the
 * admission lock.
 */
const REAPER_SWEEP_LOCK_KEY = 4_172_906_386;

/**
 * The advisory lock one stop pass holds for its whole run. Its own key, not the
 * reaper's: a stop must take effect within minutes, so it cannot wait behind a
 * lifecycle pass that is building a trial (which holds the reaper's lock for up to
 * five minutes). Distinct from the admission lock and from the reaper's.
 */
const STOP_SWEEP_LOCK_KEY = 4_172_906_387;

/** The two columns of a term: what is written to them, as SQL the database evaluates. */
interface Term {
  issuedAt: SQL;
  endsAt: SQL;
}

/**
 * The only writer of the demo's state events and the hostname register: a
 * separate entry point on purpose, used by the control-plane lifecycle worker
 * alone. The pool it takes is connected as a login that is a member of
 * `portal_provisioner` alone, a role that can insert into these tables and
 * neither update nor delete (see the README). No time is ever taken from a
 * caller: every term and every record time is the database's clock.
 */
export class ProvisionerDb {
  private readonly db: PortalDb;

  /** `newLabel` is the seam for a test; by default a label comes from the random source. */
  constructor(
    private readonly pool: Pool,
    private readonly newLabel: () => string = generateLabel
  ) {
    this.db = connect(pool);
  }

  /** One unit of work as the `portal_provisioner` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_provisioner');
      return work(tx);
    });
  }

  /**
   * Begins a demo at VERIFIED. The id is the demo's opaque id, made by the
   * caller.
   *
   * @throws InvalidDemoIdError
   * @throws DemoExistsError
   */
  async beginDemo(demoId: string): Promise<DemoEventView> {
    const id = parseDemoId(demoId);
    return this.run(async (tx) => {
      try {
        const [row] = await tx
          .insert(demoStateEventInsert)
          .values({ demoId: id, sequence: 1, toState: 'VERIFIED' })
          .returning(getTableColumns(demoStateEvent));
        return deriveEventView(row!);
      } catch (error) {
        if (readDatabaseError(error)?.code === UNIQUE_VIOLATION) throw new DemoExistsError(id);
        throw error;
      }
    });
  }

  /**
   * Decides, for a demo at VERIFIED whose request is recorded, whether the
   * request gets a slot or goes onto the waiting list, and records that as
   * its next state. A full house is an outcome, never an error: a request
   * that finds every slot held is a lead on the list, with the contact
   * details its recorded request already carries.
   *
   * It is CLAIMED only when fewer than `ADMITTED_DEMOS` demos hold a slot (a
   * demo in a slot-holding state, or one FAILED whose hostname is not yet
   * retired: its slot has not been freed) and nobody is waiting, so a later request never passes an earlier one. The
   * decision is made under one advisory lock held to the end of the
   * transaction, so concurrent requests are decided one at a time: the
   * seventh can never also be given the sixth slot.
   *
   * A reserved test address is held back (HELD_BACK, still VERIFIED, never
   * queued) unless `TEST_ADDRESS_FREE_SLOTS` slots are free; see the README.
   *
   * @throws InvalidDemoIdError
   * @throws UnknownDemoError
   * @throws AdmissionRefusedError
   * @throws ConcurrentTransitionError
   */
  async admit(demoId: string): Promise<Admission> {
    const id = parseDemoId(demoId);
    return this.run(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`);
      const latest = await this.latestOrThrow(tx, id);
      if (latest.toState !== 'VERIFIED') throw new AdmissionRefusedError(id, 'state');
      const request = await requestOf(tx, id);
      if (request === undefined) throw new AdmissionRefusedError(id, 'request');
      // A demo that FAILED with its slot not yet freed still holds it: the
      // worker retires the hostname only once the slot is free.
      const holding =
        (await countDemosIn(tx, SLOT_HOLDING_STATES)) + (await countFailedHoldingSlot(tx));
      const waiting = await countDemosIn(tx, ['WAITING']);
      if (
        isReservedTestAddress(request.verifiedAddress) &&
        (waiting > 0 || ADMITTED_DEMOS - holding < TEST_ADDRESS_FREE_SLOTS)
      ) {
        return { event: latest, state: 'HELD_BACK', queuePosition: null };
      }
      const state = holding < ADMITTED_DEMOS && waiting === 0 ? 'CLAIMED' : 'WAITING';
      const event = await this.append(tx, latest, state, carried(tx, latest), 0);
      return { event, state, queuePosition: state === 'WAITING' ? waiting + 1 : null };
    });
  }

  /**
   * Moves a demo to `to`. Entering PROVISIONING issues its term: seven days
   * from the database's clock now. Every other transition carries the term
   * on unchanged, which is what keeps a rebuild on the same end as before.
   * An extension is not a transition made here: see `extend`.
   *
   * @throws UnknownDemoError
   * @throws ForbiddenTransitionError
   * @throws ConcurrentTransitionError
   */
  async transition(demoId: string, to: DemoState): Promise<DemoEventView> {
    return this.run(async (tx) => {
      const latest = await this.latestOrThrow(tx, demoId);
      assertTransitionAllowed({ state: latest.toState, origin: latest.fromState }, to);
      const term = to === 'PROVISIONING' ? issuedNow() : carried(tx, latest);
      return this.append(tx, latest, to, term, 0);
    });
  }

  /**
   * The demos whose term has passed while they still hold a slot (LIVE,
   * EXTENDED or EXPIRING), by the database's clock. Read only: the reaper
   * decides each one in its own step, through `transition`, `hostname` and
   * `retireHostname`.
   */
  expiredTerms(): Promise<ExpiredTermRow[]> {
    return this.run((tx) => expiredTermRows(tx));
  }

  /**
   * Moves a demo to EXPIRING if, in one transaction and on the row it reads,
   * it still holds a slot and its term has passed. Resolves true when the demo
   * is EXPIRING afterwards (already, or moved now) and false, writing nothing,
   * when it was extended, promoted, purged, is in term or was never begun. A
   * concurrent write to the same demo makes the append fail on its unique
   * sequence, which is also reported as false.
   */
  async expireIfDue(demoId: string): Promise<boolean> {
    try {
      return await this.run(async (tx) => {
        // Before the read, not only in `append`: the owner's "no end date" takes this lock too,
        // so the read below sees one that was written first.
        await lockDemoHold(tx, demoId);
        const latest = await dueSlotHolder(tx, demoId);
        if (latest === undefined) return false;
        if (latest.toState === 'EXPIRING') return true;
        assertTransitionAllowed({ state: latest.toState, origin: latest.fromState }, 'EXPIRING');
        await this.append(tx, latest, 'EXPIRING', carried(tx, latest), 0);
        return true;
      });
    } catch (error) {
      if (error instanceof ConcurrentTransitionError) return false;
      // A held trial is left alone: not expired, so the reaper resets and purges nothing.
      if (error instanceof UpgradeHoldRefusedError && error.refusal === 'held') return false;
      throw error;
    }
  }

  /**
   * Runs `work` only if no other sweep holds the reaper's advisory lock, and
   * holds the lock until `work` settles. Resolves undefined without running
   * `work` when the lock is held elsewhere. The lock is session-level on one
   * pooled connection, released before that connection goes back to the pool;
   * a connection whose release fails is discarded, which drops the lock.
   */
  async exclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
    return this.guarded(REAPER_SWEEP_LOCK_KEY, work);
  }

  /**
   * Runs `work` only if no other stop pass holds the stop lock, and holds that
   * lock until `work` settles. The same guard as `exclusive`, on its own key, so
   * a stop never waits for a build and a build never waits for a stop pass.
   */
  async exclusiveStop<T>(work: () => Promise<T>): Promise<T | undefined> {
    return this.guarded(STOP_SWEEP_LOCK_KEY, work);
  }

  private async guarded<T>(key: number, work: () => Promise<T>): Promise<T | undefined> {
    const client = await this.pool.connect();
    let healthy = true;
    try {
      const { rows } = await client.query<{ got: boolean }>(
        'select pg_try_advisory_lock($1) as got',
        [key]
      );
      if (rows[0]?.got !== true) return undefined;
      try {
        return await work();
      } finally {
        await client.query('select pg_advisory_unlock($1)', [key]).catch(() => {
          healthy = false;
        });
      }
    } catch (error) {
      healthy = false;
      throw error;
    } finally {
      client.release(healthy ? undefined : true);
    }
  }

  /**
   * Sweeps demos left in PROVISIONING by a process killed before it could
   * record FAILED. Each demo whose PROVISIONING row was recorded more than
   * `staleAfterSeconds` ago, by the database's clock, is moved to FAILED. The
   * caller passes the provision timeout plus a margin. The hostname is left
   * unretired: the slot is not known to be free, so `admit` keeps counting it
   * until a person frees it. Each demo is decided in its own transaction,
   * which re-reads its latest row, so a demo that moved on meanwhile is left
   * alone. The loop that calls this is not built here.
   *
   * @returns the ids of the demos moved to FAILED
   * @throws RangeError when `staleAfterSeconds` is not a finite number of at least zero
   */
  async sweepStaleProvisioning(staleAfterSeconds: number): Promise<string[]> {
    if (!Number.isFinite(staleAfterSeconds) || staleAfterSeconds < 0) {
      throw new RangeError('staleAfterSeconds must be a finite number of at least zero');
    }
    const candidates = await this.run((tx) => staleProvisioningIds(tx, staleAfterSeconds));
    const swept: string[] = [];
    for (const demoId of candidates) {
      try {
        const done = await this.run(async (tx) => {
          if (!(await staleProvisioningIds(tx, staleAfterSeconds, demoId)).includes(demoId)) {
            return false;
          }
          const latest = await this.latestOrThrow(tx, demoId);
          assertTransitionAllowed({ state: latest.toState, origin: latest.fromState }, 'FAILED');
          await this.append(tx, latest, 'FAILED', carried(tx, latest), 0);
          return true;
        });
        if (done) swept.push(demoId);
      } catch (error) {
        // A demo that moved on between the read and the append is not ours to fail.
        if (error instanceof ConcurrentTransitionError) continue;
        throw error;
      }
    }
    return swept;
  }

  /**
   * The one self-service extension: LIVE or EXPIRING to EXTENDED, with the end
   * of the term moved on by 7 days and nothing else about the term changed.
   *
   * @throws UnknownDemoError
   * @throws ExtensionRefusedError
   * @throws ConcurrentTransitionError
   */
  async extend(demoId: string): Promise<DemoEventView> {
    return this.run(async (tx) => {
      const latest = await this.latestOrThrow(tx, demoId);
      const [taken] = await tx
        .select({ total: count() })
        .from(demoStateEvent)
        .where(and(eq(demoStateEvent.demoId, demoId), gt(demoStateEvent.extensionDays, 0)));
      assertExtensionAllowed(demoId, latest.toState, taken?.total ?? 0);
      const term = carried(tx, latest);
      const moved: Term = {
        issuedAt: term.issuedAt,
        endsAt: sql`${term.endsAt} + make_interval(hours => ${EXTENSION_DAYS * 24})`,
      };
      return this.append(tx, latest, 'EXTENDED', moved, EXTENSION_DAYS);
    });
  }

  /**
   * Grants the extension a prospect asked for: refuses unless the demo's
   * recorded extension request carries consent, then moves the term on by 7
   * days through `extend`. A request is never deleted or altered, so what is
   * read here still holds when `extend` runs. A demo with no request, or whose
   * request has no consent wording, moves nothing.
   *
   * @throws UnknownDemoError
   * @throws ExtensionRefusedError
   * @throws ConcurrentTransitionError
   */
  async grantExtension(demoId: string): Promise<DemoEventView> {
    const asked = await this.extensionRequest(demoId);
    if (asked === undefined || asked.consentWording.length === 0) {
      throw new ExtensionRefusedError(demoId, 'consent');
    }
    // A demo the prospect asked to end is not given more time: ending is a
    // decision the prospect made, and an extension must not undo it.
    if (await this.run((tx) => endRequestExists(tx, demoId))) {
      throw new ExtensionRefusedError(demoId, 'ended');
    }
    return this.extend(demoId);
  }

  /**
   * The demos a prospect has asked to end that still hold a slot they can give
   * up early (LIVE or EXTENDED), oldest request first. Read only: each is
   * decided in its own step, through `endAtRequest`.
   */
  endRequested(): Promise<string[]> {
    return this.run((tx) => endRequestedDemoIds(tx));
  }

  /**
   * Ends a demo at the prospect's request: LIVE or EXTENDED to EXPIRING, with
   * the end of the term moved to the database's clock now and the term's issue
   * time carried on. The term only ever moves earlier: a term already past its
   * end keeps that end. It refuses unless the prospect's request to end the
   * demo is on record, so the worker never ends a demo on its own say-so. The
   * reaper's ordinary sweep then finds the term passed and resets the slot, the
   * same path that ends every demo.
   *
   * @throws UnknownDemoError
   * @throws EndRefusedError
   * @throws ConcurrentTransitionError
   */
  async endAtRequest(demoId: string): Promise<DemoEventView> {
    return this.run(async (tx) => {
      const latest = await this.latestOrThrow(tx, demoId);
      if (!(await endRequestExists(tx, demoId))) throw new EndRefusedError(demoId, 'request');
      assertEndAllowed(demoId, latest.toState);
      const term = carried(tx, latest);
      const now: Term = {
        issuedAt: term.issuedAt,
        endsAt: sql`least(now(), ${term.endsAt})`,
      };
      return this.append(tx, latest, 'EXPIRING', now, 0);
    });
  }

  /** The demos the owner has put on record to stop and that are not yet KILLED, oldest stop first. */
  stopRequested(): Promise<string[]> {
    return this.run((tx) => stopRequestedDemoIds(tx));
  }

  /** The trial reminder sweep's read: the LIVE and EXTENDED demos with their end and customer address. */
  reminderCandidates(): Promise<ReminderCandidate[]> {
    return this.run((tx) => reminderCandidates(tx));
  }

  /** The reminder sweep's claim: true when this call recorded the reminder for this end date. */
  claimReminder(demoId: string, endsAt: Date): Promise<boolean> {
    return this.run((tx) => claimReminder(tx, demoId, endsAt));
  }

  /** The reminder sweep's release after a failed send. */
  releaseReminder(demoId: string, endsAt: Date): Promise<void> {
    return this.run((tx) => releaseReminder(tx, demoId, endsAt));
  }

  /** The ended-trial sweep's read: the LIVE, EXTENDED and EXPIRING demos with their term end and customer address. */
  endedCandidates(): Promise<EndedCandidate[]> {
    return this.run((tx) => endedCandidates(tx));
  }

  /** The ended-trial sweep's claim: true when this call recorded the ended mail for this end date. */
  claimEndedMail(demoId: string, endsAt: Date): Promise<boolean> {
    return this.run((tx) => claimEndedMail(tx, demoId, endsAt));
  }

  /** The ended-trial sweep's release after a failed send. */
  releaseEndedMail(demoId: string, endsAt: Date): Promise<void> {
    return this.run((tx) => releaseEndedMail(tx, demoId, endsAt));
  }

  /**
   * The stop worker's atomic recheck, in one transaction with the demo's row
   * locked. True only while the demo is on the stop table, its latest state is
   * LIVE or EXTENDED and its binding still names `slot`. Otherwise false, and
   * nothing is written. The worker resets a slot only after this answers true.
   */
  claimStop(demoId: string, slot: string): Promise<boolean> {
    return this.run(async (tx) => {
      // The advisory lock the move-approval trigger takes too, before any check of approvals.
      await lockDemoApprovals(tx, demoId);
      if (!(await lockDemo(tx, demoId))) return false;
      // A trial whose customer has asked for the paid plan is never reset while the hold is open.
      await lockDemoHold(tx, demoId);
      if ((await openHoldId(tx, demoId)) !== undefined) return false;
      // A demo the customer has approved a move for is never reset here, stop or no stop.
      if (await moveApprovalExists(tx, demoId)) return false;
      if (!(await stopRequestExists(tx, demoId))) return false;
      const latest = await latestEvent(tx, demoId);
      if (latest === undefined || !RUNNING_STATES.includes(latest.toState)) return false;
      const [bound] = await tx
        .select({ slot: demoSlotBinding.slot })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.demoId, demoId));
      return bound !== undefined && String(bound.slot) === slot;
    });
  }

  /**
   * Moves a slot-holding demo to KILLED, in the same transaction that checks it
   * holds a slot. Refuses any other state.
   *
   * @throws UnknownDemoError
   * @throws ConcurrentTransitionError
   */
  async markKilled(demoId: string): Promise<DemoEventView> {
    return this.run(async (tx) => {
      await lockDemoApprovals(tx, demoId);
      if (!(await lockDemo(tx, demoId))) throw new UnknownDemoError(demoId);
      if (await moveApprovalExists(tx, demoId)) {
        throw new Error(`demo ${demoId} has a move approval, not killed`);
      }
      const latest = await this.latestOrThrow(tx, demoId);
      if (!SLOT_HOLDING_STATES.includes(latest.toState)) {
        throw new Error(`demo ${demoId} does not hold a slot (${latest.toState}), not killed`);
      }
      assertTransitionAllowed({ state: latest.toState, origin: latest.fromState }, 'KILLED');
      return this.append(tx, latest, 'KILLED', carried(tx, latest), 0);
    });
  }

  /** The prospect's extension request for the demo; undefined when there is none. */
  extensionRequest(demoId: string): Promise<DemoExtensionView | undefined> {
    return this.run(async (tx) => {
      const [row] = await tx
        .select()
        .from(demoExtensionRequest)
        .where(eq(demoExtensionRequest.demoId, demoId));
      return row === undefined ? undefined : deriveExtensionView(row);
    });
  }

  /**
   * Allocates the demo's one hostname while it is CLAIMED, before its
   * descriptor is signed, and returns the label. The label is random and the
   * allocation time the database's.
   *
   * @throws UnknownDemoError
   * @throws HostnameAllocationRefusedError
   * @throws DemoHostnameExistsError
   * @throws HostnameReusedError
   */
  async allocateHostname(demoId: string): Promise<string> {
    return this.run(async (tx) => {
      const latest = await this.latestOrThrow(tx, demoId);
      if (latest.toState !== 'CLAIMED') {
        throw new HostnameAllocationRefusedError(demoId, latest.toState);
      }
      const label = this.newLabel();
      try {
        await tx.insert(hostnameRegisterInsert).values({ label, demoId });
      } catch (error) {
        const found = readDatabaseError(error);
        if (found?.code === UNIQUE_VIOLATION && found.constraint === 'hostname_register_pkey') {
          throw new HostnameReusedError(label);
        }
        if (found?.code === UNIQUE_VIOLATION) throw new DemoHostnameExistsError(demoId);
        throw error;
      }
      return label;
    });
  }

  /**
   * Retires a hostname by appending its retirement; the register row is
   * untouched.
   *
   * @throws UnknownHostnameError
   * @throws HostnameRetiredError
   */
  async retireHostname(label: string): Promise<void> {
    await this.run(async (tx) => {
      try {
        await tx.insert(hostnameRetirementInsert).values({ label });
      } catch (error) {
        const found = readDatabaseError(error);
        if (found?.code === FOREIGN_KEY_VIOLATION) throw new UnknownHostnameError(label);
        if (found?.code === UNIQUE_VIOLATION) throw new HostnameRetiredError(label);
        throw error;
      }
    });
  }

  /**
   * Records the slot a reconciled demo holds, once. A second write of the same
   * slot (a retry that reconciles the same slot again) changes nothing; a write
   * of a different slot for a demo already bound is refused and throws.
   */
  async bindSlot(demoId: string, slot: number): Promise<void> {
    await this.run(async (tx) => {
      await tx
        .insert(demoSlotBindingInsert)
        .values({ demoId, slot })
        .onConflictDoNothing({ target: demoSlotBindingInsert.demoId });
      const bound = await tx
        .select({ slot: demoSlotBinding.slot })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.demoId, demoId));
      if (bound[0]?.slot !== slot) {
        throw new Error(`demo ${demoId} is bound to a different slot`);
      }
    });
  }

  /** The slot a demo holds, from its binding; undefined when none was recorded. */
  boundSlot(demoId: string): Promise<number | undefined> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ slot: demoSlotBinding.slot })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.demoId, demoId));
      return rows[0]?.slot;
    });
  }

  /**
   * A demo's slot binding with the time it was made: the slot it holds and
   * `boundAt`, which the lifecycle worker's clock check compares a match with.
   * Undefined when none was recorded. Read only.
   */
  boundBinding(demoId: string): Promise<{ slot: number; boundAt: Date } | undefined> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ slot: demoSlotBinding.slot, boundAt: demoSlotBinding.boundAt })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.demoId, demoId));
      const row = rows[0];
      return row === undefined ? undefined : { slot: row.slot, boundAt: row.boundAt };
    });
  }

  /** Every demo whose binding names this slot. Read only. */
  demosBoundToSlot(slot: number): Promise<string[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ demoId: demoSlotBinding.demoId })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.slot, slot));
      return rows.map((row) => row.demoId);
    });
  }

  /**
   * The slots a demo still holds, ascending: the binding of a demo in a
   * slot-holding state, or of a FAILED demo whose hostname is not retired (the
   * accounting `admit` uses). The binding of a PURGED demo, or of a FAILED demo
   * whose hostname is retired, is free. Read only.
   */
  boundSlots(): Promise<number[]> {
    return this.run((tx) => heldSlotBindings(tx));
  }

  /**
   * The FAILED demos whose hostname is not retired: each still holds its slot
   * until a reset of that slot answers free. Read only.
   */
  failedHoldings(): Promise<{ readonly demoId: string; readonly label: string }[]> {
    return this.run((tx) => failedHoldingRows(tx));
  }

  /** The demos that hold a slot, each with its slot, ascending by slot. Read only. */
  boundDemos(): Promise<{ demoId: string; slot: number }[]> {
    return this.run((tx) => heldDemoBindings(tx));
  }

  /**
   * The demos whose latest state is CLAIMED, oldest claim first. Read only: the
   * lifecycle worker provisions each one in its own step.
   */
  claimedDemoIds(): Promise<string[]> {
    return this.run((tx) => claimedDemoIdsOldestFirst(tx));
  }

  /**
   * The open requests still to be admitted, oldest first. Read only: the
   * lifecycle worker begins and admits each one in its own step.
   */
  unadmittedRequests(): Promise<UnadmittedRequest[]> {
    return this.run((tx) => unadmittedRequestsOldestFirst(tx));
  }

  /**
   * The demos whose extension the prospect asked for and the worker has not
   * granted yet, oldest request first. Read only: see `grantExtension`.
   */
  extensionRequestsToGrant(): Promise<string[]> {
    return this.run((tx) => demoIdsAwaitingExtensionOldestFirst(tx));
  }

  /**
   * Gives each free place to the longest-waiting request: moves the oldest
   * WAITING demos to CLAIMED, one per free place, under the same advisory
   * lock `admit` takes, so a place is never given twice and nobody waiting is
   * passed by a request made later. A place is free when fewer than `places`
   * (never more than `ADMITTED_DEMOS`) demos hold one, counting a FAILED demo
   * whose hostname is not yet retired. Returns the ids moved, oldest first.
   * The term is not issued here: it starts when the demo enters PROVISIONING.
   *
   * @throws ConcurrentTransitionError
   */
  async promoteWaiting(places: number = ADMITTED_DEMOS): Promise<string[]> {
    return this.run(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`);
      const holding =
        (await countDemosIn(tx, SLOT_HOLDING_STATES)) + (await countFailedHoldingSlot(tx));
      const free = Math.min(places, ADMITTED_DEMOS) - holding;
      if (free <= 0) return [];
      const promoted: string[] = [];
      for (const demoId of (await waitingDemoIdsOldestFirst(tx)).slice(0, free)) {
        const latest = await this.latestOrThrow(tx, demoId);
        assertTransitionAllowed({ state: latest.toState, origin: latest.fromState }, 'CLAIMED');
        await this.append(tx, latest, 'CLAIMED', carried(tx, latest), 0);
        promoted.push(demoId);
      }
      return promoted;
    });
  }

  /**
   * Deletes a demo's slot binding, and only once the demo is PURGED: the
   * database refuses the delete for any demo whose latest recorded event is not
   * PURGED, so the binding outlives the demo's slot in every other case.
   */
  async unbindSlot(demoId: string): Promise<void> {
    await this.run((tx) =>
      tx.delete(demoSlotBinding).where(
        and(
          eq(demoSlotBinding.demoId, demoId),
          exists(
            tx
              .select({ one: sql`1` })
              .from(demoStateEvent)
              .where(and(eq(demoStateEvent.demoId, demoId), eq(demoStateEvent.toState, 'PURGED')))
          )
        )
      )
    );
  }

  /** The demo's current state and term: its latest row; undefined when it was never begun. */
  currentState(demoId: string): Promise<DemoEventView | undefined> {
    return this.run((tx) => latestEvent(tx, demoId));
  }

  history(demoId: string): Promise<DemoEventView[]> {
    return this.run((tx) => eventsOf(tx, demoId));
  }

  hostname(demoId: string): Promise<string | null> {
    return this.run((tx) => hostnameOf(tx, demoId));
  }

  /** The prospect's request the demo runs under; undefined when there is none. */
  request(demoId: string): Promise<DemoRequestView | undefined> {
    return this.run((tx) => requestOf(tx, demoId));
  }

  /** Whether the demo's request holds a reserved test address. */
  private async isTestDemo(tx: Tx, demoId: string): Promise<boolean> {
    const request = await requestOf(tx, demoId);
    return request !== undefined && isReservedTestAddress(request.verifiedAddress);
  }

  private async latestOrThrow(tx: Tx, demoId: string): Promise<DemoEventView> {
    const latest = await latestEvent(tx, demoId);
    if (latest === undefined) throw new UnknownDemoError(demoId);
    return latest;
  }

  private async append(
    tx: Tx,
    latest: DemoEventView,
    to: DemoState,
    term: Term,
    extensionDays: number
  ): Promise<DemoEventView> {
    // A trial whose customer has asked to upgrade is not ended, reset or purged while the hold
    // stands. The check takes the demo's hold lock, so it cannot interleave with a hold being written.
    if (to === 'EXPIRING' || to === 'PURGED') {
      await lockDemoHold(tx, latest.demoId);
      if ((await openHoldId(tx, latest.demoId)) !== undefined) {
        throw new UpgradeHoldRefusedError('held');
      }
    }
    try {
      const [row] = await tx
        .insert(demoStateEventInsert)
        .values({
          demoId: latest.demoId,
          sequence: latest.sequence + 1,
          previousSequence: latest.sequence,
          fromState: latest.toState,
          toState: to,
          leaseIssuedAt: term.issuedAt,
          leaseEndsAt: term.endsAt,
          extensionDays,
        })
        .returning(getTableColumns(demoStateEvent));
      // A FAILED demo releases its address for a new request: the flag
      // is cleared in the same transaction as the event, and only then. So
      // does a PURGED demo whose address is a reserved test address, so a
      // repeated live test can ask again; any other address that was PURGED
      // needs the owner (the re-demo ruling).
      if (to === 'FAILED' || (to === 'PURGED' && (await this.isTestDemo(tx, latest.demoId)))) {
        await tx
          .update(demoRequest)
          .set({ claimOpen: false })
          .where(eq(demoRequest.demoId, latest.demoId));
      }
      return deriveEventView(row!);
    } catch (error) {
      if (readDatabaseError(error)?.code === UNIQUE_VIOLATION) {
        throw new ConcurrentTransitionError(latest.demoId);
      }
      throw error;
    }
  }
}

/**
 * Locks the demo's request row until the end of the caller's transaction, so a
 * concurrent write that takes the same lock waits. False when there is no such demo.
 */
async function lockDemo(tx: Tx, demoId: string): Promise<boolean> {
  const [locked] = await tx
    .select({ demoId: demoRequest.demoId })
    .from(demoRequest)
    .where(eq(demoRequest.demoId, demoId))
    .for('update');
  return locked !== undefined;
}

/** Takes the advisory lock shared with the move-approval trigger, so a claim and an approval of one demo run one after the other. */
async function lockDemoApprovals(tx: Tx, demoId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${demoId}::uuid::text, 0))`);
}

/** Whether the demo has any move approval, live or ended. The provisioner may read its demo_id. */
async function moveApprovalExists(tx: Tx, demoId: string): Promise<boolean> {
  const [row] = await tx
    .select({ demoId: moveApproval.demoId })
    .from(moveApproval)
    .where(eq(moveApproval.demoId, demoId));
  return row !== undefined;
}

/**
 * The demos whose latest row is PROVISIONING and was recorded more than
 * `staleAfterSeconds` ago by the database's clock; all of them, or only
 * `demoId` when given. Read inside the caller's transaction.
 */
async function staleProvisioningIds(
  tx: Tx,
  staleAfterSeconds: number,
  demoId?: string
): Promise<string[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
      recordedAt: demoStateEvent.recordedAt,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({ demoId: latest.demoId })
    .from(latest)
    .where(
      and(
        eq(latest.toState, 'PROVISIONING'),
        lt(latest.recordedAt, sql`now() - make_interval(secs => ${staleAfterSeconds})`),
        demoId === undefined ? undefined : eq(latest.demoId, demoId)
      )
    );
  return rows.map((row) => row.demoId);
}

/** A new term: starts at the database's clock and runs the seven days. */
function issuedNow(): Term {
  return {
    issuedAt: sql`now()`,
    endsAt: sql`now() + make_interval(hours => ${LEASE_DAYS * 24})`,
  };
}

/** The previous row's own values, read by the statement that inserts, so no precision is lost on the way. */
function carried(tx: Tx, latest: DemoEventView): Term {
  const previous = (column: PgColumn): SQL =>
    sql`(${tx
      .select({ value: column })
      .from(demoStateEvent)
      .where(
        and(eq(demoStateEvent.demoId, latest.demoId), eq(demoStateEvent.sequence, latest.sequence))
      )})`;
  return {
    issuedAt: previous(demoStateEvent.leaseIssuedAt),
    endsAt: previous(demoStateEvent.leaseEndsAt),
  };
}

export { ControllerFactStore, type ControllerFact } from '../controllerFactStore.js';
