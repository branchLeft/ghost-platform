import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from './db.js';
import { termPassedSql } from './demoReads.js';
import { demoEndedMail } from './schema.js';

/**
 * How long after the reaper purges a trial the ended mail may still go out. A trial purged longer
 * ago than this is no longer announced: the mail says its site "is being deleted", which is false
 * once the deletion is past.
 */
export const PURGED_MAIL_WINDOW_DAYS = 30;

/** One trial the ended sweep may mail. Its address is the customer's, never a copy. */
export interface EndedCandidate {
  readonly demoId: string;
  /** The term end the customer was told ("Yours until"): the lease end of the last slot-holding state. */
  readonly endsAt: Date;
  readonly customerEmail: string;
  readonly noEndDate: boolean;
  readonly movingToPlan: boolean;
  readonly askedToEnd: boolean;
  /** Whether the term has passed by the database's clock, by the reaper's own rule (termPassedSql). */
  readonly termPassed: boolean;
}

interface CandidateRow {
  demo_id: string;
  ends_at: string | Date;
  customer_email: string;
  no_end_date: boolean;
  asked_to_end: boolean;
  moving_to_plan: boolean;
  term_passed: boolean;
}

/**
 * The trials the ended sweep may mail: every demo whose latest state is LIVE, EXTENDED or EXPIRING
 * with a term end, and every demo the reaper purged within PURGED_MAIL_WINDOW_DAYS, whose term end is
 * the lease end of its last slot-holding state (the sweep must still see a trial the reaper purged
 * before its pass). A demo with an open upgrade hold is left out: it is not ending for mail purposes.
 * `noEndDate` applies only when the last slot-holding state is LIVE or EXTENDED, as the reaper reads it.
 * `termPassed` is the reaper's own rule (`termPassedSql`), so the mail and the site agree on the day
 * a trial ends. A read in the caller's transaction; it writes nothing.
 */
export async function endedCandidates(tx: Tx): Promise<EndedCandidate[]> {
  const result = await tx.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (e.demo_id) e.demo_id, e.to_state, e.lease_ends_at, e.recorded_at
        FROM portal.demo_state_event AS e
       ORDER BY e.demo_id, e.sequence DESC
    ),
    last_slot AS (
      SELECT DISTINCT ON (e.demo_id) e.demo_id, e.to_state, e.lease_ends_at
        FROM portal.demo_state_event AS e
       WHERE e.to_state IN ('LIVE', 'EXTENDED', 'EXPIRING') AND e.lease_ends_at IS NOT NULL
       ORDER BY e.demo_id, e.sequence DESC
    ),
    source AS (
      SELECT l.demo_id, l.to_state AS state, l.lease_ends_at
        FROM latest AS l
       WHERE l.to_state IN ('LIVE', 'EXTENDED', 'EXPIRING') AND l.lease_ends_at IS NOT NULL
      UNION ALL
      SELECT s.demo_id, s.to_state AS state, s.lease_ends_at
        FROM latest AS l
        JOIN last_slot AS s ON s.demo_id = l.demo_id
       WHERE l.to_state = 'PURGED' AND l.recorded_at >= now() - make_interval(days => ${PURGED_MAIL_WINDOW_DAYS})
    )
    SELECT x.demo_id,
           x.lease_ends_at AS ends_at,
           r.verified_address AS customer_email,
           (o.demo_id IS NOT NULL AND x.state IN ('LIVE', 'EXTENDED')) AS no_end_date,
           (q.demo_id IS NOT NULL) AS asked_to_end,
           EXISTS (SELECT 1 FROM portal.move_approval AS m
                    WHERE m.demo_id = x.demo_id AND m.state = 'live') AS moving_to_plan,
           ${termPassedSql(sql.raw('x.lease_ends_at'), sql.raw('x.state'))} AS term_passed
      FROM source AS x
      JOIN portal.demo_request AS r ON r.demo_id = x.demo_id
      LEFT JOIN portal.demo_end_request AS q ON q.demo_id = x.demo_id
      LEFT JOIN portal.demo_open_term AS o ON o.demo_id = x.demo_id
     WHERE NOT EXISTS (
       SELECT 1 FROM portal.demo_upgrade_hold AS h
        WHERE h.demo_id = x.demo_id AND h.kind = 'held'
          AND NOT EXISTS (SELECT 1 FROM portal.demo_upgrade_hold AS r
                           WHERE r.hold_id = h.hold_id AND r.kind = 'released'))
  `);
  // Raw SQL returns timestamps as text, so the term end is read back as a Date here.
  return (result.rows as unknown as CandidateRow[]).map((row) => ({
    demoId: row.demo_id,
    endsAt: new Date(row.ends_at),
    customerEmail: row.customer_email,
    noEndDate: row.no_end_date,
    movingToPlan: row.moving_to_plan,
    askedToEnd: row.asked_to_end,
    termPassed: row.term_passed,
  }));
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
