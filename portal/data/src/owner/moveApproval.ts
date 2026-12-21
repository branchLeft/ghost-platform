import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db.js';
import { moveApproval } from '../schema.js';

/**
 * The portal's writes of portal.move_approval, the only table the owner login writes for a
 * demo's move. Three events, each one statement or one transaction:
 *
 *  - the owner approves a move: the live row for the request is inserted with its approval, the
 *    approval's time in whole seconds, and the portal's signature (null where signing is off).
 *    Any live row the request already has ends in the same transaction, so a fresh approval
 *    replaces an old one and the table's one-live rule holds.
 *  - a customer asks again: the consent is recorded on the live approval.
 *  - an approval ends: the live row moves to `ended`.
 *
 * Nothing here deletes or rewrites a row beyond those columns. A refused write throws, and the
 * caller must not show the approval as made.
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
  readonly demoName: string;
  /** The approval's time. Stored in whole seconds, UTC; sub-second parts are cut off. */
  readonly approvedAt: Date;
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
  // A repeated click on an approval already written: nothing ends and nothing is written again.
  const [same] = await tx
    .select({ approvalId: moveApproval.approvalId })
    .from(moveApproval)
    .where(eq(moveApproval.approvalId, input.approvalId));
  if (same !== undefined) return 0;
  const ended = await tx
    .update(moveApproval)
    .set({ state: 'ended' })
    .where(and(eq(moveApproval.requestId, input.requestId), eq(moveApproval.state, 'live')))
    .returning({ approvalId: moveApproval.approvalId });
  await tx.insert(moveApproval).values({
    approvalId: input.approvalId,
    requestId: input.requestId,
    tenantId: input.tenantId,
    demoName: input.demoName,
    state: 'live',
    approvedAt: wholeSeconds(input.approvedAt),
    signature: input.signature,
  });
  return ended.length;
}

/** Records the customer's consent on a live approval. Refuses one that is not live. */
export async function recordMoveConsentIn(tx: Tx, approvalId: string, at: Date): Promise<void> {
  const updated = await tx
    .update(moveApproval)
    .set({ consentRecordedAt: wholeSeconds(at) })
    .where(and(eq(moveApproval.approvalId, approvalId), eq(moveApproval.state, 'live')))
    .returning({ approvalId: moveApproval.approvalId });
  if (updated.length === 0) throw new MoveApprovalNotLiveError(approvalId);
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
