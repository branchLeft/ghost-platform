import type { Tx } from '../db.js';
import { SAFETY_REPORT_OUTCOMES } from '../schema.js';
import { safetyReportInsert } from './insertShapes.js';

/** A safety report the owner has recorded as dealt with for one sealed item at one site. */
export interface SafetyReportInput {
  /** The metrics label the adapter writes for the site, stored as it is. */
  siteLabel: string;
  /** The sealed item's number: a positive whole number. */
  itemNumber: number;
  /** `reported` (a report was made) or `test` (the recording was tried). Nothing else is recorded. */
  outcome: (typeof SAFETY_REPORT_OUTCOMES)[number];
  /** When the report was made. The database refuses a time after the row is written. */
  reportMadeAt: Date;
}

/** A report that is not a site, an item, an outcome and a time. */
export class InvalidSafetyReportError extends Error {
  constructor(readonly field: string) {
    super(`a safety report is refused: ${field}`);
    this.name = 'InvalidSafetyReportError';
  }
}

/**
 * Writes one safety report row, in the caller's transaction. The only writer of
 * `portal.safety_report`. A second report of the same site and item is a second row; nothing is
 * updated or removed. The input is checked here first, and the table checks it again.
 */
export async function recordSafetyReportIn(tx: Tx, input: SafetyReportInput): Promise<void> {
  if (typeof input.siteLabel !== 'string' || input.siteLabel.length === 0) {
    throw new InvalidSafetyReportError('siteLabel');
  }
  if (!Number.isSafeInteger(input.itemNumber) || input.itemNumber <= 0) {
    throw new InvalidSafetyReportError('itemNumber');
  }
  if (!(SAFETY_REPORT_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw new InvalidSafetyReportError('outcome');
  }
  if (!(input.reportMadeAt instanceof Date) || Number.isNaN(input.reportMadeAt.getTime())) {
    throw new InvalidSafetyReportError('reportMadeAt');
  }
  await tx.insert(safetyReportInsert).values({
    siteLabel: input.siteLabel,
    itemNumber: input.itemNumber,
    outcome: input.outcome,
    reportMadeAt: input.reportMadeAt,
  });
}
