import { asc, eq, sql } from 'drizzle-orm';
import { uuid, text } from 'drizzle-orm/pg-core';
import type { Tx } from './db.js';
import { demoUpgradeHold, portal } from './schema.js';

// The tenant role holds INSERT by column on the six columns it writes, and none on
// `recorded_at`, which the database sets. The ORM writes the column's DEFAULT for any
// column an insert leaves out, so a full-table insert names `recorded_at` and is refused
// (42501). The tenant's writes go through this shape, which carries the granted columns only.
export const demoUpgradeHoldInsert = portal.table('demo_upgrade_hold', {
  holdEventId: uuid('hold_event_id').primaryKey().defaultRandom(),
  holdId: uuid('hold_id').notNull(),
  demoId: uuid('demo_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind').notNull(),
  reason: text('reason'),
});

/**
 * Why a demo cannot be held or may not expire. `held`: a hold is open, so the
 * sweep leaves the demo alone. `too-late`: the demo has begun to expire or is
 * gone, so a customer's request is refused. `not-a-trial`: the tenant's
 * register does not name this demo.
 */
export type UpgradeHoldRefusal =
  'held' | 'too-late' | 'not-a-trial' | 'no-open-hold' | 'erasure-open';

export class UpgradeHoldRefusedError extends Error {
  readonly refusal: UpgradeHoldRefusal;

  constructor(refusal: UpgradeHoldRefusal) {
    super(`upgrade hold refused: ${refusal}`);
    this.name = 'UpgradeHoldRefusedError';
    this.refusal = refusal;
  }
}

/**
 * The reasons a hold ends. Only these are named in the table; a reason added later
 * (a refusal, a withdrawal) is a new name here and in the table's check, so nothing
 * ends a hold by default. `controller-not-recorded` is written by the customer's own
 * login when the API definitely did not record the request; `promotion-recorded` by
 * the trigger on the controller's PROMOTED mark.
 */
export const RELEASE_REASONS = [
  'controller-not-recorded',
  'promotion-recorded',
  'erasure-requested',
] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/**
 * The advisory lock of one demo's hold. The customer's hold, its database trigger and
 * the sweep's transition to EXPIRING or PURGED all take this lock, so the check and the
 * write of each cannot interleave with the other. The key is the same text in SQL
 * (migration 0040) and here: change one, change both.
 */
export async function lockDemoHold(tx: Tx, demoId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'portal.demo_hold:' + demoId}, 0))`
  );
}

/**
 * The id of the demo's open hold, undefined when none is open. A hold is open while
 * its `held` row has no `released` row. Read in the caller's transaction, after
 * `lockDemoHold`.
 */
export async function openHoldId(tx: Tx, demoId: string): Promise<string | undefined> {
  const rows = await tx
    .select({ holdId: demoUpgradeHold.holdId, kind: demoUpgradeHold.kind })
    .from(demoUpgradeHold)
    .where(eq(demoUpgradeHold.demoId, demoId));
  const closed = new Set(rows.filter((r) => r.kind === 'released').map((r) => r.holdId));
  return rows.find((r) => r.kind === 'held' && !closed.has(r.holdId))?.holdId;
}

/**
 * The tenant's open holds, read in the caller's transaction. One per demo at most, so the
 * list is empty or has one row.
 */
export async function openHoldsOfTenant(
  tx: Tx,
  tenantId: string
): Promise<{ holdId: string; demoId: string }[]> {
  const rows = await tx
    .select({
      holdId: demoUpgradeHold.holdId,
      demoId: demoUpgradeHold.demoId,
      kind: demoUpgradeHold.kind,
    })
    .from(demoUpgradeHold)
    .where(eq(demoUpgradeHold.tenantId, tenantId))
    // One fixed order, the one the promotion's release uses (migration 0040): two holds are
    // released by id, so two transactions that release them cannot wait on each other.
    .orderBy(asc(demoUpgradeHold.holdId));
  const closed = new Set(rows.filter((r) => r.kind === 'released').map((r) => r.holdId));
  return rows
    .filter((r) => r.kind === 'held' && !closed.has(r.holdId))
    .map((r) => ({ holdId: r.holdId, demoId: r.demoId }));
}

/**
 * Ends an open hold with a named reason, in the caller's transaction. The table's own
 * checks refuse a reason that is not named, or a release that does not fit its held row.
 */
export async function endHold(
  tx: Tx,
  held: { holdId: string; demoId: string },
  tenantId: string,
  reason: Exclude<ReleaseReason, 'promotion-recorded'>
): Promise<void> {
  // A second release of the same hold is left as it is: the table's one-release index
  // makes it a conflict, which DO NOTHING skips without aborting the transaction.
  await tx
    .insert(demoUpgradeHoldInsert)
    .values({
      holdId: held.holdId,
      demoId: held.demoId,
      tenantId,
      kind: 'released',
      reason,
    })
    .onConflictDoNothing();
}

/**
 * The refusal the database raised for a hold write, found in the error or its causes by
 * the message the migration's trigger sets. Undefined for any other error, which the
 * caller must rethrow unchanged.
 */
export function refusalOf(error: unknown): UpgradeHoldRefusedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string') {
      if (message.includes('too-late')) return new UpgradeHoldRefusedError('too-late');
      if (message.includes('not-a-trial')) return new UpgradeHoldRefusedError('not-a-trial');
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
