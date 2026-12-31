import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Tx } from './db.js';
import { termPassedSql } from './demoReads.js';
import {
  demoEndRequest,
  demoEndedMail,
  demoOpenTerm,
  demoRequest,
  demoStateEvent,
} from './schema.js';

/** One trial the ended sweep may mail. Its address is the customer's, never a copy. */
export interface EndedCandidate {
  readonly demoId: string;
  readonly endsAt: Date;
  /** The term has passed by the database's clock, decided by `termPassedSql`: the same rule the reaper and the reads use. */
  readonly termPassed: boolean;
  readonly customerEmail: string;
  readonly noEndDate: boolean;
  readonly movingToPlan: boolean;
  readonly askedToEnd: boolean;
}

/**
 * The LIVE, EXTENDED and EXPIRING demos with a term end, customer address and the flags the sweep
 * reads. `termPassed` is decided here, by the database's clock, with the same expression the reaper
 * uses: a LIVE or EXTENDED term runs to the end of its London day. A read in the caller's
 * transaction; it writes nothing.
 */
export async function endedCandidates(tx: Tx): Promise<EndedCandidate[]> {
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
    .select({
      demoId: latest.demoId,
      leaseEndsAt: latest.leaseEndsAt,
      termPassed: sql<boolean>`${termPassedSql(latest.leaseEndsAt, latest.toState)}`,
      customerEmail: demoRequest.verifiedAddress,
      noEndDate: sql<boolean>`${demoOpenTerm.demoId} IS NOT NULL`,
      askedToEnd: sql<boolean>`${demoEndRequest.demoId} IS NOT NULL`,
      movingToPlan: sql<boolean>`EXISTS (SELECT 1 FROM portal.move_approval m WHERE m.demo_id = ${latest.demoId} AND m.state = 'live')`,
    })
    .from(latest)
    .innerJoin(demoRequest, eq(demoRequest.demoId, latest.demoId))
    .leftJoin(demoEndRequest, eq(demoEndRequest.demoId, latest.demoId))
    .leftJoin(demoOpenTerm, eq(demoOpenTerm.demoId, latest.demoId))
    .where(
      and(inArray(latest.toState, ['LIVE', 'EXTENDED', 'EXPIRING']), isNotNull(latest.leaseEndsAt))
    );
  const out: EndedCandidate[] = [];
  for (const row of rows) {
    if (row.leaseEndsAt === null) continue;
    out.push({
      demoId: row.demoId,
      endsAt: row.leaseEndsAt,
      termPassed: row.termPassed === true,
      customerEmail: row.customerEmail,
      noEndDate: row.noEndDate,
      movingToPlan: row.movingToPlan,
      askedToEnd: row.askedToEnd,
    });
  }
  return out;
}

/** Records the ended mail for this demo and end date. False when one is already recorded. */
export async function claimEndedMail(tx: Tx, demoId: string, endsAt: Date): Promise<boolean> {
  const rows = await tx
    .insert(demoEndedMail)
    .values({ demoId, endsAt })
    .onConflictDoNothing()
    .returning({ demoId: demoEndedMail.demoId });
  return rows.length === 1;
}

/** Undoes a claim after a failed send, so the next pass retries it. */
export async function releaseEndedMail(tx: Tx, demoId: string, endsAt: Date): Promise<void> {
  await tx
    .delete(demoEndedMail)
    .where(and(eq(demoEndedMail.demoId, demoId), eq(demoEndedMail.endsAt, endsAt)));
}
