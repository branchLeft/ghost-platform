import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Tx } from './db.js';
import { hostnameOf } from './demoReads.js';
import {
  demoEndRequest,
  demoOpenTerm,
  demoReminder,
  demoRequest,
  demoStateEvent,
} from './schema.js';

/** One LIVE or EXTENDED trial the reminder sweep may remind of. Its address is the customer's, never a copy. */
export interface ReminderCandidate {
  readonly demoId: string;
  readonly state: 'LIVE' | 'EXTENDED';
  readonly endsAt: Date;
  readonly issuedAt: Date;
  readonly hostname: string | null;
  readonly customerEmail: string;
  readonly askedToEnd: boolean;
  readonly noEndDate: boolean;
  readonly movingToPlan: boolean;
}

/**
 * The LIVE and EXTENDED demos with their term end, customer address and the flags the sweep
 * reads. A read in the caller's transaction; it writes nothing.
 */
export async function reminderCandidates(tx: Tx): Promise<ReminderCandidate[]> {
  const latest = tx
    .selectDistinctOn([demoStateEvent.demoId], {
      demoId: demoStateEvent.demoId,
      toState: demoStateEvent.toState,
      leaseIssuedAt: demoStateEvent.leaseIssuedAt,
      leaseEndsAt: demoStateEvent.leaseEndsAt,
    })
    .from(demoStateEvent)
    .orderBy(asc(demoStateEvent.demoId), desc(demoStateEvent.sequence))
    .as('latest');
  const rows = await tx
    .select({
      demoId: latest.demoId,
      toState: latest.toState,
      leaseIssuedAt: latest.leaseIssuedAt,
      leaseEndsAt: latest.leaseEndsAt,
      customerEmail: demoRequest.verifiedAddress,
      askedToEnd: sql<boolean>`${demoEndRequest.demoId} IS NOT NULL`,
      noEndDate: sql<boolean>`${demoOpenTerm.demoId} IS NOT NULL`,
      movingToPlan: sql<boolean>`EXISTS (SELECT 1 FROM portal.move_approval m WHERE m.demo_id = ${latest.demoId} AND m.state = 'live')`,
    })
    .from(latest)
    .innerJoin(demoRequest, eq(demoRequest.demoId, latest.demoId))
    .leftJoin(demoEndRequest, eq(demoEndRequest.demoId, latest.demoId))
    .leftJoin(demoOpenTerm, eq(demoOpenTerm.demoId, latest.demoId))
    .where(
      and(inArray(latest.toState, ['LIVE', 'EXTENDED']), isNotNull(latest.leaseEndsAt))
    );
  const out: ReminderCandidate[] = [];
  for (const row of rows) {
    if (row.leaseEndsAt === null || row.leaseIssuedAt === null) continue;
    out.push({
      demoId: row.demoId,
      state: row.toState === 'EXTENDED' ? 'EXTENDED' : 'LIVE',
      endsAt: row.leaseEndsAt,
      issuedAt: row.leaseIssuedAt,
      hostname: await hostnameOf(tx, row.demoId),
      customerEmail: row.customerEmail,
      askedToEnd: row.askedToEnd,
      noEndDate: row.noEndDate,
      movingToPlan: row.movingToPlan,
    });
  }
  return out;
}

/** Records one reminder for this demo and end date. False when one is already recorded. */
export async function claimReminder(tx: Tx, demoId: string, endsAt: Date): Promise<boolean> {
  const rows = await tx
    .insert(demoReminder)
    .values({ demoId, endsAt })
    .onConflictDoNothing()
    .returning({ demoId: demoReminder.demoId });
  return rows.length === 1;
}

/** Undoes a claim after a failed send, so the next pass retries it. */
export async function releaseReminder(tx: Tx, demoId: string, endsAt: Date): Promise<void> {
  await tx
    .delete(demoReminder)
    .where(and(eq(demoReminder.demoId, demoId), eq(demoReminder.endsAt, endsAt)));
}
