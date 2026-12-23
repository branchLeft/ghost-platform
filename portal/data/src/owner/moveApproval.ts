import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.js';
import { moveApproval, tenantErasureRequest } from '../schema.js';
import { UpgradeHoldRefusedError, lockDemoHold } from '../upgradeHold.js';

/**
 * The portal's writes of portal.move_approval, the only table the owner login writes for a
 * demo's move. Three events, each one statement or one transaction:
 *
 *  - the owner approves a move: the live row for the request is inserted with its demo, the
 *    customer's consent (id, time, wording version), the approval's time and expiry in whole
 *    seconds, and the portal's signature (null where signing is off). Any live row the request
 *    already has ends in the same transaction, so a fresh approval replaces an old one and the
 *    table's one-live rule holds.
 *  - an approval ends: the live row moves to `ended`.
 *
 * Migration 0032 forbids any other change: a row is never rewritten, and the consent is written
 * with the approval, never after it. A refused write throws, and the caller must not show the
 * approval as made.
 */

/** Raised when a consent or an end names an approval that is not live: it changes nothing. */
export class MoveApprovalNotLiveError extends Error {
  constructor(readonly approvalId: string) {
    super(`move approval ${approvalId} is not live`);
    this.name = 'MoveApprovalNotLiveError';
  }
}

export interface MoveApprovalInput {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  /** The customer's consent to the exact words: its id, when it was recorded, the words' version. */
  readonly consentId: string;
  readonly consentRecordedAt: Date;
  readonly consentWordingVersion: string;
  /** The approval's time. Stored in whole seconds, UTC; sub-second parts are cut off. */
  readonly approvedAt: Date;
  /** The approval's expiry, at most 24 hours after `approvedAt`. Stored in whole seconds. */
  readonly expiresAt: Date;
  /** The portal's SSHSIG text over the approval's signed fields, or null where signing is off. */
  readonly signature: string | null;
}

/** A Date cut to whole seconds, the form the table stores and the signature's expiry uses. */
export function wholeSeconds(at: Date): Date {
  return new Date(Math.floor(at.getTime() / 1000) * 1000);
}

/**
 * Ends the request's live approval, if any, and inserts the new one, in the caller's
 * transaction. Returns the number of live rows ended (0 or 1).
 */
export async function recordMoveApprovalIn(tx: Tx, input: MoveApprovalInput): Promise<number> {
  // The demo's lock first, as holds and erasures take it: a caller that has locked a tenant's register
  // row already must not wait for it the other way round. Reentrant within the caller's transaction.
  await lockDemoHold(tx, input.demoId);
  // A repeated click on an approval already written: nothing ends and nothing is written again.
  const [same] = await tx
    .select({ approvalId: moveApproval.approvalId })
    .from(moveApproval)
    .where(eq(moveApproval.approvalId, input.approvalId));
  if (same !== undefined) return 0;
  // Rule of 0040 (M2), issue #6006: "a trial whose customer has asked for erasure is no longer kept for
  // an upgrade". Read here, under the demo's lock and in this transaction, after the check the API was
  // asked on: a request made in between is refused, and nothing is recorded.
  const [erasing] = await tx
    .select({ tenantId: tenantErasureRequest.tenantId })
    .from(tenantErasureRequest)
    .where(
      and(
        eq(tenantErasureRequest.tenantId, input.tenantId),
        eq(tenantErasureRequest.status, 'requested')
      )
    );
  if (erasing !== undefined) throw new UpgradeHoldRefusedError('erasure-open');
  // The open hold on a trial is decided before the provisioning API is asked (the readiness rules
  // name `no-open-hold`). By now the API has approved the move, so it is recorded here, never refused.
  const ended = await tx
    .update(moveApproval)
    .set({ state: 'ended' })
    .where(and(eq(moveApproval.requestId, input.requestId), eq(moveApproval.state, 'live')))
    .returning({ approvalId: moveApproval.approvalId });
  await tx.insert(moveApproval).values({
    approvalId: input.approvalId,
    requestId: input.requestId,
    tenantId: input.tenantId,
    demoId: input.demoId,
    consentId: input.consentId,
    consentRecordedAt: wholeSeconds(input.consentRecordedAt),
    consentWordingVersion: input.consentWordingVersion,
    state: 'live',
    approvedAt: wholeSeconds(input.approvedAt),
    expiresAt: wholeSeconds(input.expiresAt),
    signature: input.signature,
  });
  return ended.length;
}

/** Ends a live approval. Refuses one that is not live, so the caller learns it changed nothing. */
export async function endMoveApprovalIn(tx: Tx, approvalId: string): Promise<void> {
  const updated = await tx
    .update(moveApproval)
    .set({ state: 'ended' })
    .where(and(eq(moveApproval.approvalId, approvalId), eq(moveApproval.state, 'live')))
    .returning({ approvalId: moveApproval.approvalId });
  if (updated.length === 0) throw new MoveApprovalNotLiveError(approvalId);
}
