import { eq } from 'drizzle-orm';
import { FOREIGN_KEY_VIOLATION, readDatabaseError } from './databaseError.js';
import type { Tx } from './db.js';
import { approvalInsert } from './owner/insertShapes.js';
import {
  ALL_APPROVAL_SCOPES,
  ApprovalConflictError,
  InvalidApprovalError,
  type ApprovalScope,
  type RecordedApproval,
} from './approvals.js';
import { approval } from './schema.js';
import { TenantNotRegisteredError } from './tenant/session.js';

/**
 * The one write of the approval ledger: `OwnerDb.approveAndPlace` is the only way in from the
 * console, so every approval is held to the checks first. This module is not part of the owner
 * entry point; a test that must seed a ledger row without those checks imports it directly.
 */

/**
 * Inserts the approval, or finds the one already recorded under its id, in the
 * caller's transaction. The same id with a different tenant, time or scopes is
 * refused with `ApprovalConflictError`. A tenant whose register row is not there (never was, or a
 * sign-up that lapsed) is refused with `TenantNotRegisteredError`, not the table's own text.
 */
export async function recordApprovalIn(
  tx: Tx,
  wanted: RecordedApproval
): Promise<{ approval: RecordedApproval; inserted: boolean }> {
  let added;
  try {
    added = await tx
      .insert(approvalInsert)
      .values({
        approvalId: wanted.approvalId,
        tenantId: wanted.tenantId,
        approvedAt: wanted.approvedAt,
        scopes: [...wanted.scopes],
      })
      .onConflictDoNothing({ target: approvalInsert.approvalId })
      .returning({ approvalId: approvalInsert.approvalId });
  } catch (error) {
    if (readDatabaseError(error)?.code === FOREIGN_KEY_VIOLATION) {
      throw new TenantNotRegisteredError();
    }
    throw error;
  }
  const [row] = await tx.select().from(approval).where(eq(approval.approvalId, wanted.approvalId));
  if (row === undefined) throw new Error('the approval was neither recorded nor found');
  const have = deriveApproval(row);
  if (
    have.tenantId !== wanted.tenantId ||
    have.approvedAt.getTime() !== wanted.approvedAt.getTime() ||
    have.scopes.join(',') !== wanted.scopes.join(',')
  ) {
    throw new ApprovalConflictError();
  }
  return { approval: have, inserted: added.length > 0 };
}

/** An approval row as recorded. */
export function deriveApproval(row: typeof approval.$inferSelect): RecordedApproval {
  const known: readonly string[] = ALL_APPROVAL_SCOPES;
  if (!row.scopes.every((scope) => known.includes(scope))) {
    throw new InvalidApprovalError('a stored scope');
  }
  return {
    approvalId: row.approvalId,
    tenantId: row.tenantId,
    approvedAt: row.approvedAt,
    scopes: row.scopes as ApprovalScope[],
  };
}
