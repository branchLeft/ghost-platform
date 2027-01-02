import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from 'drizzle-orm';
import type { Pool } from 'pg';
import {
  TenantNotBillableError,
  deriveBillingView,
  parseBillingReference,
  parsePaymentState,
  type BillingView,
  type PaymentState,
} from '../billing.js';
import { bind, connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { deriveHealthView } from '../healthView.js';
import {
  deriveColourReading,
  deriveReading,
  type ColourState,
  type HealthView,
  type Reading,
} from '../reading.js';
import {
  InvalidPublicationError,
  SUBPROCESSOR_NOTICE_DAYS,
  deriveDocumentView,
  type DocumentKind,
  type DocumentView,
  type SubprocessorEntry,
} from '../documents.js';
import {
  countDemosIn,
  eventsOf,
  hostnameOf,
  latestEvent,
  listDemos,
  listHostnames,
  listRequests,
  requestOf,
} from '../demoReads.js';
import type { DemoRequestView } from '../demoRequest.js';
import {
  TrialNotRunningError,
  type DemoEventView,
  type DemoSummary,
  type HostnameView,
} from '../demoLifecycle.js';
import {
  documentVersion,
  healthReading,
  professionalEnquiry,
  account,
  supportAccessReading,
  supportAccessRequest,
  tenantBilling,
  tenantErasureRequest,
  tenantHistory,
  tenantRegister,
  approval,
  demoOpenTerm,
  demoStopRequest,
  demoUpgradeHold,
  moveApproval,
  trialErasureDay,
  signupAddress,
} from '../schema.js';
import { RUNNING_STATES } from '../demoStates.js';
import { InvalidApprovalError, parseApproval, type RecordedApproval } from '../approvals.js';
import {
  InvalidProvisioningFactError,
  OPAQUE_NAME_PATTERN,
  ProvisioningFactTakenError,
  assertStateFolderNotDerived,
  parseMediaMode,
  parseProvisioningFactsChange,
  type ProvisioningFacts,
  type ProvisioningFactsChange,
} from '../provisioningFacts.js';
import {
  CLAIM_RECORDER_LABEL,
  ClaimRefused,
  decideClaim,
  parseClaim,
  type ClaimInput,
  type ClaimOutcome,
} from '../claimRecord.js';
import {
  NoPlacementCapacityError,
  PLACEMENT_LOCK_KEY,
  TenantReturnRefusedError,
  parseEstateSettings,
  placesByPlan,
  type EstateSettings,
  type PlacesByPlan,
} from '../estatePlacement.js';
import {
  TenantTrialError,
  assertApprovable,
  failedChecks,
  isPaidSignUp,
  signInOf,
  signInRefusalOf,
  type CheckedTenant,
  type CheckFailure,
  type SignInState,
} from '../approvalChecks.js';
import { mintMediaFolder } from '../mediaFolder.js';
import { deriveApproval, recordApprovalIn } from '../approvalWrite.js';
import { endMoveApprovalIn, recordMoveApprovalIn, type MoveApprovalInput } from './moveApproval.js';
import { recordSafetyReportIn, type SafetyReportInput } from './safetyReport.js';
import { lockDemoHold, openHoldId, UpgradeHoldRefusedError } from '../upgradeHold.js';
import {
  EntryRefusedError,
  type RegisterAndPlaceOutcome,
  type TenantEntry,
} from '../registerPlacement.js';
import {
  assertSupportReading,
  type SupportAccessReading,
  type SupportRequestStatus,
  type SupportRequestView,
} from '../supportAccess.js';
import { deriveErasureView, type ErasureRequestView } from '../tenantErasure.js';
import { CUSTOM_DOMAIN_FQDN_PATTERN } from '../customDomain.js';
import {
  DemoHasNoTierError,
  InvalidTenantSettingError,
  PlacementTakenError,
  SettingTenantNotRegisteredError,
  deriveHistoryEntry,
  parseChangedBy,
  parseLimits,
  parseMailIdentity,
  parsePlacement,
  parseTier,
  type HistoryEntry,
  type MailIdentity,
  type TenantLimits,
  type TenantPlacement,
  type TenantSettingsView,
} from '../tenantSettings.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export {
  COLOUR_STATES,
  MalformedScrapeError,
  deriveReading,
  type ColourState,
  type HealthView,
} from '../reading.js';
export {
  ACCEPTABLE_KINDS,
  DOCUMENT_KINDS,
  InvalidPublicationError,
  SUBPROCESSOR_NOTICE_DAYS,
  type DocumentKind,
  type DocumentView,
  type SubprocessorEntry,
} from '../documents.js';
export { InvalidTenantKindError, TENANT_KINDS, type TenantKind } from '../tenantKind.js';
export type { DemoEventView, DemoSummary, HostnameView } from '../demoLifecycle.js';
export type { DemoRequestView } from '../demoRequest.js';
export {
  ERASURE_RESIDUAL_AROUND_DAYS,
  ERASURE_RESIDUAL_REASON,
  ERASURE_STATUSES,
  RESIDUAL_WINDOW,
  type ErasureRequestView,
  type ErasureStatus,
  type ErasureView,
  type ResidualWindow,
} from '../tenantErasure.js';
export {
  InvalidSupportReadingError,
  SUPPORT_READING_FRESH_SECONDS,
  SUPPORT_REQUEST_STATUSES,
  type SupportAccessReading,
  type SupportRequestStatus,
  type SupportRequestView,
} from '../supportAccess.js';
import { parseTenantId } from '../tenantId.js';
import { parseTenantKind, type TenantKind } from '../tenantKind.js';
import { normaliseTenantName, TenantNameTakenError } from '../tenantName.js';
import { ACTIVE_DEMO_CONSTRAINT, AccountHasActiveDemoError } from '../demoAccount.js';
import { FOREIGN_KEY_VIOLATION, readDatabaseError, UNIQUE_VIOLATION } from '../databaseError.js';
import { TenantNotRegisteredError, type TenantRegistration } from '../tenant/session.js';

/**
 * The account a registration joins. A demo joins its organisation's existing account, so the
 * register's one-active-demo rule sees the demos already on it; a second claim for the same
 * organisation is then refused by that rule, not by the account's unique constraint. Any other
 * kind, or a first claim, makes an account of its own, as before.
 */
async function accountForRegistration(
  tx: Tx,
  zitadelOrgId: string,
  kind: TenantKind
): Promise<string> {
  if (kind === 'DEMO') {
    // The owner role cannot read the account table (row security shows it none), but it reads
    // the register: every row of an organisation names that organisation's account.
    const [known] = await tx
      .select({ accountId: tenantRegister.accountId })
      .from(tenantRegister)
      .where(eq(tenantRegister.zitadelOrgId, zitadelOrgId))
      .limit(1);
    if (known !== undefined) return known.accountId;
  }
  const [created] = await tx
    .insert(account)
    .values({ identityOrgId: zitadelOrgId })
    .onConflictDoNothing({ target: account.identityOrgId })
    .returning({ accountId: account.accountId });
  if (created !== undefined) return created.accountId;
  // A concurrent first claim for this organisation inserted the account first and has now
  // committed (the conflicting insert waits for it). A DEMO claim reuses that account, so the
  // register's own one-active-demo rule decides the second claim with the named refusal.
  // Any other kind keeps the unique violation, as before.
  if (kind === 'DEMO') {
    const [winner] = await tx
      .select({ accountId: tenantRegister.accountId })
      .from(tenantRegister)
      .where(eq(tenantRegister.zitadelOrgId, zitadelOrgId))
      .limit(1);
    if (winner !== undefined) return winner.accountId;
  }
  throw new Error('the account insert returned no row');
}

export { InvalidTenantNameError, TenantNameTakenError } from '../tenantName.js';
export {
  PENDING_ORGANISATION_PREFIX,
  isPendingOrganisation,
  pendingOrganisationFor,
  signupKeyFor,
} from '../signup.js';
export {
  ALL_APPROVAL_SCOPES,
  ApprovalConflictError,
  InvalidApprovalError,
  type ApprovalScope,
  type RecordedApproval,
} from '../approvals.js';
export {
  TenantNameMissingError,
  TenantNotPaidError,
  TenantSignInNotReadyError,
  TenantTrialError,
  type SignInState,
} from '../approvalChecks.js';
export {
  CLAIM_PORT_BASE,
  CLAIM_PORT_BLOCKS,
  CLAIM_PORT_BLOCK_SIZE,
  CLAIM_RECORDER_LABEL,
  CLAIM_REFUSALS,
  CLAIM_UID_MAX,
  CLAIM_UID_MIN,
  ClaimRefused,
  isClaimPort,
  isClaimUid,
  parseClaim,
  type ClaimInput,
  type ClaimOutcome,
  type ClaimRefusal,
} from '../claimRecord.js';
export {
  HOSTS_MAX,
  InvalidEstateSettingsError,
  NoPlacementCapacityError,
  PER_HOST_LIMIT_MAX,
  PLACEMENT_LOCK_KEY,
  TenantReturnRefusedError,
  parseEstateSettings,
  type EstateSettings,
} from '../estatePlacement.js';
export {
  InvalidProvisioningFactError,
  MEDIA_MODES,
  ProvisioningFactTakenError,
  type MediaMode,
  type ProvisioningFacts,
  type ProvisioningFactsChange,
} from '../provisioningFacts.js';
export {
  BILLING_REFERENCE_PATTERN,
  InvalidBillingReferenceError,
  InvalidPaymentStateError,
  PAYMENT_STATES,
  TenantNotBillableError,
  type BillingView,
  type PaymentState,
} from '../billing.js';
export { SAFETY_REPORT_OUTCOMES } from '../schema.js';
export { InvalidSafetyReportError, type SafetyReportInput } from './safetyReport.js';
export { TenantNotRegisteredError } from '../tenant/session.js';
export { UpgradeHoldRefusedError } from '../upgradeHold.js';
export {
  EntryRefusedError,
  type EntryRefusal,
  type RegisterAndPlaceOutcome,
  type TenantEntry,
} from '../registerPlacement.js';
export { InvalidTenantIdError, parseTenantId } from '../tenantId.js';
export { parseTenantKind } from '../tenantKind.js';
export { normaliseTenantName } from '../tenantName.js';
export { parsePlacement } from '../tenantSettings.js';
export {
  DemoHasNoTierError,
  HISTORY_FIELDS,
  InvalidTenantSettingError,
  PLACEMENT_RINGS,
  PlacementTakenError,
  SettingTenantNotRegisteredError,
  TENANT_TIERS,
  type HistoryEntry,
  type HistoryField,
  type MailIdentity,
  type PlacementRing,
  type TenantLimits,
  type TenantPlacement,
  type TenantSettingsView,
  type TenantTier,
} from '../tenantSettings.js';

/** A tenant being registered: the register row, plus the name it signed up under. */
export interface NewTenantRegistration extends TenantRegistration {
  /** Absent for a demo slot, which has no customer name. */
  tenantName?: string;
  /**
   * The demo this register row is for (a DEMO row). The one-active-demo rule reads its state, so
   * a claim names the demo it claims; absent otherwise.
   */
  demoId?: string;
}

/** A register row's identity: who the tenant is, as `registerTenant` wrote it. */
export interface RegisteredTenant extends TenantRegistration {
  /** The normalised name, or null for a tenant registered without one. */
  readonly tenantName: string | null;
}

/**
 * What `OwnerDb.approveAndPlace` returns: the approval as recorded and, when the
 * tenant is placed, where it runs and the facts the controller plans from.
 * Both are null for an approval that places nothing (a departure, or a demo slot).
 */
export interface ApprovedAndPlaced {
  readonly approval: RecordedApproval;
  readonly placement: TenantPlacement | null;
  readonly facts: ProvisioningFacts | null;
}

/** One open upgrade hold, as the owner's list shows it. */
export interface OpenHold {
  readonly holdId: string;
  readonly demoId: string;
  readonly tenantId: string;
  /** The tenant's name, or null where it has none yet. */
  readonly customer: string | null;
  /** The trial's slot, or null where none is bound. */
  readonly slot: number | null;
  /** When the customer asked. */
  readonly askedAt: Date;
}

/** One reason the owner's approval cannot go through yet. */
export type ApprovalBlocker =
  /** The tenant came from no trial, or is a demo slot: there is nothing to promote. */
  | 'no-trial'
  /** The sign-up's trial has not ended but was not linked to it at sign-up: nothing to promote yet. */
  | 'trial-not-ended'
  /** The request names a trial that is not the one the tenant came from. */
  | 'other-trial'
  /** The trial's upgrade hold is not open: the move cannot be approved. */
  | 'no-open-hold'
  | 'not-paid'
  | 'sign-in-not-ready'
  | 'name-missing'
  | 'no-free-place'
  /** The tenant has left; a return is not designed. */
  | 'returned'
  /** An internal tenant no login may reach: no approval is meant for it. */
  | 'no-sign-in'
  /** A sign-up whose account holds no matching key: it can never be given an organisation. */
  | 'sign-up-broken';

/**
 * The owner's reason for a failed rule. A refused sign-in is named by its kind, so the owner is
 * told which of the three it is rather than a generic sign-in fault.
 */
function blockerOf(failure: CheckFailure, checked: CheckedTenant): ApprovalBlocker {
  if (failure !== 'sign-in-not-ready') return failure;
  const refusal = signInRefusalOf(checked.zitadelOrgId);
  if (refusal === 'no-sign-in') return 'no-sign-in';
  if (refusal === 'left') return 'returned';
  return 'sign-up-broken';
}

/** Where a real tenant stands before its approval; see `OwnerDb.approvalReadinessOf`. */
export interface ApprovalReadiness {
  /** `unpaid` when the tenant has no billing record. */
  readonly payment: PaymentState;
  readonly billingReference: string | null;
  readonly signIn: SignInState;
  /**
   * `placed` already has a host; `free` and `full` say whether the estate can give one;
   * `not-allocated` means the console has no estate settings, so the approval gives none.
   */
  readonly place: 'placed' | 'free' | 'full' | 'not-allocated';
  /** Empty when the approval would go through. */
  readonly blockers: readonly ApprovalBlocker[];
}

/** The label a placement made by an approval is recorded under in the history. */
export const APPROVAL_PLACEMENT_LABEL = 'approval-placement';

/**
 * The owner console's cross-tenant reads and the register's writes. A
 * separate entry point on purpose: the tenant-facing code never imports it,
 * and the pool it takes is connected as a login that is a member of
 * `portal_owner` alone.
 */
export class OwnerDb {
  private readonly db: PortalDb;

  constructor(pool: Pool) {
    this.db = connect(pool);
  }

  /**
   * The owner approves a demo's move: its live row is written, and any earlier live row of the
   * request ends, in one transaction. A refused write throws, so the caller shows no approval.
   */
  recordMoveApproval(input: MoveApprovalInput): Promise<number> {
    return this.run((tx) => recordMoveApprovalIn(tx, input));
  }

  /** The owner records a sealed item as dealt with for a site: one new row, never an update. */
  recordSafetyReport(input: SafetyReportInput): Promise<void> {
    return this.run((tx) => recordSafetyReportIn(tx, input));
  }

  /** An approval ends. Refuses one that is not live. */
  endMoveApproval(approvalId: string): Promise<void> {
    return this.run((tx) => endMoveApprovalIn(tx, approvalId));
  }

  /** One unit of work as the `portal_owner` role. */
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_owner');
      return work(tx);
    });
  }

  /**
   * Registers a tenant with its kind. The kind is required and parsed
   * strictly before the insert: an absent or unrecognised one is refused with
   * `InvalidTenantKindError`, never defaulted, and the table refuses it again
   * if this check is ever bypassed. Only this role can write a kind.
   *
   * This is the point where a sign-up is accepted, so it is where a taken name
   * is refused. A name, when given, is normalised the way the tenant's slug is
   * (`InvalidTenantNameError` if it is not a slug) and stored; a second tenant
   * under the same normalised name is refused with `TenantNameTakenError`. The
   * refusal comes from the table's unique constraint, so two sign-ups racing
   * for one name cannot both win, and it carries no name.
   */
  async registerTenant(registration: NewTenantRegistration): Promise<void> {
    const tenantId = parseTenantId(registration.tenantId);
    const kind = parseTenantKind(registration.kind);
    const tenantName =
      registration.tenantName === undefined ? null : normaliseTenantName(registration.tenantName);
    try {
      // The account and the register row go in one transaction: a refused name
      // leaves no account behind to block a retry under the same organisation.
      await this.run(async (tx) => {
        await bind(tx, 'portal.changed_by', 'registration');
        const accountId = await accountForRegistration(tx, registration.zitadelOrgId, kind);
        await tx.insert(tenantRegister).values({
          tenantId,
          zitadelOrgId: registration.zitadelOrgId,
          kind,
          tenantName,
          accountId,
          demoId: registration.demoId ?? null,
        });
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (
        refused?.code === UNIQUE_VIOLATION &&
        refused.constraint === 'tenant_register_tenant_name_unique'
      ) {
        throw new TenantNameTakenError();
      }
      if (refused?.constraint === ACTIVE_DEMO_CONSTRAINT) {
        throw new AccountHasActiveDemoError();
      }
      throw error;
    }
  }

  /**
   * Registers one tenant and places it in ONE transaction under `PLACEMENT_LOCK_KEY`, the lock
   * `approveAndPlace` takes before it counts a host. The placement is written only where none is
   * recorded; an entry that differs from the register is refused (`EntryRefusedError`), never
   * written over. Given `perHostLimit`, a full host is refused (`PLACEMENT_FULL`). Rules and codes:
   * `portal/apps/README.md`, "The register entry program".
   */
  async registerAndPlace(
    entry: TenantEntry,
    changedBy: string,
    perHostLimit?: number
  ): Promise<RegisterAndPlaceOutcome> {
    const id = parseTenantId(entry.tenantId);
    const kind = parseTenantKind(entry.kind);
    const name = normaliseTenantName(entry.name);
    const author = parseChangedBy(changedBy);
    const wanted = parsePlacement(entry.placement);
    if (wanted.ring === null || wanted.host === null || wanted.slot === null) {
      throw new InvalidTenantSettingError('the placement');
    }
    const { ring, host, slot } = wanted;
    if (perHostLimit !== undefined && (!Number.isSafeInteger(perHostLimit) || perHostLimit < 1)) {
      throw new InvalidTenantSettingError('the per-host limit');
    }
    // Rows other than this tenant's own already on the host: a tenant there takes one place.
    const roomOn = async (tx: Tx): Promise<void> => {
      if (perHostLimit === undefined) return;
      const [counted] = await tx
        .select({ occupied: sql<number>`count(*)::int` })
        .from(tenantRegister)
        .where(and(eq(tenantRegister.host, host), ne(tenantRegister.tenantId, id)));
      if ((counted?.occupied ?? 0) >= perHostLimit) throw new EntryRefusedError('PLACEMENT_FULL');
    };
    try {
      return await this.run(async (tx): Promise<RegisterAndPlaceOutcome> => {
        await bind(tx, 'portal.changed_by', author);
        // The lock `approveAndPlace` takes, so an allocation and this registration are ordered.
        await tx.execute(sql`select pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);
        const [row] = await tx
          .select()
          .from(tenantRegister)
          .where(eq(tenantRegister.tenantId, id))
          .for('update');
        if (row === undefined) {
          await roomOn(tx);
          const [created] = await tx
            .insert(account)
            .values({ identityOrgId: entry.identityOrgId })
            .returning({ accountId: account.accountId });
          if (created === undefined) throw new Error('the account insert returned no row');
          await tx.insert(tenantRegister).values({
            tenantId: id,
            zitadelOrgId: entry.identityOrgId,
            kind,
            tenantName: name,
            accountId: created.accountId,
            ring,
            host,
            slot,
          });
          return 'created';
        }
        if (
          row.zitadelOrgId !== entry.identityOrgId ||
          row.kind !== kind ||
          row.tenantName !== name
        ) {
          throw new EntryRefusedError('ENTRY_DIFFERS');
        }
        if (row.ring === ring && row.host === host && row.slot === slot) return 'unchanged';
        if (row.ring !== null || row.host !== null || row.slot !== null) {
          throw new EntryRefusedError('PLACEMENT_DIFFERS');
        }
        // A tenant that has left is not placed again, by this route either.
        if (await hasLeft(tx, row)) throw new EntryRefusedError('TENANT_LEFT');
        await roomOn(tx);
        const placed = await tx
          .update(tenantRegister)
          .set({ ring, host, slot })
          .where(
            and(
              eq(tenantRegister.tenantId, id),
              isNull(tenantRegister.ring),
              isNull(tenantRegister.host),
              isNull(tenantRegister.slot)
            )
          )
          .returning({ tenantId: tenantRegister.tenantId });
        if (placed.length !== 1) throw new EntryRefusedError('PLACEMENT_DIFFERS');
        return 'placed';
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (refused?.code === UNIQUE_VIOLATION) {
        if (refused.constraint === 'tenant_register_tenant_name_unique') {
          throw new EntryRefusedError('NAME_TAKEN');
        }
        if (
          refused.constraint === 'account_identity_org_id_unique' ||
          refused.constraint === 'tenant_register_zitadel_org_id_unique'
        ) {
          throw new EntryRefusedError('ORGANISATION_TAKEN');
        }
        if (refused.constraint === 'tenant_register_host_slot_unique') {
          throw new EntryRefusedError('PLACEMENT_TAKEN');
        }
      }
      throw error;
    }
  }

  /**
   * Applies one settings or placement change to a registered tenant's row and
   * returns its new state. The history row is written by the register's own
   * trigger in this transaction, under `changedBy`; this method only binds the
   * label, so a change that reaches the database by any other route is recorded
   * too. A tenant that is not registered is refused with
   * `SettingTenantNotRegisteredError`, and nothing is written.
   */
  private async changeSettings(
    tenantId: string,
    changedBy: string,
    set: Partial<typeof tenantRegister.$inferInsert>
  ): Promise<TenantSettingsView> {
    const id = parseTenantId(tenantId);
    const author = parseChangedBy(changedBy);
    try {
      return await this.run(async (tx) => {
        await bind(tx, 'portal.changed_by', author);
        const [row] = await tx
          .update(tenantRegister)
          .set(set)
          .where(eq(tenantRegister.tenantId, id))
          .returning();
        if (row === undefined) throw new SettingTenantNotRegisteredError();
        return deriveSettingsView(row);
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (
        refused?.code === UNIQUE_VIOLATION &&
        refused.constraint === 'tenant_register_host_slot_unique'
      ) {
        throw new PlacementTakenError();
      }
      if (refused?.constraint === 'tenant_register_tier_not_demo') throw new DemoHasNoTierError();
      throw error;
    }
  }

  /** Sets a real tenant's tier. A demo slot is refused with `DemoHasNoTierError`. */
  async setTier(tenantId: string, tier: string, changedBy: string): Promise<TenantSettingsView> {
    return this.changeSettings(tenantId, changedBy, { tier: parseTier(tier) });
  }

  /** Sets the three limits together; a null clears that limit. */
  async setLimits(
    tenantId: string,
    limits: TenantLimits,
    changedBy: string
  ): Promise<TenantSettingsView> {
    const parsed = parseLimits(limits);
    return this.changeSettings(tenantId, changedBy, {
      limitStorageMb: parsed.storageMb,
      limitMonthlyMail: parsed.monthlyMail,
      limitMemoryMb: parsed.memoryMb,
    });
  }

  /** Sets, or given null clears, the domain and DKIM selector the tenant's mail is signed for. */
  async setMailIdentity(
    tenantId: string,
    identity: MailIdentity | null,
    changedBy: string
  ): Promise<TenantSettingsView> {
    const parsed =
      identity === null ? null : parseMailIdentity(identity, CUSTOM_DOMAIN_FQDN_PATTERN);
    return this.changeSettings(tenantId, changedBy, {
      mailDomain: parsed?.domain ?? null,
      mailDkimSelector: parsed?.dkimSelector ?? null,
    });
  }

  /**
   * Sets the ring, host and slot together. A host and slot another tenant holds
   * is refused with `PlacementTakenError`: the register's unique constraint
   * decides, so two placements racing for one slot cannot both win.
   */
  async setPlacement(
    tenantId: string,
    placement: TenantPlacement,
    changedBy: string
  ): Promise<TenantSettingsView> {
    const parsed = parsePlacement(placement);
    return this.changeSettings(tenantId, changedBy, {
      ring: parsed.ring,
      host: parsed.host,
      slot: parsed.slot,
    });
  }

  /**
   * Sets the facts the provisioning controller plans from (app host port and
   * uid, storage names, image digest, the mail, backups and media-mode
   * switches), each validated and each change recorded in the history by the
   * register's trigger. A field the change leaves out is left alone; null
   * clears the six that may be unset. A name another tenant already holds, or
   * a port or uid another slot on the same host holds, is refused with
   * `ProvisioningFactTakenError`: the register's unique constraints decide, so
   * two assignments racing for one value cannot both win. A tenant that is not
   * registered is refused with `SettingTenantNotRegisteredError`.
   */
  async setProvisioningFacts(
    tenantId: string,
    change: ProvisioningFactsChange,
    changedBy: string
  ): Promise<ProvisioningFacts> {
    const id = parseTenantId(tenantId);
    const author = parseChangedBy(changedBy);
    const set = parseProvisioningFactsChange(change);
    if (Object.keys(set).length === 0) throw new InvalidProvisioningFactError('the change');
    try {
      return await this.run(async (tx) => {
        await bind(tx, 'portal.changed_by', author);
        const [row] = await tx
          .update(tenantRegister)
          .set(set)
          .where(eq(tenantRegister.tenantId, id))
          .returning();
        if (row === undefined) throw new SettingTenantNotRegisteredError();
        return deriveFactsView(row);
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (
        refused?.code === UNIQUE_VIOLATION &&
        refused.constraint !== undefined &&
        /^tenant_register_(state_folder|media_folder|host_port|host_uid)_unique$/.test(
          refused.constraint
        )
      ) {
        throw new ProvisioningFactTakenError();
      }
      if (refused?.constraint === 'tenant_register_state_folder_not_derived') {
        assertStateFolderNotDerived(id, set.stateFolder ?? null, set.mediaFolder ?? null);
        throw new InvalidProvisioningFactError('the state folder');
      }
      throw error;
    }
  }

  /**
   * Records the port and uid an app host claimed for a tenant, once its onboarding run is done. It
   * fills what is empty and nothing else: a port or uid already equal is left (`unchanged`, no
   * write), one that differs refuses the whole claim (`ClaimRefused`, no write), and it never
   * touches the placement (ring, host, slot) or any other column. A tenant with no row, one that is
   * not real, one with no place yet, or a slot whose name is not the placement's is refused, so a
   * report cannot create, move or remove a placement.
   *
   * It takes the same advisory lock every placement takes (`PLACEMENT_LOCK_KEY`), for the length of
   * its transaction, so a claim cannot be read against a placement that is being made or changed.
   * Two recorders at once are ordered by it and by the row lock: the second sees the first's value.
   * The two columns are one statement, so a recorder stopped at any point leaves both or neither.
   * The history records the change under `provisioning-recorder`, by the register's own trigger.
   */
  async recordClaim(input: ClaimInput): Promise<ClaimOutcome> {
    const claim = parseClaim(input);
    try {
      return await this.run(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);
        const [row] = await tx
          .select()
          .from(tenantRegister)
          .where(eq(tenantRegister.tenantId, claim.tenantId))
          .for('update');
        if (row === undefined) throw new ClaimRefused('TENANT_UNKNOWN');
        const write = decideClaim(row, claim);
        if (Object.keys(write).length === 0) return 'unchanged';
        await bind(tx, 'portal.changed_by', CLAIM_RECORDER_LABEL);
        await tx
          .update(tenantRegister)
          .set(write)
          .where(eq(tenantRegister.tenantId, claim.tenantId));
        return 'recorded';
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (
        refused?.code === UNIQUE_VIOLATION &&
        /^tenant_register_host_(port|uid)_unique$/.test(refused.constraint ?? '')
      ) {
        throw new ClaimRefused('VALUE_TAKEN');
      }
      throw error;
    }
  }

  /** One tenant's controller facts; null when it is not registered. */
  async provisioningFactsOf(tenantId: string): Promise<ProvisioningFacts | null> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const [row] = await tx.select().from(tenantRegister).where(eq(tenantRegister.tenantId, id));
      return row ? deriveFactsView(row) : null;
    });
  }

  /**
   * Records the owner's approval and, in the same transaction, gives a real
   * tenant that has no place its host, slot and storage names, so the
   * controller reads the approval and a complete row together. Every approval
   * of a real tenant is held to the payment, name and sign-in rules; the
   * estate's settings decide only whether a place is allocated, so with none
   * the approval is checked and recorded and placed nowhere.
   *
   * One advisory lock orders every placement. The host is the first listed with
   * room; the slot is one above the highest ever recorded for it in the history,
   * never the lowest free. The same approval again returns what is there; with no
   * room it throws `NoPlacementCapacityError` and records nothing. A departure is
   * recorded and placed nowhere. The rules and their reasons are in this
   * package's README ("The approval places").
   *
   * An approval is the promotion of the trial the customer came from. A demo
   * slot is refused (`TenantTrialError`), and so is a tenant with no trial unless
   * a paid sign-up made it (`isPaidSignUp`), and a `move` naming any trial other
   * than the tenant's own (or any trial, for a sign-up with none). The `move` (the
   * consented move the approval starts) is written in this same transaction, so an
   * approval and its move are both on record or neither is. An approval recorded before this rule is
   * replayed as it was, with no move where the tenant has no trial.
   */
  async approveAndPlace(
    input: {
      approvalId: string;
      tenantId: string;
      approvedAt: Date | string;
      scopes: readonly string[];
    },
    estate?: EstateSettings,
    move?: MoveApprovalInput
  ): Promise<ApprovedAndPlaced> {
    const wanted = parseApproval(input);
    const settings = estate === undefined ? undefined : parseEstateSettings(estate);
    const departing = wanted.scopes.includes('departure');
    if (
      move !== undefined &&
      (departing || move.approvalId !== wanted.approvalId || move.tenantId !== wanted.tenantId)
    ) {
      throw new InvalidApprovalError('the move given with the approval');
    }
    try {
      return await this.run(async (tx) => {
        if (departing) {
          const { approval: recorded } = await recordApprovalIn(tx, wanted);
          return { approval: recorded, placement: null, facts: null };
        }
        // A move's demo lock comes before the register row is locked below: a hold and an erasure
        // take the demo's lock first, then write rows that name the register, so the order is the same.
        if (move !== undefined) await lockDemoHold(tx, move.demoId);
        // Held to the end of the transaction. Taken before anything is read, so
        // what is counted and numbered below is what the next caller will see.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);
        const { approval: recorded, inserted } = await recordApprovalIn(tx, wanted);
        const [row] = await tx
          .select()
          .from(tenantRegister)
          .where(eq(tenantRegister.tenantId, wanted.tenantId))
          .for('update');
        if (row === undefined) throw new SettingTenantNotRegisteredError();
        if (row.kind !== 'REAL') {
          // A demo slot is nobody's trial to promote; one approved before this rule stays as it was.
          if (inserted) throw new TenantTrialError('no-trial');
          return { approval: recorded, placement: null, facts: null };
        }
        // A tenant that has left, or whose departure is recorded, gets no place whatever the
        // approval: a replay of one already recorded changes nothing, and a new one is refused
        // and not recorded. A return is not designed.
        if (settings !== undefined && (await hasLeft(tx, row))) {
          if (inserted) throw new TenantReturnRefusedError();
          return placedView(recorded, row);
        }
        // Payment and sign-in are held for every approval that is new or that still has a place to
        // give. A replay for a tenant already placed changes nothing and is never refused: a
        // tenant that went overdue after its approval must not unrecord it.
        if (inserted || row.host === null) {
          assertApprovable(await checkedOf(tx, row), await paymentOf(tx, row.tenantId));
        }
        if (move !== undefined) {
          if (row.demoId === null) {
            // A paid sign-up with no trial has no trial for a move to name, so a move is refused.
            // A replay of an approval recorded before this rule keeps its record as it was.
            if (inserted) throw new TenantTrialError('other-trial');
          } else {
            if (move.demoId !== row.demoId) throw new TenantTrialError('other-trial');
            await recordMoveApprovalIn(tx, move);
          }
        }
        if (row.host !== null || settings === undefined) return placedView(recorded, row);

        const chosen = await choosePlace(tx, settings);
        if (chosen === undefined) throw new NoPlacementCapacityError();
        const stateFolder = mintOpaque((folder) => folder.toLowerCase() !== row.tenantId);
        const mediaFolder = mintOpaque(
          (folder) => folder !== stateFolder && folder.toLowerCase() !== row.tenantId
        );
        await bind(tx, 'portal.changed_by', APPROVAL_PLACEMENT_LABEL);
        const [placed] = await tx
          .update(tenantRegister)
          .set({
            ring: row.tier === 'PROFESSIONAL' ? 'professional' : 'entry',
            host: chosen.host,
            slot: chosen.slot,
            stateFolder,
            mediaFolder,
            mediaBucket: settings.mediaBucket,
            imageDigest: settings.imageDigest,
            mediaMode: settings.mediaMode,
          })
          .where(eq(tenantRegister.tenantId, wanted.tenantId))
          .returning();
        if (placed === undefined) throw new SettingTenantNotRegisteredError();
        return placedView(recorded, placed);
      });
    } catch (error) {
      const refused = readDatabaseError(error);
      if (refused?.code === UNIQUE_VIOLATION) {
        if (refused.constraint === 'tenant_register_host_slot_unique') {
          throw new PlacementTakenError();
        }
        if (/^tenant_register_(state_folder|media_folder)_unique$/.test(refused.constraint ?? '')) {
          throw new ProvisioningFactTakenError();
        }
      }
      throw error;
    }
  }

  /**
   * Which of these tenant ids the register still holds, as a set: the console's check that a
   * sign-up it is about to offer or approve has not lapsed. An id that is not a tenant id is
   * simply absent. It writes nothing.
   */
  async registeredAmong(tenantIds: readonly string[]): Promise<ReadonlySet<string>> {
    const ids = tenantIds.flatMap((id) => {
      try {
        return [parseTenantId(id)];
      } catch {
        return [];
      }
    });
    if (ids.length === 0) return new Set();
    return this.run(async (tx) => {
      const rows = await tx
        .select({ tenantId: tenantRegister.tenantId })
        .from(tenantRegister)
        .where(inArray(tenantRegister.tenantId, ids));
      return new Set(rows.map((row) => row.tenantId));
    });
  }

  /**
   * The free places for each paid plan, counted from the register's occupied rows per host
   * (the same count `choosePlace` takes). It writes nothing and allocates nothing.
   */
  async placesReading(settings: EstateSettings): Promise<PlacesByPlan> {
    return this.run((tx) =>
      placesByPlan(settings, async (host) => {
        const [counted] = await tx
          .select({ occupied: sql<number>`count(*)::int` })
          .from(tenantRegister)
          .where(eq(tenantRegister.host, host));
        return counted?.occupied ?? 0;
      })
    );
  }

  /**
   * The verified address a tenant signed up with, or undefined when none is held. It is what an
   * approval of a sign-up with no trial names as the new site's owner. It writes nothing.
   */
  async signupAddressOf(tenantId: string): Promise<string | undefined> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const [row] = await tx
        .select({ address: signupAddress.address })
        .from(signupAddress)
        .where(eq(signupAddress.tenantId, id));
      return row?.address;
    });
  }

  /**
   * The names the customer chose for each of these tenants, keyed by tenant id: the site name
   * and the publication name, each null when not yet given. A tenant the register does not hold
   * is absent from the map. It writes nothing.
   */
  async namesOf(
    tenantIds: readonly string[]
  ): Promise<ReadonlyMap<string, { siteName: string | null; publicationName: string | null }>> {
    const ids = tenantIds.flatMap((id) => {
      try {
        return [parseTenantId(id)];
      } catch {
        return [];
      }
    });
    if (ids.length === 0) return new Map();
    return this.run(async (tx) => {
      const rows = await tx
        .select({
          tenantId: tenantRegister.tenantId,
          siteName: tenantRegister.tenantName,
          publicationName: tenantRegister.publicationName,
        })
        .from(tenantRegister)
        .where(inArray(tenantRegister.tenantId, ids));
      return new Map(
        rows.map((row) => [
          row.tenantId,
          { siteName: row.siteName, publicationName: row.publicationName },
        ])
      );
    });
  }

  /**
   * What stands between the owner's Approve and this tenant, for the console to show and to
   * check before it asks the provisioning API: payment, sign-in and a free place, each worded by
   * a fixed state, and the list of rules that would refuse the approval now. It is the same rules
   * `approveAndPlace` holds (`approvalChecks.ts`), read without a lock, so it can be a moment
   * out of date; the write decides. Null when the tenant is not registered. A demo slot is
   * blocked: there is no trial of a customer's to promote. `demoId` is the trial the request
   * names, when there is a request: one that is not the tenant's own is a blocker too.
   */
  async approvalReadinessOf(
    tenantId: string,
    estate?: EstateSettings,
    demoId?: string
  ): Promise<ApprovalReadiness | null> {
    const id = parseTenantId(tenantId);
    const settings = estate === undefined ? undefined : parseEstateSettings(estate);
    return this.run(async (tx) => {
      const [row] = await tx.select().from(tenantRegister).where(eq(tenantRegister.tenantId, id));
      if (row === undefined) return null;
      const checked = await checkedOf(tx, row);
      const [billing] = await tx.select().from(tenantBilling).where(eq(tenantBilling.tenantId, id));
      const view = billing === undefined ? null : deriveBillingView(billing);
      const payment = view?.paymentState ?? null;
      const base = {
        payment: payment ?? 'unpaid',
        billingReference: view?.billingReference ?? null,
        signIn: signInOf(checked),
      } as const;
      if (row.kind !== 'REAL') return { ...base, place: 'placed', blockers: ['no-trial'] };
      if (settings !== undefined && (await hasLeft(tx, row))) {
        return { ...base, place: 'placed', blockers: ['returned'] };
      }
      // A move is approved only while the trial's upgrade hold is open. Read here, before the
      // provisioning API is asked; the approval itself does not refuse it again.
      let holdOpen = true;
      if (demoId !== undefined && row.demoId !== null && demoId === row.demoId) {
        holdOpen = (await openHoldId(tx, demoId)) !== undefined;
      }
      const blockers: ApprovalBlocker[] = failedChecks(checked, payment, holdOpen).map((failure) =>
        blockerOf(failure, checked)
      );
      // With no estate settings nothing is allocated, so there is no capacity to read.
      let place: ApprovalReadiness['place'] = settings === undefined ? 'not-allocated' : 'placed';
      if (demoId !== undefined && row.demoId !== null && demoId !== row.demoId) {
        blockers.unshift('other-trial');
      }
      // A paid sign-up with no trial has none, so any trial a request names is not its own.
      if (demoId !== undefined && row.demoId === null && isPaidSignUp(checked)) {
        blockers.unshift('other-trial');
      }
      if (settings !== undefined && row.host === null) {
        place = (await choosePlace(tx, settings)) === undefined ? 'full' : 'free';
        if (place === 'full') blockers.push('no-free-place');
      }
      return { ...base, place, blockers };
    });
  }

  /**
   * Records the invoice reference and marks the tenant paid in one transaction, for the
   * console's single "mark paid and approve" action. Safe to repeat: the same call again writes
   * the same two values. The reference is checked as `setBillingReference` checks it, and a demo
   * slot or an unregistered tenant is refused as `setPaymentState` refuses it.
   */
  async markPaid(tenantId: string, reference: string): Promise<BillingView> {
    const id = parseTenantId(tenantId);
    const billingReference = parseBillingReference(reference);
    return this.run(async (tx) => {
      await assertBillable(tx, id);
      const [row] = await tx
        .insert(tenantBilling)
        .values({ tenantId: id, billingReference, paymentState: 'paid' })
        .onConflictDoUpdate({
          target: tenantBilling.tenantId,
          set: {
            billingReference,
            paymentState: 'paid',
            stateChangedAt: sql`CASE WHEN ${tenantBilling.paymentState} IS DISTINCT FROM 'paid' THEN now() ELSE ${tenantBilling.stateChangedAt} END`,
          },
        })
        .returning();
      return deriveBillingView(row!);
    });
  }

  /** One tenant's approvals, oldest first. */
  async approvalsOf(tenantId: string): Promise<RecordedApproval[]> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(approval)
        .where(eq(approval.tenantId, id))
        .orderBy(asc(approval.approvedAt), asc(approval.approvalId));
      return rows.map(deriveApproval);
    });
  }

  /** One tenant's settings and placement; null when it is not registered. */
  async settingsOf(tenantId: string): Promise<TenantSettingsView | null> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const [row] = await tx.select().from(tenantRegister).where(eq(tenantRegister.tenantId, id));
      return row ? deriveSettingsView(row) : null;
    });
  }

  /**
   * One tenant's history of settings and placement changes, oldest first: the
   * console's read. It writes nothing, and the owner role holds no privilege to.
   */
  async historyOf(tenantId: string): Promise<HistoryEntry[]> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(tenantHistory)
        .where(eq(tenantHistory.tenantId, id))
        .orderBy(asc(tenantHistory.changedAt), asc(tenantHistory.historyId));
      return rows.map(deriveHistoryEntry);
    });
  }

  /**
   * One tenant's identity as the register holds it; null when it is not
   * registered. It reads the row `registerTenant` wrote, so a caller can tell a
   * repeated registration from a conflicting one.
   */
  async registrationOf(tenantId: string): Promise<RegisteredTenant | null> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const [row] = await tx.select().from(tenantRegister).where(eq(tenantRegister.tenantId, id));
      return row
        ? {
            tenantId: row.tenantId,
            zitadelOrgId: row.zitadelOrgId,
            kind: parseTenantKind(row.kind),
            tenantName: row.tenantName,
          }
        : null;
    });
  }

  async listTenants(): Promise<TenantRegistration[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(tenantRegister)
        .orderBy(asc(tenantRegister.createdAt), asc(tenantRegister.tenantId));
      return rows.map((row) => ({
        tenantId: row.tenantId,
        zitadelOrgId: row.zitadelOrgId,
        kind: parseTenantKind(row.kind),
      }));
    });
  }

  /**
   * Each registered tenant that has a name, as that name and its id. The name
   * is the slug of the tenant's stack, which is the label a host's reports
   * carry, so this is how a host's reading finds its tenant. A tenant with no
   * name (a demo slot, tenant zero) is left out: nothing a host says can reach it.
   */
  async listTenantSlugs(): Promise<Array<{ slug: string; tenantId: string }>> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ tenantId: tenantRegister.tenantId, tenantName: tenantRegister.tenantName })
        .from(tenantRegister)
        .orderBy(asc(tenantRegister.createdAt), asc(tenantRegister.tenantId));
      return rows.flatMap((row) =>
        row.tenantName === null ? [] : [{ slug: row.tenantName, tenantId: row.tenantId }]
      );
    });
  }

  /**
   * Where each real tenant that has a name runs: its name, its host and the
   * first of the three ports its app host claimed for it (`app_host_port`: colour
   * a there, colour b one above, the health port two above), and nothing else.
   * This is the health collector's whole read of the register, so what it can
   * learn is as narrow as the three columns here: no id, no organisation, no
   * setting. A tenant with no name (a demo slot, tenant zero), no host or no
   * claimed port is left out: it cannot be addressed, so it is not read, and one
   * whose placement or port is cleared stops being read on the next run.
   */
  async listPlacedTenants(): Promise<Array<{ slug: string; host: string; port: number }>> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({
          tenantName: tenantRegister.tenantName,
          host: tenantRegister.host,
          port: tenantRegister.appHostPort,
        })
        .from(tenantRegister)
        .where(
          and(
            eq(tenantRegister.kind, 'REAL'),
            isNotNull(tenantRegister.tenantName),
            isNotNull(tenantRegister.host),
            isNotNull(tenantRegister.appHostPort)
          )
        )
        .orderBy(asc(tenantRegister.host), asc(tenantRegister.appHostPort));
      return rows.flatMap((row) =>
        row.tenantName === null || row.host === null || row.port === null
          ? []
          : [{ slug: row.tenantName, host: row.host, port: row.port }]
      );
    });
  }

  /**
   * Every register row the ring controller's export is built from, with what
   * the export needs to leave a departed or erased tenant out: whether the
   * tenant has left (`hasLeft`, the same rule placement uses) and the status of
   * its erasure request, if it filed one. It carries no name, slug or address.
   * The filter and the output are in `collector/ringRegister.ts`.
   */
  async listRingRegisterRows(): Promise<
    Array<{
      tenantId: string;
      kind: string;
      tier: string | null;
      host: string | null;
      uid: number | null;
      erasureStatus: string | null;
      departed: boolean;
    }>
  > {
    return this.run(async (tx) => {
      const rows = await tx
        .select({
          tenantId: tenantRegister.tenantId,
          kind: tenantRegister.kind,
          tier: tenantRegister.tier,
          host: tenantRegister.host,
          uid: tenantRegister.appHostUid,
          erasureStatus: tenantErasureRequest.status,
        })
        .from(tenantRegister)
        .leftJoin(tenantErasureRequest, eq(tenantErasureRequest.tenantId, tenantRegister.tenantId))
        .orderBy(asc(tenantRegister.tenantId));
      const out: Array<{
        tenantId: string;
        kind: string;
        tier: string | null;
        host: string | null;
        uid: number | null;
        erasureStatus: string | null;
        departed: boolean;
      }> = [];
      for (const row of rows) {
        out.push({ ...row, departed: await hasLeft(tx, row) });
      }
      return out;
    });
  }

  /**
   * Records the latest reading for one tenant from its colours' scrapes. The
   * mismatch date is the first reading of a continuing mismatch: a matching
   * reading clears it, a mismatching one keeps an earlier date, and a reading
   * that cannot tell leaves it as it was.
   */
  async recordReading(
    tenantId: string,
    scrapes: readonly string[],
    observedAt: Date
  ): Promise<void> {
    parseTenantId(tenantId);
    await this.writeReading(tenantId, deriveReading(scrapes), observedAt);
  }

  /**
   * Records the latest reading for one tenant from what each colour's health
   * check said (`deriveColourReading`), `null` for a colour that could not be
   * asked. It replaces the last reading either way, so a tenant that stops
   * answering cannot keep showing the last good one. It carries no version, so
   * it leaves the mismatch date as it was.
   */
  async recordColours(
    tenantId: string,
    states: ReadonlyArray<ColourState | null>,
    observedAt: Date
  ): Promise<void> {
    await this.writeReading(tenantId, deriveColourReading(states), observedAt);
  }

  private async writeReading(tenantId: string, reading: Reading, observedAt: Date): Promise<void> {
    const id = parseTenantId(tenantId);
    await this.run(async (tx) => {
      const [existing] = await tx
        .select({ mismatchSince: healthReading.mismatchSince })
        .from(healthReading)
        .where(eq(healthReading.tenantId, id))
        .for('update');
      let mismatchSince = existing?.mismatchSince ?? null;
      if (reading.versionMatch === true) mismatchSince = null;
      else if (reading.versionMatch === false) mismatchSince ??= observedAt;
      const values = {
        health: reading.health,
        reportedVersion: reading.reportedVersion,
        versionMatch: reading.versionMatch,
        mismatchSince,
        observedAt,
      };
      await tx
        .insert(healthReading)
        .values({ tenantId: id, ...values })
        .onConflictDoUpdate({ target: healthReading.tenantId, set: values });
    });
  }

  /**
   * Every registered tenant with its latest reading, null where none has been
   * recorded: the console's cross-tenant read.
   */
  async listHealth(): Promise<Array<{ tenantId: string; health: HealthView | null }>> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ register: tenantRegister, reading: healthReading })
        .from(tenantRegister)
        .leftJoin(healthReading, eq(healthReading.tenantId, tenantRegister.tenantId))
        .orderBy(asc(tenantRegister.createdAt), asc(tenantRegister.tenantId));
      return rows.map((row) => ({
        tenantId: row.register.tenantId,
        health: row.reading ? deriveHealthView(row.reading) : null,
      }));
    });
  }

  /**
   * Sets a real tenant's payment state, creating its billing record (with no
   * reference) if it has none. The state is parsed before a statement runs and
   * the table refuses one outside the list again. `stateChangedAt` moves only
   * when the state does, so setting the state a tenant already has changes
   * nothing. A tenant that is not registered is refused with
   * `TenantNotRegisteredError`, a demo slot with `TenantNotBillableError`.
   */
  async setPaymentState(tenantId: string, state: string): Promise<BillingView> {
    const id = parseTenantId(tenantId);
    const paymentState = parsePaymentState(state);
    return this.run(async (tx) => {
      await assertBillable(tx, id);
      try {
        const [row] = await tx
          .insert(tenantBilling)
          .values({ tenantId: id, paymentState })
          .onConflictDoUpdate({
            target: tenantBilling.tenantId,
            set: {
              paymentState,
              stateChangedAt: sql`CASE WHEN ${tenantBilling.paymentState} IS DISTINCT FROM excluded.payment_state THEN now() ELSE ${tenantBilling.stateChangedAt} END`,
            },
          })
          .returning();
        return deriveBillingView(row!);
      } catch (error) {
        // The register row went between the check and the write: the same refusal as a missing one.
        if (readDatabaseError(error)?.code === FOREIGN_KEY_VIOLATION) {
          throw new TenantNotRegisteredError();
        }
        throw error;
      }
    });
  }

  /**
   * Records, replaces or (given null) clears a real tenant's billing
   * reference: the opaque reference into the owner's invoicing tool. A value
   * that is not an opaque reference, a card-number-like one included, is
   * refused with `InvalidBillingReferenceError` before a statement runs and
   * again by the table. A tenant with no billing record is given one as
   * `unpaid`; an existing record keeps its payment state.
   */
  async setBillingReference(tenantId: string, reference: string | null): Promise<BillingView> {
    const id = parseTenantId(tenantId);
    const billingReference = reference === null ? null : parseBillingReference(reference);
    return this.run(async (tx) => {
      await assertBillable(tx, id);
      try {
        const [row] = await tx
          .insert(tenantBilling)
          .values({ tenantId: id, billingReference, paymentState: 'unpaid' })
          .onConflictDoUpdate({ target: tenantBilling.tenantId, set: { billingReference } })
          .returning();
        return deriveBillingView(row!);
      } catch (error) {
        if (readDatabaseError(error)?.code === FOREIGN_KEY_VIOLATION) {
          throw new TenantNotRegisteredError();
        }
        throw error;
      }
    });
  }

  /** One tenant's billing record; null when it has none. */
  async billingOf(tenantId: string): Promise<BillingView | null> {
    const id = parseTenantId(tenantId);
    return this.run(async (tx) => {
      const [row] = await tx.select().from(tenantBilling).where(eq(tenantBilling.tenantId, id));
      return row ? deriveBillingView(row) : null;
    });
  }

  /** Every billing record, by tenant id: the console's read. It writes nothing. */
  async listBilling(): Promise<BillingView[]> {
    return this.run(async (tx) => {
      const rows = await tx.select().from(tenantBilling).orderBy(asc(tenantBilling.tenantId));
      return rows.map(deriveBillingView);
    });
  }

  /** Every overdue tenant, the longest overdue first: the console's list. */
  async listOverdue(): Promise<BillingView[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(tenantBilling)
        .where(eq(tenantBilling.paymentState, 'overdue'))
        .orderBy(asc(tenantBilling.stateChangedAt), asc(tenantBilling.tenantId));
      return rows.map(deriveBillingView);
    });
  }

  /**
   * Replaces a tenant's support-access reading with what the host's read-only
   * report said at `observedAt`. A state or lane outside the closed lists is
   * refused before a statement runs, and the table refuses it again.
   */
  async recordSupportAccess(
    tenantId: string,
    reading: SupportAccessReading,
    observedAt: Date
  ): Promise<void> {
    const id = parseTenantId(tenantId);
    assertSupportReading(reading);
    const values = {
      state: reading.state,
      lane: reading.lane,
      grantedAt: reading.grantedAt,
      deadlineAt: reading.deadline,
      observedAt,
    };
    await this.run(async (tx) => {
      await tx
        .insert(supportAccessReading)
        .values({ tenantId: id, ...values })
        .onConflictDoUpdate({ target: supportAccessReading.tenantId, set: values });
    });
  }

  /**
   * Every support-access request: open ones first, then dealt-with ones, each
   * group oldest first. The console's queue; it has no paging.
   */
  async listSupportRequests(): Promise<SupportRequestView[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(supportAccessRequest)
        .orderBy(
          desc(sql`${supportAccessRequest.status} = 'open'`),
          asc(supportAccessRequest.requestedAt),
          asc(supportAccessRequest.tenantId)
        );
      return rows.map((row) => ({
        tenantId: row.tenantId,
        requestedAt: row.requestedAt,
        status: row.status as SupportRequestStatus,
      }));
    });
  }

  /**
   * How many Professional enquiries the tenant portal has sent, across every
   * tenant. One row per enquiry sent; the console shows this count and nothing
   * about the enquiries themselves.
   */
  async countProfessionalEnquiries(): Promise<number> {
    return this.run(async (tx) => {
      const rows = await tx.select({ count: sql<number>`count(*)::int` }).from(professionalEnquiry);
      return rows[0]?.count ?? 0;
    });
  }

  /**
   * Marks a tenant's open request dealt with. It returns whether one was open:
   * a second call, or a tenant that never asked, changes nothing and returns
   * false. The row stays; nothing deletes a request.
   */
  async markSupportRequestDealtWith(tenantId: string): Promise<boolean> {
    const id = parseTenantId(tenantId);
    const changed = await this.run((tx) =>
      tx
        .update(supportAccessRequest)
        .set({ status: 'dealt_with' })
        .where(and(eq(supportAccessRequest.tenantId, id), eq(supportAccessRequest.status, 'open')))
        .returning({ tenantId: supportAccessRequest.tenantId })
    );
    return changed.length > 0;
  }

  /**
   * Every open upgrade hold, oldest first, with its customer's name, the trial's slot and the time it was
   * asked for. Read only: the owner sees a hold and cannot change one.
   */
  async openHolds(): Promise<OpenHold[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({
          holdId: demoUpgradeHold.holdId,
          demoId: demoUpgradeHold.demoId,
          tenantId: demoUpgradeHold.tenantId,
          kind: demoUpgradeHold.kind,
          recordedAt: demoUpgradeHold.recordedAt,
        })
        .from(demoUpgradeHold);
      const released = new Set(rows.filter((r) => r.kind === 'released').map((r) => r.holdId));
      const open = rows
        .filter((r) => r.kind === 'held' && !released.has(r.holdId))
        .sort(
          (a, b) =>
            a.recordedAt.getTime() - b.recordedAt.getTime() ||
            (a.holdId < b.holdId ? -1 : a.holdId > b.holdId ? 1 : 0)
        );
      if (open.length === 0) return [];
      const tenantIds = open.map((r) => r.tenantId);
      const demoIds = open.map((r) => r.demoId);
      const names = await tx
        .select({ tenantId: tenantRegister.tenantId, tenantName: tenantRegister.tenantName })
        .from(tenantRegister)
        .where(inArray(tenantRegister.tenantId, tenantIds));
      // The owner reads a slot only through portal.held_demo_slots (migration 0040): no read of the slot table.
      const slots = (
        await tx.execute(
          sql`SELECT demo_id, slot FROM portal.held_demo_slots(${`{${demoIds.join(',')}}`}::uuid[])`
        )
      ).rows as { demo_id: string; slot: number }[];
      const nameOf = new Map(names.map((n) => [n.tenantId, n.tenantName]));
      const slotOf = new Map(slots.map((s) => [s.demo_id, s.slot]));
      return open.map((r) => ({
        holdId: r.holdId,
        demoId: r.demoId,
        tenantId: r.tenantId,
        customer: nameOf.get(r.tenantId) ?? null,
        slot: slotOf.get(r.demoId) ?? null,
        askedAt: r.recordedAt,
      }));
    });
  }

  /**
   * Every tenant erasure request: those still waiting for their key to be
   * destroyed first, then the rest, each group oldest first. The console's
   * read; it has no paging.
   */
  async listErasureRequests(): Promise<ErasureRequestView[]> {
    return this.run(async (tx) => {
      const rows = await tx
        .select()
        .from(tenantErasureRequest)
        .orderBy(
          desc(sql`${tenantErasureRequest.status} <> 'key_destroyed'`),
          asc(tenantErasureRequest.requestedAt),
          asc(tenantErasureRequest.tenantId)
        );
      return rows.flatMap((row) => {
        const view = deriveErasureView(row);
        return view.state === 'none' ? [] : [{ tenantId: row.tenantId, view }];
      });
    });
  }

  /**
   * How many erasures are still to be carried out, and the oldest moment one was
   * asked for: the requests still waiting, and what is owed to customers who were
   * never approved. A count and a moment, never whose. It reads the records
   * themselves, so no job that failed or never ran can hide one.
   */
  async erasuresWaiting(): Promise<{ readonly count: number; readonly oldest: Date | null }> {
    return this.run(async (tx) => {
      const result = await tx.execute(sql`
        SELECT count(*)::integer AS waiting,
               (extract(epoch FROM min(w.requested_at)) * 1000)::text AS oldest_ms
          FROM (SELECT e.requested_at FROM portal.tenant_erasure_request AS e
                 WHERE e.status = 'requested'
                UNION ALL
                SELECT o.requested_at FROM portal.erasure_owed AS o) AS w`);
      const row = result.rows[0] as { waiting: number; oldest_ms: string | null } | undefined;
      if (row === undefined) throw new Error('the count of waiting erasures returned no row');
      return {
        count: Number(row.waiting),
        oldest: row.oldest_ms === null ? null : new Date(Math.floor(Number(row.oldest_ms))),
      };
    });
  }

  /**
   * Records that a tenant's backup key has been destroyed, at the database's
   * clock. It moves a `requested` row and nothing else: a tenant that never
   * asked, and a request already recorded, change nothing and return false, so
   * a tenant that did not ask to be erased can never be shown as erased and the
   * first recorded moment is never overwritten. The caller holds the proof (the
   * erase command's own green line); this method cannot check it, and the
   * console's recorder is the only caller.
   */
  async recordKeyDestroyed(tenantId: string): Promise<boolean> {
    const id = parseTenantId(tenantId);
    // The same transaction nulls the identifying values in the tenant's settings
    // history (migration 0025), so no key-destroyed record exists without it. A
    // request that moved nothing erases nothing.
    return this.run(async (tx) => {
      const changed = await tx
        .update(tenantErasureRequest)
        .set({ status: 'key_destroyed', keyDestroyedAt: sql`now()` })
        .where(
          and(eq(tenantErasureRequest.tenantId, id), eq(tenantErasureRequest.status, 'requested'))
        )
        .returning({ tenantId: tenantErasureRequest.tenantId });
      if (changed.length === 0) return false;
      await tx.execute(sql`SELECT portal.erase_tenant_history(${id}::uuid)`);
      return true;
    });
  }

  /**
   * Frees the sign-ups nobody approved or paid for in 30 days, or that asked to be erased, so their
   * names and places can be taken again (`portal.expire_signups`). `approved` lists every tenant the
   * owner has approved: those are kept, and the list can only keep a sign-up, never let one go. The
   * 30-day term is set once, inside the function. `freed` is how many sign-ups were removed;
   * `heldBack` how many were old enough and kept, because another record names them, their account
   * already names a real identity organisation, or an invoice reference or an overdue mark says that
   * money may be owed.
   */
  async expireSignups(
    approved: readonly string[]
  ): Promise<{ readonly freed: number; readonly heldBack: number }> {
    for (const id of approved) {
      if (!UUID_PATTERN.test(id))
        throw new TypeError('expireSignups: an approved id is not a UUID');
    }
    // One bound value, read as a uuid array: drizzle would otherwise split an array into parameters.
    const list = `{${approved.join(',')}}`;
    return this.run(async (tx) => {
      const result = await tx.execute(
        sql`SELECT freed, held_back FROM portal.expire_signups(${list}::uuid[])`
      );
      const row = result.rows[0] as { freed: number; held_back: number } | undefined;
      if (row === undefined) throw new Error('portal.expire_signups returned no row');
      return { freed: Number(row.freed), heldBack: Number(row.held_back) };
    });
  }

  /**
   * Erases the record of each trial that ended 30 days ago and whose person did not become a
   * customer (`portal.erase_ended_trials`, migration 0046). The term is set once, inside the
   * function, and this method passes nothing, so it cannot be shortened from here. `erased` is
   * how many records this run erased; `heldBack` how many were old enough and kept, because the
   * trial's site may still be there or another record names the trial.
   */
  async eraseEndedTrials(): Promise<{ readonly erased: number; readonly heldBack: number }> {
    return this.run(async (tx) => {
      const result = await tx.execute(
        sql`SELECT erased, held_back FROM portal.erase_ended_trials()`
      );
      const row = result.rows[0] as { erased: number; held_back: number } | undefined;
      if (row === undefined) throw new Error('portal.erase_ended_trials returned no row');
      return { erased: Number(row.erased), heldBack: Number(row.held_back) };
    });
  }

  /**
   * How many trial records were erased in all, how many the latest run held back, and when
   * that run was; null when none has run. Counts alone: nothing says whose they were.
   */
  async trialErasures(): Promise<{
    readonly erased: number;
    readonly heldBack: number;
    readonly ranAt: Date | null;
  }> {
    return this.run(async (tx) => {
      const days = await tx.select().from(trialErasureDay).orderBy(desc(trialErasureDay.day));
      return {
        erased: days.reduce((sum, day) => sum + day.erased, 0),
        heldBack: days[0]?.heldBack ?? 0,
        ranAt: days[0]?.ranAt ?? null,
      };
    });
  }

  /** Every demo with its current state, term and hostname: the console's read. It writes nothing. */
  listDemos(): Promise<DemoSummary[]> {
    return this.run(listDemos);
  }

  /** The trials running now (latest row LIVE or EXTENDED), by demo id: the owner's stop list. A read, it writes nothing. */
  async runningDemos(): Promise<DemoSummary[]> {
    return this.run(async (tx) =>
      (await listDemos(tx)).filter((demo) => RUNNING_STATES.includes(demo.state))
    );
  }

  /**
   * Records the owner's stop of one trial: one row per demo, so a second stop of the same trial
   * changes nothing. It writes the stop request and nothing else; the stop worker acts on it.
   */
  async requestDemoStop(demoId: string): Promise<void> {
    if (!UUID_PATTERN.test(demoId))
      throw new TypeError('requestDemoStop: the demo id is not a UUID');
    await this.run(async (tx) => {
      // A trial held for an upgrade is not stopped: the refusal is written in the same transaction
      // as the hold check, under the hold's lock, so no stop lands while a hold is open.
      await lockDemoHold(tx, demoId);
      if ((await openHoldId(tx, demoId)) !== undefined) throw new UpgradeHoldRefusedError('held');
      await tx.insert(demoStopRequest).values({ demoId }).onConflictDoNothing();
    });
  }

  /**
   * Gives one running trial no end date: the reaper then leaves it until the owner stops it.
   * One row per demo, so asking twice changes nothing. The check and the write run under the
   * demo's hold lock, which the reaper takes before it expires a trial, so the two cannot cross.
   *
   * @throws TrialNotRunningError when the demo is not LIVE or EXTENDED
   */
  async giveNoEndDate(demoId: string): Promise<void> {
    if (!UUID_PATTERN.test(demoId)) throw new TypeError('giveNoEndDate: the demo id is not a UUID');
    await this.run(async (tx) => {
      await lockDemoHold(tx, demoId);
      const latest = await latestEvent(tx, demoId);
      if (latest === undefined || !RUNNING_STATES.includes(latest.toState)) {
        throw new TrialNotRunningError(demoId);
      }
      await tx.insert(demoOpenTerm).values({ demoId }).onConflictDoNothing();
    });
  }

  /** The demos the owner has given no end date: a read, it writes nothing. */
  noEndDateDemoIds(): Promise<Set<string>> {
    return this.run(async (tx) => {
      const rows = await tx.select({ demoId: demoOpenTerm.demoId }).from(demoOpenTerm);
      return new Set(rows.map((row) => row.demoId));
    });
  }

  /**
   * The demos whose trial has an upgrade hold open. Such a trial is never stopped, so the console
   * shows it as not stoppable. A read: the owner role reads the hold table's columns it needs.
   */
  async heldDemoIds(): Promise<Set<string>> {
    const holds = await this.openHolds();
    return new Set(holds.map((hold) => hold.demoId));
  }

  /**
   * The demos whose tenant has a move approval, live or ended. A trial that has one is never
   * stopped, so the console shows it as not stoppable. A read: it reads the register's demo and
   * the approval's tenant, both of which the owner role may read.
   */
  movedDemoIds(): Promise<Set<string>> {
    return this.run(async (tx) => {
      const rows = await tx
        .select({ demoId: tenantRegister.demoId })
        .from(tenantRegister)
        .innerJoin(moveApproval, eq(moveApproval.tenantId, tenantRegister.tenantId));
      return new Set(rows.flatMap((row) => (row.demoId === null ? [] : [row.demoId])));
    });
  }

  /** How many demos are on the waiting list now: a read, it writes nothing. */
  waitingCount(): Promise<number> {
    return this.run((tx) => countDemosIn(tx, ['WAITING']));
  }

  /** One demo's history, oldest transition first. */
  demoHistory(demoId: string): Promise<DemoEventView[]> {
    return this.run((tx) => eventsOf(tx, demoId));
  }

  /** The label allocated to a demo; null before it has one. */
  demoHostname(demoId: string): Promise<string | null> {
    return this.run((tx) => hostnameOf(tx, demoId));
  }

  /** Every demo request, oldest first. */
  listRequests(): Promise<DemoRequestView[]> {
    return this.run(listRequests);
  }

  /** One demo's request; undefined when there is none. */
  demoRequest(demoId: string): Promise<DemoRequestView | undefined> {
    return this.run((tx) => requestOf(tx, demoId));
  }

  /** The hostname register in full, each label with its retirement when it has one. */
  listHostnames(): Promise<HostnameView[]> {
    return this.run(listHostnames);
  }

  /**
   * Publishes the next version of a document. The version number is the
   * previous one plus one. A sub-processor list version must name at least one
   * entry and carries a notice period of at least `SUBPROCESSOR_NOTICE_DAYS`
   * (the default); it takes effect no earlier than the moment
   * of publication plus that notice. The moment of publication is the
   * database's own clock, set by the column default and never taken from the
   * caller, and the table refuses an earlier effective date, so a new entry is
   * not in force inside its notice however the call is made.
   */
  async publishDocument(input: {
    kind: DocumentKind;
    title: string;
    body: string;
    entries?: SubprocessorEntry[];
    effectiveAt: Date;
    noticeDays?: number;
  }): Promise<DocumentView> {
    const entries = input.entries ?? [];
    const isList = input.kind === 'subprocessors';
    const noticeDays = input.noticeDays ?? (isList ? SUBPROCESSOR_NOTICE_DAYS : 0);
    if (isList && entries.length === 0) {
      throw new InvalidPublicationError('a sub-processor list version names its entries');
    }
    if (!isList && entries.length > 0) {
      throw new InvalidPublicationError('only the sub-processor list carries entries');
    }
    if (isList && noticeDays < SUBPROCESSOR_NOTICE_DAYS) {
      throw new InvalidPublicationError(
        `a sub-processor list version carries a notice of at least ${SUBPROCESSOR_NOTICE_DAYS} days`
      );
    }
    return this.run(async (tx) => {
      const [latest] = await tx
        .select({ version: documentVersion.version })
        .from(documentVersion)
        .where(eq(documentVersion.kind, input.kind))
        .orderBy(desc(documentVersion.version))
        .limit(1);
      const inserted = await tx
        .insert(documentVersion)
        .values({
          kind: input.kind,
          version: (latest?.version ?? 0) + 1,
          title: input.title,
          body: input.body,
          entries,
          effectiveAt: input.effectiveAt,
          noticeDays,
        })
        .returning()
        .catch((error: unknown) => {
          if (isNoticeRefusal(error)) {
            throw new InvalidPublicationError(
              'a new sub-processor entry is not effective inside its notice period'
            );
          }
          throw error;
        });
      return deriveDocumentView(inserted[0]!);
    });
  }
}

/** What the checks read of a register row: its facts, and the key its account holds. */
async function checkedOf(tx: Tx, row: typeof tenantRegister.$inferSelect): Promise<CheckedTenant> {
  const [held] = await tx
    .select({ signupKey: account.signupKey })
    .from(account)
    .where(eq(account.accountId, row.accountId));
  // A trial the sign-up's key names that has not ended, and was not linked at sign-up. Ended means
  // failed, killed, purged or promoted; a trial with no state yet is open.
  const unlinked = await tx.execute(sql`
    SELECT 1
    FROM portal.demo_request r
    JOIN portal.account a
      ON a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')
    WHERE a.account_id = ${row.accountId}
      AND COALESCE(
        (SELECT e.to_state FROM portal.demo_state_event e
          WHERE e.demo_id = r.demo_id ORDER BY e.sequence DESC LIMIT 1),
        'VERIFIED'
      ) <> ALL (ARRAY['FAILED', 'KILLED', 'PURGED', 'PROMOTED']::text[])
    LIMIT 1`);
  return {
    tenantName: row.tenantName,
    zitadelOrgId: row.zitadelOrgId,
    slot: row.slot,
    signupKey: held?.signupKey ?? null,
    demoId: row.demoId,
    unlinkedTrialOpen: row.demoId === null && unlinked.rows.length > 0,
  };
}

/** The tenant's payment state, or null when it has no billing record: that is unpaid. */
async function paymentOf(tx: Tx, tenantId: string): Promise<PaymentState | null> {
  const [billing] = await tx
    .select({ state: tenantBilling.paymentState })
    .from(tenantBilling)
    .where(eq(tenantBilling.tenantId, tenantId));
  return billing === undefined ? null : parsePaymentState(billing.state);
}

/**
 * Whether the tenant has left: its departure approval is recorded, or it holds
 * no host now but the history shows it once did. A tenant approved while the
 * estate was full has neither, so it is still placed when a place opens.
 */
async function hasLeft(
  tx: Tx,
  row: Pick<typeof tenantRegister.$inferSelect, 'tenantId' | 'host'>
): Promise<boolean> {
  const [departing] = await tx
    .select({ approvalId: approval.approvalId })
    .from(approval)
    .where(and(eq(approval.tenantId, row.tenantId), arrayContains(approval.scopes, ['departure'])))
    .limit(1);
  if (departing !== undefined) return true;
  if (row.host !== null) return false;
  const [held] = await tx
    .select({ historyId: tenantHistory.historyId })
    .from(tenantHistory)
    .where(and(eq(tenantHistory.tenantId, row.tenantId), eq(tenantHistory.field, 'host')))
    .limit(1);
  return held !== undefined;
}

/** An approval, and where its tenant runs and what the controller plans it from. */
function placedView(
  recorded: RecordedApproval,
  row: typeof tenantRegister.$inferSelect
): ApprovedAndPlaced {
  return {
    approval: recorded,
    placement: deriveSettingsView(row).placement,
    facts: deriveFactsView(row),
  };
}

/**
 * The first listed host with room and the number its next tenant takes, or
 * undefined when every host is at its limit. Capacity counts the register's
 * occupied rows for the host; the number comes from `highestSlotEver`, so the
 * two never share an answer.
 */
async function choosePlace(
  tx: Tx,
  settings: EstateSettings
): Promise<{ host: string; slot: number } | undefined> {
  for (const host of settings.hosts) {
    const [counted] = await tx
      .select({ occupied: sql<number>`count(*)::int` })
      .from(tenantRegister)
      .where(eq(tenantRegister.host, host));
    if ((counted?.occupied ?? 0) >= settings.perHostLimit) continue;
    return { host, slot: (await highestSlotEver(tx, host)) + 1 };
  }
  return undefined;
}

/**
 * The highest slot number ever recorded for `host`, or 0 when none was, so the
 * first customer is 1 and slot 0 stays the estate's own.
 *
 * It reads the history, which keeps every number a host ever gave out, and also
 * the register's current rows. A slot row in the history names no host, so a
 * number counts for the host when its tenant's history says it was ever on that
 * host, or when the erasure step has since nulled that tenant's host values (it
 * keeps the slot values): a tenant whose host can no longer be read counts for
 * every host. That can skip a number; it can never reissue one.
 */
async function highestSlotEver(tx: Tx, host: string): Promise<number> {
  const result = await tx.execute<{ highest: number }>(sql`
    SELECT GREATEST(
      COALESCE((SELECT max(r.slot) FROM portal.tenant_register AS r WHERE r.host = ${host}), 0),
      COALESCE((
        SELECT max(s.value::integer)
          FROM (
            SELECT h.new_value AS value, h.tenant_id FROM portal.tenant_history AS h WHERE h.field = 'slot'
            UNION ALL
            SELECT h.old_value, h.tenant_id FROM portal.tenant_history AS h WHERE h.field = 'slot'
          ) AS s
         WHERE s.value IS NOT NULL
           AND s.tenant_id IN (
             SELECT h.tenant_id FROM portal.tenant_history AS h
              WHERE h.field = 'host'
                AND (h.new_value = ${host} OR h.old_value = ${host} OR h.values_erased)
           )
      ), 0)
    )::integer AS highest`);
  const highest = result.rows[0]?.highest;
  if (typeof highest !== 'number') throw new Error('the highest slot was not read');
  return highest;
}

/**
 * An opaque storage name: 128 random bits as base64url, drawn again when it
 * would start with `-` or `_` (the register's shape rule wants a letter or digit
 * first) or `acceptable` refuses it.
 */
function mintOpaque(acceptable: (folder: string) => boolean): string {
  const shape = new RegExp(OPAQUE_NAME_PATTERN);
  return mintMediaFolder((folder) => shape.test(folder) && acceptable(folder));
}

/** A register row as the console reads its settings and placement. */
function deriveSettingsView(row: typeof tenantRegister.$inferSelect): TenantSettingsView {
  return {
    tenantId: row.tenantId,
    tier: row.tier === null ? null : parseTier(row.tier),
    limits: {
      storageMb: row.limitStorageMb,
      monthlyMail: row.limitMonthlyMail,
      memoryMb: row.limitMemoryMb,
    },
    mailIdentity:
      row.mailDomain === null || row.mailDkimSelector === null
        ? null
        : { domain: row.mailDomain, dkimSelector: row.mailDkimSelector },
    federationEnabled: row.federationEnabled,
    placement: parsePlacement({
      ring: row.ring as TenantPlacement['ring'],
      host: row.host,
      slot: row.slot,
    }),
  };
}

/** A register row as the controller's facts. */
function deriveFactsView(row: typeof tenantRegister.$inferSelect): ProvisioningFacts {
  return {
    appHostPort: row.appHostPort,
    appHostUid: row.appHostUid,
    stateFolder: row.stateFolder,
    mediaFolder: row.mediaFolder,
    mediaBucket: row.mediaBucket,
    imageDigest: row.imageDigest,
    mailEnabled: row.mailEnabled,
    backupsEnabled: row.backupsEnabled,
    mediaMode: parseMediaMode(row.mediaMode),
  };
}

/** Refuses a tenant that is not registered or is a demo slot: only a real tenant is billed. */
async function assertBillable(tx: Tx, tenantId: string): Promise<void> {
  const [row] = await tx
    .select({ kind: tenantRegister.kind })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantId, tenantId));
  if (row === undefined) throw new TenantNotRegisteredError();
  if (row.kind !== 'REAL') throw new TenantNotBillableError();
}

/** Whether the database refused a row for taking effect inside its notice. */
function isNoticeRefusal(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; constraint?: string } } | null)?.cause;
  return cause?.code === '23514' && cause.constraint === 'document_version_notice_elapsed';
}
