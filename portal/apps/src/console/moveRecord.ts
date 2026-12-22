/**
 * The console's writer of an approved move. Kept apart from the requests screen so it can be tested
 * without the portal's database package: the screen passes the database in.
 */

/** The move's approval window: the controller's approval lasts a day, and the table holds at most that. */
const APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The owner's writes of a demo's move, as the database offers them. */
export interface MoveWriter {
  recordMoveApproval(input: {
    approvalId: string;
    requestId: string;
    tenantId: string;
    demoId: string;
    consentId: string;
    consentRecordedAt: Date;
    consentWordingVersion: string;
    approvedAt: Date;
    expiresAt: Date;
    signature: string | null;
  }): Promise<number>;
}

/** The customer's consent to the exact words, as the promotion request holds it. */
export interface MoveConsentOf {
  readonly id: string;
  readonly recordedAt: string;
  readonly wordingVersion: string;
}

/**
 * The move an approval starts: the request, its demo, the tenant, the consent the approval rests on
 * (null when the request holds none), and the approval's time.
 */
export interface MoveApprovalOf {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  readonly consent: MoveConsentOf | null;
  readonly approvedAt: string;
}

/** Writes an approved move. Resolves only once the row is written; a refusal throws. */
export type RecordMove = (move: MoveApprovalOf) => Promise<void>;

/** Raised when a request holds no consent, so its move has no consent to be written with. */
export class MoveWithoutConsentError extends Error {
  constructor() {
    super('move-no-consent');
    this.name = 'MoveWithoutConsentError';
  }
}

/**
 * The console's move writer. The row carries the demo, the consent the approval rests on, and the
 * approval's time with its expiry, all in the shape migration 0032 holds. The signature is not
 * passed: the approve answer does not carry it, so the row is written without one, and nothing in
 * this path shows, returns or logs it.
 */
export function moveRecorder(db: MoveWriter): RecordMove {
  return async (move) => {
    if (move.consent === null) throw new MoveWithoutConsentError();
    const approvedAt = new Date(move.approvedAt);
    await db.recordMoveApproval({
      approvalId: move.approvalId,
      requestId: move.requestId,
      tenantId: move.tenantId,
      demoId: move.demoId,
      consentId: move.consent.id,
      consentRecordedAt: new Date(move.consent.recordedAt),
      consentWordingVersion: move.consent.wordingVersion,
      approvedAt,
      expiresAt: new Date(approvedAt.getTime() + APPROVAL_WINDOW_MS),
      signature: null,
    });
  };
}
