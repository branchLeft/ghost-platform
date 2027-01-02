import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  not,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { Tx } from './db.js';
import {
  deriveEventView,
  type DemoEventView,
  type DemoState,
  type DemoSummary,
  type HostnameView,
  SLOT_HOLDING_STATES,
} from './demoLifecycle.js';
import { deriveRequestView, type DemoRequestView } from './demoRequest.js';
import {
  demoEndRequest,
  demoExtensionRequest,
  demoOpenTerm,
  demoRequest,
  demoSlotBinding,
  demoStateEvent,
  demoStopRequest,
  hostnameRegister,
  hostnameRetirement,
} from './schema.js';

/** The demo's latest row: its current state and term; undefined when it was never begun. */
export async function latestEvent(tx: Tx, demoId: string): Promise<DemoEventView | undefined> {
  const [row] = await tx
    .select()
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId))
    .orderBy(desc(demoStateEvent.sequence))
    .limit(1);
  return row === undefined ? undefined : deriveEventView(row);
}

/** Every transition of one demo, oldest first. */
export async function eventsOf(tx: Tx, demoId: string): Promise<DemoEventView[]> {
  const rows = await tx
    .select()
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId))
    .orderBy(asc(demoStateEvent.sequence));
  return rows.map(deriveEventView);
}

/** The label allocated to a demo; null before it has one. */
export async function hostnameOf(tx: Tx, demoId: string): Promise<string | null> {
  const [row] = await tx
    .select({ label: hostnameRegister.label })
    .from(hostnameRegister)
    .where(eq(hostnameRegister.demoId, demoId));
  return row?.label ?? null;
}

/** Every demo with its current state, term and hostname, ordered by demo id. */
export async function listDemos(tx: Tx): Promise<DemoSummary[]> {
  const latest = await tx
    .selectDistinctOn([demoStateEvent.demoId])
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence));
  const labels = new Map(
    (await tx.select().from(hostnameRegister)).map((row) => [row.demoId, row.label])
  );
  return latest.map((row) => ({
    demoId: row.demoId,
    state: row.toState as DemoState,
    leaseIssuedAt: row.leaseIssuedAt,
    leaseEndsAt: row.leaseEndsAt,
    hostname: labels.get(row.demoId) ?? null,
  }));
}

/** Every label ever allocated, oldest first, with its retirement when it has one. */
export async function listHostnames(tx: Tx): Promise<HostnameView[]> {
  const rows = await tx
    .select({ register: hostnameRegister, retiredAt: hostnameRetirement.retiredAt })
    .from(hostnameRegister)
    .leftJoin(hostnameRetirement, eq(hostnameRetirement.label, hostnameRegister.label))
    .orderBy(asc(hostnameRegister.allocatedAt), asc(hostnameRegister.label));
  return rows.map((row) => ({
    label: row.register.label,
    demoId: row.register.demoId,
    allocatedAt: row.register.allocatedAt,
    retiredAt: row.retiredAt,
  }));
}

/** One request by its demo id; undefined when there is none. */
export async function requestOf(tx: Tx, demoId: string): Promise<DemoRequestView | undefined> {
  const [row] = await tx.select().from(demoRequest).where(eq(demoRequest.demoId, demoId));
  return row === undefined ? undefined : deriveRequestView(row);
}

/** Every request, oldest first. */
export async function listRequests(tx: Tx): Promise<DemoRequestView[]> {
  const rows = await tx
    .select()
    .from(demoRequest)
    .orderBy(asc(demoRequest.submittedAt), asc(demoRequest.demoId));
  return rows.map(deriveRequestView);
}

/** An open request the lifecycle has not admitted yet; `begun` when it is already at VERIFIED. */
export interface UnadmittedRequest {
  readonly demoId: string;
  readonly begun: boolean;
}

/**
 * The open requests with no state event, or whose latest state is VERIFIED,
 * oldest submission first.
 */
export async function unadmittedRequestsOldestFirst(tx: Tx): Promise<UnadmittedRequest[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({ demoId: demoRequest.demoId, toState: latest.toState })
    .from(demoRequest)
    .leftJoin(latest, eq(latest.demoId, demoRequest.demoId))
    .where(
      and(
        eq(demoRequest.claimOpen, true),
        or(isNull(latest.demoId), eq(latest.toState, 'VERIFIED'))
      )
    )
    .orderBy(asc(demoRequest.submittedAt), asc(demoRequest.demoId));
  return rows.map((row) => ({ demoId: row.demoId, begun: row.toState !== null }));
}

/**
 * The demos whose prospect asked for an extension that the lifecycle worker
 * has not granted yet, oldest request first. A demo is listed only while its
 * latest state is LIVE or EXPIRING (the states an extension may start from),
 * it holds no extension already, and its prospect has not asked to end it.
 * Read only: the worker grants each one in its own step, through
 * `grantExtension`, which applies the same rules again.
 */
export async function demoIdsAwaitingExtensionOldestFirst(tx: Tx): Promise<string[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const extended = tx
    .select({ demoId: demoStateEvent.demoId })
    .from(demoStateEvent)
    .where(gt(demoStateEvent.extensionDays, 0));
  const ended = tx.select({ demoId: demoEndRequest.demoId }).from(demoEndRequest);
  const rows = await tx
    .select({ demoId: demoExtensionRequest.demoId })
    .from(demoExtensionRequest)
    .innerJoin(demoRequest, eq(demoRequest.demoId, demoExtensionRequest.demoId))
    .innerJoin(latest, eq(latest.demoId, demoExtensionRequest.demoId))
    .where(
      and(
        inArray(latest.toState, ['LIVE', 'EXPIRING']),
        notInArray(demoExtensionRequest.demoId, extended),
        notInArray(demoExtensionRequest.demoId, ended)
      )
    )
    .orderBy(asc(demoRequest.submittedAt), asc(demoExtensionRequest.demoId));
  return rows.map((row) => row.demoId);
}

/**
 * How many demos are in any of `states` right now: each demo counts once, by
 * its latest row. Read inside the caller's transaction, so a count taken under
 * a lock is the count the lock protects.
 */
export async function countDemosIn(tx: Tx, states: readonly DemoState[]): Promise<number> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], { toState: demoStateEvent.toState })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const [row] = await tx
    .select({ total: count() })
    .from(latest)
    .where(inArray(latest.toState, [...states]));
  return row?.total ?? 0;
}

/**
 * How many demos are FAILED but still hold a slot: those whose hostname is
 * registered and not retired. The lifecycle worker retires a failed demo's
 * hostname only once its slot is free, and leaves it unretired when the slot
 * could not be reset (or its state is unknown), so an unretired hostname is the
 * record that the slot is not free. A demo that failed before it had a hostname
 * never held one. Read inside the caller's transaction, like `countDemosIn`.
 */
export async function failedHoldingRows(
  tx: Tx
): Promise<{ readonly demoId: string; readonly label: string }[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  return tx
    .select({ demoId: latest.demoId, label: hostnameRegister.label })
    .from(latest)
    .innerJoin(hostnameRegister, eq(hostnameRegister.demoId, latest.demoId))
    .leftJoin(hostnameRetirement, eq(hostnameRetirement.label, hostnameRegister.label))
    .where(and(eq(latest.toState, 'FAILED'), isNull(hostnameRetirement.label)));
}

export async function countFailedHoldingSlot(tx: Tx): Promise<number> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const [row] = await tx
    .select({ total: count() })
    .from(latest)
    .innerJoin(hostnameRegister, eq(hostnameRegister.demoId, latest.demoId))
    .leftJoin(hostnameRetirement, eq(hostnameRetirement.label, hostnameRegister.label))
    .where(and(eq(latest.toState, 'FAILED'), isNull(hostnameRetirement.label)));
  return row?.total ?? 0;
}

/** A demo whose term has passed while it still holds a slot. */
export interface ExpiredTermRow {
  readonly demoId: string;
  readonly state: DemoState;
}

/**
 * Whether a slot-holding demo's term has passed, by the database's clock now.
 * A LIVE or EXTENDED term runs to the end of its last day in Europe/London, so
 * a trial whose email says "Yours until: DATE" keeps its site until that day
 * ends. An EXPIRING demo is due as soon as `lease_ends_at` has passed, so a
 * trial its customer ended goes at once. One expression, used by both reads.
 */
export function termPassedSql(leaseEndsAt: SQLWrapper, toState: SQLWrapper): SQL {
  return sql`(CASE WHEN ${toState} = 'EXPIRING' THEN ${leaseEndsAt} <= now() ELSE (date_trunc('day', ${leaseEndsAt} AT TIME ZONE 'Europe/London') + interval '1 day') AT TIME ZONE 'Europe/London' <= now() END)`;
}

/**
 * The demos in LIVE, EXTENDED or EXPIRING whose term has passed (see
 * `termPassedSql`), read in the caller's transaction. A LIVE or EXTENDED demo
 * the owner gave no end date (`demoOpenTerm`) is left out; an EXPIRING one is
 * not, since what made it EXPIRING was already decided (its customer's own end). The term end is the
 * latest event's `lease_ends_at`, which the database's CHECK keeps set for
 * every slot-holding state.
 */
export async function expiredTermRows(tx: Tx): Promise<ExpiredTermRow[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
      leaseEndsAt: demoStateEvent.leaseEndsAt,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({ demoId: latest.demoId, toState: latest.toState })
    .from(latest)
    .leftJoin(demoOpenTerm, eq(demoOpenTerm.demoId, latest.demoId))
    .where(
      and(
        inArray(latest.toState, ['LIVE', 'EXTENDED', 'EXPIRING']),
        termPassedSql(latest.leaseEndsAt, latest.toState),
        or(eq(latest.toState, 'EXPIRING'), isNull(demoOpenTerm.demoId))
      )
    );
  return rows.map((row) => ({ demoId: row.demoId, state: row.toState as DemoState }));
}

/**
 * The demo's latest row, when that row is in a slot-holding state (LIVE,
 * EXTENDED or EXPIRING) and its term has passed (see `termPassedSql`);
 * undefined otherwise, and for a LIVE or EXTENDED demo with no end date. Read in the caller's transaction, so a write that
 * follows it in the same transaction decides on the row it read.
 */
export async function dueSlotHolder(tx: Tx, demoId: string): Promise<DemoEventView | undefined> {
  const [row] = await tx
    .select({
      ...getTableColumns(demoStateEvent),
      due: sql<boolean>`${termPassedSql(demoStateEvent.leaseEndsAt, demoStateEvent.toState)}`,
    })
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId))
    .orderBy(desc(demoStateEvent.sequence))
    .limit(1);
  if (row === undefined || row.due !== true) return undefined;
  if (!['LIVE', 'EXTENDED', 'EXPIRING'].includes(row.toState)) return undefined;
  if (row.toState !== 'EXPIRING' && (await openTermExists(tx, demoId))) return undefined;
  const { due: _due, ...event } = row;
  return deriveEventView(event);
}

/**
 * The demos a prospect has asked to end that still hold a slot they can give up
 * early: the latest row is LIVE or EXTENDED. Oldest request first, so the
 * worker takes them in the order they were asked for. Read in the caller's
 * transaction.
 */
export async function endRequestedDemoIds(tx: Tx): Promise<string[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({ demoId: latest.demoId })
    .from(latest)
    .innerJoin(demoEndRequest, eq(demoEndRequest.demoId, latest.demoId))
    .where(inArray(latest.toState, ['LIVE', 'EXTENDED']))
    .orderBy(asc(demoEndRequest.requestedAt), asc(latest.demoId));
  return rows.map((row) => row.demoId);
}

/**
 * The demos the owner has put on record to stop whose latest row is not KILLED,
 * oldest stop first. Read in the caller's transaction.
 */
export async function stopRequestedDemoIds(tx: Tx): Promise<string[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({ demoId: latest.demoId })
    .from(latest)
    .innerJoin(demoStopRequest, eq(demoStopRequest.demoId, latest.demoId))
    .where(not(eq(latest.toState, 'KILLED')))
    .orderBy(asc(demoStopRequest.requestedAt), asc(latest.demoId));
  return rows.map((row) => row.demoId);
}

/** Whether the owner has given this demo no end date. */
export async function openTermExists(tx: Tx, demoId: string): Promise<boolean> {
  const [row] = await tx
    .select({ demoId: demoOpenTerm.demoId })
    .from(demoOpenTerm)
    .where(eq(demoOpenTerm.demoId, demoId));
  return row !== undefined;
}

/** Whether the owner has put this demo on record to stop. */
export async function stopRequestExists(tx: Tx, demoId: string): Promise<boolean> {
  const [row] = await tx
    .select({ demoId: demoStopRequest.demoId })
    .from(demoStopRequest)
    .where(eq(demoStopRequest.demoId, demoId));
  return row !== undefined;
}

/** Whether the prospect has asked to end this demo. */
export async function endRequestExists(tx: Tx, demoId: string): Promise<boolean> {
  const [row] = await tx
    .select({ demoId: demoEndRequest.demoId })
    .from(demoEndRequest)
    .where(eq(demoEndRequest.demoId, demoId));
  return row !== undefined;
}

/**
 * The demos whose latest row is CLAIMED, oldest claim first (by the claiming
 * row's recorded time, then the demo id), so the worker takes them in the
 * order they were claimed. Read in the caller's transaction.
 */
export async function claimedDemoIdsOldestFirst(tx: Tx): Promise<string[]> {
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
    .where(eq(latest.toState, 'CLAIMED'))
    .orderBy(asc(latest.recordedAt), asc(latest.demoId));
  return rows.map((row) => row.demoId);
}

/**
 * The demos on the waiting list, longest-waiting first: the order their
 * `WAITING` event was recorded. Read only, inside the caller's transaction.
 */
export async function waitingDemoIdsOldestFirst(tx: Tx): Promise<string[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const waiting = tx
    .select({ demoId: demoStateEvent.demoId, recordedAt: demoStateEvent.recordedAt })
    .from(demoStateEvent)
    .where(eq(demoStateEvent.toState, 'WAITING'))
    .as('entered');
  const rows = await tx
    .select({ demoId: latest.demoId })
    .from(latest)
    .innerJoin(waiting, eq(waiting.demoId, latest.demoId))
    .where(eq(latest.toState, 'WAITING'))
    .orderBy(asc(waiting.recordedAt), asc(latest.demoId));
  return rows.map((row) => row.demoId);
}

/**
 * The slots a demo still holds, ascending, by the accounting `admit` uses for
 * the slots it offers: the binding of a demo whose latest state holds a slot
 * (`SLOT_HOLDING_STATES`), or of one that is FAILED with its hostname still
 * unretired (the worker retires it only once the slot is freed). The binding of
 * a PURGED demo, or of a FAILED demo whose hostname is retired, is free: a
 * binding is only ever deleted at PURGED, so the row alone does not say. Read in
 * the caller's transaction.
 */
export async function heldSlotBindings(tx: Tx): Promise<number[]> {
  return (await heldDemoBindings(tx)).map((row) => row.slot);
}

/**
 * The same accounting as `heldSlotBindings`, with each held slot's demo beside it, ascending by
 * slot. The lifecycle worker writes this into the file the promotion controller reads.
 */
export async function heldDemoBindings(tx: Tx): Promise<{ demoId: string; slot: number }[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const holding = inArray(latest.toState, [...SLOT_HOLDING_STATES]);
  const failedStillHolding = and(
    eq(latest.toState, 'FAILED'),
    isNotNull(hostnameRegister.label),
    isNull(hostnameRetirement.retiredAt)
  );
  const rows = await tx
    .select({ demoId: demoSlotBinding.demoId, slot: demoSlotBinding.slot })
    .from(demoSlotBinding)
    .innerJoin(latest, eq(latest.demoId, demoSlotBinding.demoId))
    .leftJoin(hostnameRegister, eq(hostnameRegister.demoId, demoSlotBinding.demoId))
    .leftJoin(hostnameRetirement, eq(hostnameRetirement.label, hostnameRegister.label))
    .where(or(holding, failedStillHolding))
    .orderBy(asc(demoSlotBinding.slot));
  return rows;
}
