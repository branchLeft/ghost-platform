import type { Tx } from '../db.js';
import { readDatabaseError, UNIQUE_VIOLATION } from '../databaseError.js';
import { safetyReport } from '../schema.js';
import { normaliseTenantName } from '../tenantName.js';

/**
 * The owner's record that a sealed item was dealt with (page 46). One row per site and item.
 * The write lets the table decide: a second row for the same site and item is refused by the
 * unique constraint, and that refusal comes back as a typed result, not as a read-then-write.
 * The table holds no hash, digest, reporting body name or free text, and this module takes none.
 */

/** The closed list of outcomes a recorded report may carry. */
export const SAFETY_REPORT_OUTCOMES = ['reported', 'test'] as const;
export type SafetyReportOutcome = (typeof SAFETY_REPORT_OUTCOMES)[number];

/** The constraint that makes one row per site and item. Named here so the refusal is read by name. */
export const SAFETY_REPORT_UNIQUE = 'safety_report_site_item_unique';

/** Raised when the item number is not a positive integer. It names nothing. */
export class InvalidSafetyReportItemError extends Error {
  constructor() {
    super('safety report item number must be a positive integer');
    this.name = 'InvalidSafetyReportItemError';
  }
}

/** Raised when the outcome is not in the closed list. It names nothing. */
export class InvalidSafetyReportOutcomeError extends Error {
  constructor() {
    super('safety report outcome is not a known outcome');
    this.name = 'InvalidSafetyReportOutcomeError';
  }
}

export interface SafetyReportInput {
  readonly siteSlug: string;
  readonly itemNumber: number;
  readonly outcome: string;
  /** When the owner made the report. Must not be later than the write. */
  readonly reportMadeAt: Date;
}

/** What a write did: recorded, or refused because this site and item already has a row. */
export type SafetyReportResult =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'already-recorded' };

function parseOutcome(value: string): SafetyReportOutcome {
  if ((SAFETY_REPORT_OUTCOMES as readonly string[]).includes(value)) {
    return value as SafetyReportOutcome;
  }
  throw new InvalidSafetyReportOutcomeError();
}

function parseItemNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new InvalidSafetyReportItemError();
  return value;
}

/**
 * Inserts one safety report row in the caller's transaction. The insert runs inside a savepoint
 * so a refused second row leaves the outer transaction usable. Any other database error rethrows.
 */
export async function recordSafetyReportIn(
  tx: Tx,
  input: SafetyReportInput
): Promise<SafetyReportResult> {
  const siteSlug = normaliseTenantName(input.siteSlug);
  const itemNumber = parseItemNumber(input.itemNumber);
  const outcome = parseOutcome(input.outcome);
  try {
    await tx.transaction(async (savepoint) => {
      await savepoint.insert(safetyReport).values({
        siteSlug,
        itemNumber,
        outcome,
        reportMadeAt: input.reportMadeAt,
      });
    });
    return { kind: 'recorded' };
  } catch (error) {
    const info = readDatabaseError(error);
    if (info?.code === UNIQUE_VIOLATION && info.constraint === SAFETY_REPORT_UNIQUE) {
      return { kind: 'already-recorded' };
    }
    throw error;
  }
}
