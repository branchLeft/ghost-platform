/**
 * The owner's approvals as the portal database records them: one row per
 * decision the owner made in the console, appended once and never changed. The
 * provisioning controller reads them (its `ApprovalLedger` port) and acts on
 * nothing else.
 *
 * The scopes are the controller's own list (`services/provisioning-controller/
 * src/ports.ts`); `test/approvals.test.ts` reads that file and holds the two
 * equal. An onboarding approval covers setup, the web address and the first
 * deploy; a departure approval covers the departure alone, so neither can start
 * the other.
 */

export const ONBOARDING_APPROVAL_SCOPES = ['setup', 'web-address', 'first-deploy'] as const;
export const DEPARTURE_APPROVAL_SCOPES = ['departure'] as const;

export type ApprovalScope =
  (typeof ONBOARDING_APPROVAL_SCOPES)[number] | (typeof DEPARTURE_APPROVAL_SCOPES)[number];

/** Every scope an approval on record may carry. */
export const ALL_APPROVAL_SCOPES: readonly ApprovalScope[] = [
  ...ONBOARDING_APPROVAL_SCOPES,
  ...DEPARTURE_APPROVAL_SCOPES,
];

/** One approval the owner made, as the provisioning API reports it. */
export interface RecordedApproval {
  readonly approvalId: string;
  readonly tenantId: string;
  readonly approvedAt: Date;
  readonly scopes: readonly ApprovalScope[];
}

/** A value that does not fit what an approval holds. Never echoes the value. */
export class InvalidApprovalError extends Error {
  constructor(what: string) {
    super(`${what} is not acceptable`);
    this.name = 'InvalidApprovalError';
  }
}

/** An approval of this id is already recorded, and says something different. */
export class ApprovalConflictError extends Error {
  constructor() {
    super('an approval with that id is already recorded, with different content');
    this.name = 'ApprovalConflictError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validates one approval before it is recorded: a lower-case uuid id, a real
 * time, and a non-empty list of distinct known scopes that is either the
 * departure alone or onboarding scopes only. The table checks the same shape.
 */
export function parseApproval(input: {
  approvalId: unknown;
  tenantId: unknown;
  approvedAt: unknown;
  scopes: unknown;
}): RecordedApproval {
  if (typeof input.approvalId !== 'string' || !UUID.test(input.approvalId)) {
    throw new InvalidApprovalError('the approval id');
  }
  if (typeof input.tenantId !== 'string' || !UUID.test(input.tenantId)) {
    throw new InvalidApprovalError('the tenant id');
  }
  const approvedAt =
    input.approvedAt instanceof Date
      ? input.approvedAt
      : typeof input.approvedAt === 'string'
        ? new Date(input.approvedAt)
        : new Date(Number.NaN);
  if (Number.isNaN(approvedAt.getTime())) throw new InvalidApprovalError('the approval time');
  const scopes = input.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0) throw new InvalidApprovalError('the scopes');
  const known: readonly unknown[] = ALL_APPROVAL_SCOPES;
  if (!scopes.every((scope) => known.includes(scope)) || new Set(scopes).size !== scopes.length) {
    throw new InvalidApprovalError('the scopes');
  }
  if (scopes.includes('departure') && scopes.length > 1) {
    throw new InvalidApprovalError('the scopes');
  }
  return {
    approvalId: input.approvalId,
    tenantId: input.tenantId,
    approvedAt,
    scopes: scopes as ApprovalScope[],
  };
}
