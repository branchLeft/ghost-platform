import type {
  Approval,
  PromotionRequest,
} from 'ghost-platform-provisioning-controller/provisioning-api';

/** The move's approval window: the controller's approval lasts a day, and the table holds at most that. */
const APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The move an approval starts, as the database's owner entry point takes it with the approval. */
export interface ApprovedMove {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  readonly consentId: string;
  readonly consentRecordedAt: Date;
  readonly consentWordingVersion: string;
  readonly approvedAt: Date;
  readonly expiresAt: Date;
  readonly signature: string | null;
}

/**
 * The move an approved request starts: its demo, the consent the approval rests on, and the
 * approval's time with its expiry, all in the shape migration 0032 holds. It is written with the
 * approval, in one transaction (`OwnerDb.approveAndPlace`). The signature is null: the approve
 * answer does not carry it, and nothing in this path shows, returns or logs one.
 *
 * Undefined for a request that holds no consent. The provisioning API approves none, so that is
 * only an approval from before consent was recorded: it is written as it was, with no move, and
 * a tenant with no move row has nothing for the controller to export.
 */
export function moveOf(request: PromotionRequest, approval: Approval): ApprovedMove | undefined {
  if (request.consent === null) return undefined;
  const approvedAt = new Date(approval.approved_at);
  return {
    approvalId: approval.approval_id,
    requestId: request.request_id,
    tenantId: approval.tenant_id,
    demoId: request.demo_id,
    consentId: request.consent.id,
    consentRecordedAt: new Date(request.consent.recorded_at),
    consentWordingVersion: request.consent.wording_version,
    approvedAt,
    expiresAt: new Date(approvedAt.getTime() + APPROVAL_WINDOW_MS),
    signature: null,
  };
}
