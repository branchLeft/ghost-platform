/**
 * The two reads the planner depends on. Both are ports, not stores: the
 * tenant register's authoritative schema lives in the portal data package,
 * which this service cannot import (it is not published), so the controller
 * sees only the narrow shape onboarding needs and a deployment adapts the
 * real register to it. Nothing here writes.
 */

/** What one onboarding approval covers: setup, the web address and the first deploy. */
export const APPROVAL_SCOPES = ['setup', 'web-address', 'first-deploy'] as const;

/**
 * What one departure approval covers: all of a tenant's departure and nothing else. It is a scope
 * of its own, so an onboarding approval can never start a departure and a departure approval can
 * never start an onboarding.
 */
export const DEPARTURE_SCOPES = ['departure'] as const;

export type ApprovalScope = (typeof APPROVAL_SCOPES)[number] | (typeof DEPARTURE_SCOPES)[number];

/** Every scope an approval on record may carry. */
export const ALL_APPROVAL_SCOPES: readonly ApprovalScope[] = [
  ...APPROVAL_SCOPES,
  ...DEPARTURE_SCOPES,
];

/** A decision the owner recorded in the console. The approval id is the only trigger. */
export interface RecordedApproval {
  readonly approvalId: string;
  readonly tenantId: string;
  readonly approvedAt: string;
  readonly scopes: readonly ApprovalScope[];
}

export interface ApprovalLedger {
  /** Resolves the recorded approval, or undefined when none is on record. */
  find(approvalId: string): Promise<RecordedApproval | undefined>;
}

/** One tenant's onboarding facts, as the register holds them. Assigned and recorded, never computed here. */
export interface RegisterEntry {
  readonly tenantId: string;
  readonly mediaFolder: string;
  /**
   * The tenant's opaque prefix in the shared state bucket: a random
   * identifier, never the slug, assigned once and never reissued. The tenant's
   * state credential is confined to it by the gateway.
   */
  readonly stateFolder: string;
  readonly mediaBucket: string;
  readonly appHostSlot: string;
  /**
   * The port and uid a run was planned with before the host's own claim replaced them (the file
   * register still holds them). Never a plan input, never validated, never sent to a host: it is
   * read only to recognise the digest an earlier run recorded for a step (`PlannedStep.priorDigest`).
   * Absent for a tenant whose register holds none, which is every tenant read from the database.
   */
  readonly legacyPlacement?: { readonly port: number; readonly uid: number };
  /**
   * The tenant's slug, for the consumers that identify a tenant by it (the descriptor validator's
   * tenant record). The database register holds it as the tenant's name (`tenant_name`), in the
   * form it was stored; the file register carries it when its entry names one. Absent when the
   * register holds none (a demo slot). Never derived from another field here.
   */
  readonly slug?: string;
  // The customer's own words for their site: its title and tagline. Absent when the register
  // holds none. Never logged, and never a plan input: a change must not alter a step's digest.
  readonly publicationName?: string;
  readonly tagline?: string;
  /** Empty for a private slot with no public name; the steps that need one are then not applicable. */
  readonly hostnames: readonly string[];
  /** Whether the tenant sends mail. Absent means yes. The mail DNS step reads it (`mailDnsNotApplicable`). */
  readonly mail?: boolean;
  /**
   * Whose bulk account the site's newsletters go through. Absent means ours. A customer value leaves out the
   * three bulk keys (the site's own account is named elsewhere); the spool's SMTP key stays. Nothing fills
   * it yet. See render-core's mail.md#bulk-provider.
   */
  readonly bulkProvider?: 'ours' | 'customer';
  /**
   * Where media credentials come from. Absent or `gateway`: the storage gateway mints them.
   * `s3`: the tenant boots on placeholder values and the gateway's two mints are not applicable.
   */
  readonly mediaMode?: MediaMode;
  /** Whether backups are enrolled. Absent means yes; `false` makes the backup step not applicable. */
  readonly backups?: boolean;
  /**
   * The image the first deploy pins, as `sha256:` and 64 hex digits. Assigned by the register, never
   * typed at a run; the first deploy is refused without it.
   */
  readonly imageDigest?: string;
  /**
   * The approved promotion this site was made for, read from the portal's own row. Absent for a
   * direct sign-up, and absence is the only thing that makes the import steps not apply.
   */
  readonly promotionId?: string;
  readonly fromTrial?: true;
}

export const MEDIA_MODES = ['gateway', 's3'] as const;
export type MediaMode = (typeof MEDIA_MODES)[number];

export interface TenantRegisterReader {
  read(tenantId: string): Promise<RegisterEntry | undefined>;
}

export interface PlanPorts {
  readonly approvals: ApprovalLedger;
  readonly register: TenantRegisterReader;
}
