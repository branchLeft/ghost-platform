import { and, asc, desc, eq, gt, lte, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { bind, connect, enterRole, type PortalDb, type Tx } from '../db.js';
import { deriveBillingView, type BillingView } from '../billing.js';
import { deriveHealthView } from '../healthView.js';
import { normaliseAcceptedClaim } from '../acceptedIdentity.js';
import type { HealthView } from '../reading.js';
import {
  ACCEPTABLE_KINDS,
  DOCUMENT_KINDS,
  NotCurrentVersionError,
  TermsNotAcceptedError,
  deriveAcceptanceView,
  deriveDocumentView,
  pendingDocuments,
  type AcceptanceView,
  type DocumentKind,
  type DocumentView,
  type UpcomingView,
} from '../documents.js';
import {
  COMMENT_CHECKS,
  InvalidSettingError,
  SENSITIVITIES,
  UnknownCheckError,
  deriveSavedSettings,
  type CommentCheck,
  type CommentSettingChange,
  type SavedModerationSettings,
  type Sensitivity,
} from '../moderation.js';
import {
  CustomDomainNotAllowedError,
  CustomDomainNotRequestedError,
  CustomDomainTakenError,
  assertOutsideOwnedDomains,
  newVerificationToken,
  normaliseCustomDomain,
  verificationRecordName,
  verificationRecordValue,
  type ConnectedDomainView,
  type CustomDomainView,
  type PendingDomainView,
} from '../customDomain.js';
import {
  DomainProofInvalidError,
  isFreshProof,
  isIssuedProof,
  type DomainProof,
} from '../domainCheck.js';
import { FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, readDatabaseError } from '../databaseError.js';
import {
  InvalidQueueItemError,
  deriveQueueItem,
  validateHold,
  type ContentSource,
  type HoldRequest,
  type ItemStatus,
  type OpenedItem,
  type QueueItemView,
} from '../moderationQueue.js';
import {
  connectedDomain,
  customDomainRequest,
  documentAcceptance,
  documentVersion,
  healthReading,
  moderationItem,
  tenantBilling,
  moderationSetting,
  professionalEnquiry,
  supportAccessReading,
  supportAccessRequest,
  demoUpgradeHold,
  tenantErasureRequest,
  tenantRegister,
} from '../schema.js';
import {
  demoUpgradeHoldInsert,
  endHold,
  lockDemoHold,
  openHoldsOfTenant,
  refusalOf,
  type ReleaseReason,
  UpgradeHoldRefusedError,
} from '../upgradeHold.js';
import { randomUUID } from 'node:crypto';
import {
  deriveSupportAccessView,
  type SupportAccessView,
  type SupportRequestStatus,
} from '../supportAccess.js';
import { deriveErasureView, type ErasureView } from '../tenantErasure.js';
import { parseTenantId } from '../tenantId.js';
import { parseChangedBy } from '../tenantSettings.js';
import { assertBindingIntact } from './binding.js';
import { parseTenantKind, type TenantKind } from '../tenantKind.js';
import { pendingOrganisationFor } from '../signup.js';
import { bindTenant, type TenantScope } from './scope.js';
import { FederationNotAvailableError } from './federation.js';

/** The key that lets one tenant hold a connected domain at a time. */
const CONNECTED_FQDN_KEY = 'connected_domain_pkey';

function derivePendingView(row: typeof customDomainRequest.$inferSelect): PendingDomainView {
  return {
    state: 'pending',
    fqdn: row.fqdn,
    verificationToken: row.verificationToken,
    recordName: verificationRecordName(row.fqdn),
    recordValue: verificationRecordValue(row.verificationToken),
    requestedAt: row.requestedAt,
  };
}

function deriveConnectedView(row: typeof connectedDomain.$inferSelect): ConnectedDomainView {
  return { state: 'connected', fqdn: row.fqdn, connectedAt: row.connectedAt };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TenantRegistration {
  tenantId: string;
  zitadelOrgId: string;
  kind: TenantKind;
}

/** A bound tenant with no register row: its kind cannot be known. */
export class TenantNotRegisteredError extends Error {
  constructor() {
    super('the bound tenant has no register row');
    this.name = 'TenantNotRegisteredError';
  }
}

/**
 * The tenant-facing handle on storage. Every statement it runs is issued as
 * the `portal_tenant` role with the scope's tenant bound in the transaction;
 * row-level security on every tenant table does the filtering, and an
 * unbound statement is refused by the database.
 */
export class TenantDb {
  private readonly db: PortalDb;

  constructor(pool: Pool) {
    this.db = connect(pool);
  }

  /**
   * Runs `work` in one transaction as `portal_tenant` with the scope's tenant
   * bound. Before the commit the binding is confirmed intact (`assertBindingIntact`):
   * work that rebinds the session or leaves the role is refused with
   * `TenantBindingChangedError`, and the transaction rolls back whole.
   */
  run<T>(scope: TenantScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_tenant');
      await bind(tx, 'portal.tenant_id', scope.tenantId);
      const result = await work(tx);
      await assertBindingIntact(tx, scope);
      return result;
    });
  }

  /**
   * The bound tenant's own register row. A stored kind outside the recognised
   * list is refused with `InvalidTenantKindError`, never passed on.
   */
  async ownRegistration(scope: TenantScope): Promise<TenantRegistration | null> {
    const rows = await this.run(scope, (tx) => tx.select().from(tenantRegister));
    const row = rows[0];
    return row
      ? {
          tenantId: row.tenantId,
          zitadelOrgId: row.zitadelOrgId,
          kind: parseTenantKind(row.kind),
        }
      : null;
  }

  /**
   * The bound tenant's kind, read from its own register row: the one source
   * of whether it is a real tenant or a demo slot. There is no default. A
   * scope with no register row, or a stored value outside the recognised
   * list, throws (`TenantNotRegisteredError`, `InvalidTenantKindError`)
   * instead of answering as either kind.
   */
  async ownKind(scope: TenantScope): Promise<TenantKind> {
    const own = await this.ownRegistration(scope);
    if (own === null) throw new TenantNotRegisteredError();
    return own.kind;
  }

  /**
   * The trial the bound tenant came from, or null when it came from none: what an approval of its
   * promotion would promote. The database links it at sign-up; a demo slot is nobody's, so null.
   */
  async ownTrial(scope: TenantScope): Promise<string | null> {
    const rows = await this.run(scope, (tx) =>
      tx.select({ kind: tenantRegister.kind, demoId: tenantRegister.demoId }).from(tenantRegister)
    );
    const row = rows[0];
    if (row === undefined) throw new TenantNotRegisteredError();
    return parseTenantKind(row.kind) === 'REAL' ? row.demoId : null;
  }

  /**
   * Opens a hold on the bound tenant's own trial, before the provisioning API is asked for
   * the upgrade. One transaction under the demo's hold lock writes this press's own `held` row.
   * The database refuses when the demo is no longer LIVE or EXTENDED, or an erasure is
   * requested (`too-late`).
   *
   * @throws UpgradeHoldRefusedError with `too-late` or `not-a-trial`
   */
  async holdForUpgrade(scope: TenantScope): Promise<{ holdId: string; created: boolean }> {
    return this.run(scope, async (tx) => {
      const [register] = await tx.select({ demoId: tenantRegister.demoId }).from(tenantRegister);
      if (register === undefined || register.demoId === null) {
        throw new UpgradeHoldRefusedError('not-a-trial');
      }
      const demoId = register.demoId;
      // M1: each press writes its own hold and releases only that one, so a second press never
      // shares or ends another press's hold.
      await lockDemoHold(tx, demoId);
      const holdId = randomUUID();
      try {
        await tx.insert(demoUpgradeHoldInsert).values({
          holdEventId: holdId,
          holdId,
          demoId,
          tenantId: scope.tenantId,
          kind: 'held',
        });
      } catch (error) {
        throw refusalOf(error) ?? error;
      }
      return { holdId, created: true };
    });
  }

  /**
   * Ends the bound tenant's own hold with a named reason. Only `controller-not-recorded` is
   * written from here; the promotion reason is the database's, on the controller's mark. A
   * hold already ended is left as it is.
   */
  async releaseHold(
    scope: TenantScope,
    holdId: string,
    reason: Extract<ReleaseReason, 'controller-not-recorded'>
  ): Promise<void> {
    await this.run(scope, async (tx) => {
      const [held] = await tx
        .select({ demoId: demoUpgradeHold.demoId, tenantId: demoUpgradeHold.tenantId })
        .from(demoUpgradeHold)
        .where(eq(demoUpgradeHold.holdEventId, holdId));
      if (held === undefined) throw new UpgradeHoldRefusedError('not-a-trial');
      await endHold(tx, { holdId, demoId: held.demoId }, held.tenantId, reason);
    });
  }

  /**
   * The bound tenant's own latest health and version reading, or null when
   * none has been recorded. Row-level isolation limits the read to the bound
   * tenant.
   */
  async ownHealth(scope: TenantScope): Promise<HealthView | null> {
    const rows = await this.run(scope, (tx) => tx.select().from(healthReading));
    const row = rows[0];
    return row ? deriveHealthView(row) : null;
  }

  /**
   * The bound tenant's billing record: its opaque reference and payment state.
   * Null when the owner has recorded none. Row-level isolation limits the read
   * to the bound tenant, and the tenant role cannot write it.
   */
  async ownBilling(scope: TenantScope): Promise<BillingView | null> {
    const rows = await this.run(scope, (tx) => tx.select().from(tenantBilling));
    const row = rows[0];
    return row ? deriveBillingView(row) : null;
  }

  /**
   * The bound tenant's support-access state at `now`. With no reading, a
   * stale one or one dated ahead, the answer is `unknown`; `closed` comes only
   * from a fresh reading that says so. Row-level isolation limits the read to
   * the bound tenant, and the tenant role cannot write it.
   */
  async ownSupportAccess(scope: TenantScope, now: Date): Promise<SupportAccessView> {
    const rows = await this.run(scope, (tx) => tx.select().from(supportAccessReading));
    return deriveSupportAccessView(rows[0] ?? null, now);
  }

  /**
   * Records the bound tenant's request for support access: its own row, with
   * the database's clock and no text. A second request while one is pending
   * records nothing and returns false; once the owner has dealt with it a new
   * request is filed, and the old row stays. The request opens nothing.
   */
  async requestSupportAccess(scope: TenantScope): Promise<boolean> {
    const inserted = await this.run(scope, (tx) =>
      tx
        .insert(supportAccessRequest)
        .values({ tenantId: scope.tenantId })
        .onConflictDoNothing()
        .returning({ tenantId: supportAccessRequest.tenantId })
    );
    return inserted.length > 0;
  }

  /**
   * Records the bound tenant's own request to erase its whole site: its own
   * row, with the database's clock and no text. A tenant has one such row for
   * all time, so a second request records nothing and returns false. The row
   * opens nothing and destroys nothing; it is a request that is acted on later.
   * When it is recorded, any open upgrade hold on the tenant's trial ends in the same
   * transaction, named `erasure-requested`, so the trial is no longer kept for an upgrade.
   * A sign-up that lapsed in the same moment has no register row left to ask
   * for: `TenantNotRegisteredError`, and nothing is recorded.
   */
  async requestOwnErasure(scope: TenantScope): Promise<boolean> {
    try {
      const inserted = await this.run(scope, async (tx) => {
        // M2: the demo's lock first, so a hold being written and this erasure cannot interleave.
        const [register] = await tx.select({ demoId: tenantRegister.demoId }).from(tenantRegister);
        if (register?.demoId) await lockDemoHold(tx, register.demoId);
        const rows = await tx
          .insert(tenantErasureRequest)
          .values({ tenantId: scope.tenantId })
          .onConflictDoNothing()
          .returning({ tenantId: tenantErasureRequest.tenantId });
        // The customer asked for the site to go: any open upgrade hold on it ends in this same
        // transaction, before the owner's departure can run. Named `erasure-requested`.
        if (rows.length > 0) {
          for (const held of await openHoldsOfTenant(tx, scope.tenantId)) {
            await endHold(tx, held, scope.tenantId, 'erasure-requested');
          }
        }
        return rows;
      });
      return inserted.length > 0;
    } catch (error) {
      if (readDatabaseError(error)?.code === FOREIGN_KEY_VIOLATION) {
        throw new TenantNotRegisteredError();
      }
      throw error;
    }
  }

  /**
   * The bound tenant's erasure request as it may be shown: `none`, `requested`
   * (nothing has been erased) or `key_destroyed` with the honest residual
   * window. `key_destroyed` comes only from a row that says so and carries the
   * moment; anything the row cannot prove is shown as `requested`.
   */
  async ownErasure(scope: TenantScope): Promise<ErasureView> {
    const rows = await this.run(scope, (tx) => tx.select().from(tenantErasureRequest));
    return deriveErasureView(rows[0] ?? null);
  }

  /**
   * Records one Professional enquiry the portal has sent for the bound tenant:
   * its own row, with the database's clock and no text. Each call files one
   * row; the count is what the owner console shows.
   */
  async recordProfessionalEnquiry(scope: TenantScope): Promise<void> {
    await this.run(scope, (tx) =>
      tx.insert(professionalEnquiry).values({ tenantId: scope.tenantId })
    );
  }

  /**
   * The bound tenant's latest request and its status, or null when it has
   * none. An older request dealt with never shows ahead of a newer one.
   */
  async ownSupportRequest(
    scope: TenantScope
  ): Promise<{ requestedAt: Date; status: SupportRequestStatus } | null> {
    const rows = await this.run(scope, (tx) =>
      tx
        .select()
        .from(supportAccessRequest)
        .orderBy(
          desc(supportAccessRequest.requestedAt),
          desc(sql`${supportAccessRequest.status} = 'open'`)
        )
        .limit(1)
    );
    const row = rows[0];
    return row
      ? { requestedAt: row.requestedAt, status: row.status as SupportRequestStatus }
      : null;
  }

  /**
   * The version of `kind` in force at `now`: the highest version whose
   * effective date has passed. A version published but not yet effective --
   * a sub-processor entry inside its notice period -- is not returned.
   */
  async currentDocument(
    scope: TenantScope,
    kind: DocumentKind,
    now: Date
  ): Promise<DocumentView | null> {
    const rows = await this.run(scope, (tx) =>
      tx
        .select()
        .from(documentVersion)
        .where(and(eq(documentVersion.kind, kind), lte(documentVersion.effectiveAt, now)))
        .orderBy(desc(documentVersion.version))
        .limit(1)
    );
    const row = rows[0];
    return row ? deriveDocumentView(row) : null;
  }

  /** Every kind's version in force at `now`, in the order of `DOCUMENT_KINDS`. */
  async currentDocuments(scope: TenantScope, now: Date): Promise<DocumentView[]> {
    const found: DocumentView[] = [];
    for (const kind of DOCUMENT_KINDS) {
      const current = await this.currentDocument(scope, kind, now);
      if (current) found.push(current);
    }
    return found;
  }

  /**
   * The sub-processor list versions published but not yet in force at `now`:
   * the notice tenants are given of a coming change, with the entries that
   * would be added or removed against the list in force. Never part of the
   * current list, and never acceptable.
   */
  async upcomingSubprocessors(scope: TenantScope, now: Date): Promise<UpcomingView[]> {
    const current = await this.currentDocument(scope, 'subprocessors', now);
    const inForce = new Set((current?.entries ?? []).map((entry) => entry.name));
    const rows = await this.run(scope, (tx) =>
      tx
        .select()
        .from(documentVersion)
        .where(
          and(
            eq(documentVersion.kind, 'subprocessors'),
            gt(documentVersion.effectiveAt, now),
            lte(documentVersion.publishedAt, now)
          )
        )
        .orderBy(asc(documentVersion.version))
    );
    return rows.map((row) => {
      const document = deriveDocumentView(row);
      const coming = new Set(document.entries.map((entry) => entry.name));
      return {
        document,
        added: document.entries.filter((entry) => !inForce.has(entry.name)),
        removed: (current?.entries ?? []).filter((entry) => !coming.has(entry.name)),
      };
    });
  }

  /** What the bound tenant has accepted, newest first. Past rows never change. */
  async acceptances(scope: TenantScope): Promise<AcceptanceView[]> {
    const rows = await this.run(scope, (tx) =>
      tx
        .select({ acceptance: documentAcceptance, version: documentVersion })
        .from(documentAcceptance)
        .innerJoin(
          documentVersion,
          and(
            eq(documentVersion.kind, documentAcceptance.kind),
            eq(documentVersion.version, documentAcceptance.version)
          )
        )
        .orderBy(desc(documentAcceptance.acceptedAt), desc(documentAcceptance.version))
    );
    return rows.map((row) => deriveAcceptanceView(row.acceptance, row.version));
  }

  /**
   * The documents in force at `now` that the bound tenant has not accepted at
   * that version. A new version of a document the tenant accepted before is
   * pending again: acceptance belongs to a version, not to a kind.
   */
  async pendingAcceptances(scope: TenantScope, now: Date): Promise<DocumentView[]> {
    const accepted = await this.run(scope, (tx) => tx.select().from(documentAcceptance));
    return pendingDocuments(await this.currentDocuments(scope, now), accepted);
  }

  /** The gate: throws `TermsNotAcceptedError` while any current document is unaccepted. */
  async assertAccepted(scope: TenantScope, now: Date): Promise<void> {
    const pending = await this.pendingAcceptances(scope, now);
    if (pending.length > 0) throw new TermsNotAcceptedError(pending);
  }

  /**
   * Records that `acceptedBy` accepted `version` of `kind` for the bound
   * tenant at `now`. Only the version in force can be accepted: a superseded
   * or not-yet-effective one is refused. Accepting twice records once.
   */
  async acceptDocument(
    scope: TenantScope,
    request: {
      kind: DocumentKind;
      version: number;
      acceptedBy: string;
      /** The name the sign-in gave at acceptance; absent or not held stores null. */
      acceptedName?: unknown;
      /** The address the sign-in confirmed at acceptance; absent or not held stores null. */
      acceptedAddress?: unknown;
    },
    now: Date
  ): Promise<void> {
    if (!(ACCEPTABLE_KINDS as readonly string[]).includes(request.kind)) {
      throw new NotCurrentVersionError(request.kind, request.version);
    }
    const current = await this.currentDocument(scope, request.kind, now);
    if (!current || current.version !== request.version) {
      throw new NotCurrentVersionError(request.kind, request.version);
    }
    await this.run(scope, (tx) =>
      tx
        .insert(documentAcceptance)
        .values({
          tenantId: scope.tenantId,
          kind: request.kind as (typeof ACCEPTABLE_KINDS)[number],
          version: request.version,
          acceptedBy: request.acceptedBy,
          acceptedAt: now,
          acceptedName: normaliseAcceptedClaim(request.acceptedName),
          acceptedAddress: normaliseAcceptedClaim(request.acceptedAddress),
        })
        .onConflictDoNothing()
    );
  }

  /** The comment-check settings the bound tenant has saved; a check never saved is absent. */
  async moderationSettings(scope: TenantScope): Promise<SavedModerationSettings> {
    const rows = await this.run(scope, (tx) => tx.select().from(moderationSetting));
    return deriveSavedSettings(rows);
  }

  /**
   * Saves comment-check settings for the bound tenant, replacing each named
   * check's row, all or none. Only the closed list of comment checks and
   * sensitivities is accepted: any other check, whatever tier it is in, is
   * refused with `UnknownCheckError` before a statement runs, and the table
   * refuses it again if this list is ever bypassed. The tenant is the scope's
   * and nothing in the request.
   */
  async saveModerationSettings(
    scope: TenantScope,
    request: { changes: readonly CommentSettingChange[]; updatedBy: string },
    now: Date
  ): Promise<void> {
    if (request.changes.length === 0) throw new InvalidSettingError('no settings to save');
    const seen = new Set<string>();
    const rows = request.changes.map((change) => {
      if (!(COMMENT_CHECKS as readonly string[]).includes(change.check)) {
        throw new UnknownCheckError(change.check);
      }
      if (!(SENSITIVITIES as readonly string[]).includes(change.sensitivity)) {
        throw new InvalidSettingError(`sensitivity ${change.sensitivity} is not allowed`);
      }
      if (seen.has(change.check)) {
        throw new InvalidSettingError(`check ${change.check} is named twice`);
      }
      seen.add(change.check);
      return {
        tenantId: scope.tenantId,
        checkId: change.check as CommentCheck,
        enabled: change.enabled,
        sensitivity: change.sensitivity as Sensitivity,
        updatedBy: request.updatedBy,
        updatedAt: now,
      };
    });
    await this.run(scope, async (tx) => {
      for (const row of rows) {
        await tx
          .insert(moderationSetting)
          .values(row)
          .onConflictDoUpdate({
            target: [moderationSetting.tenantId, moderationSetting.checkId],
            set: {
              enabled: row.enabled,
              sensitivity: row.sensitivity,
              updatedBy: row.updatedBy,
              updatedAt: row.updatedAt,
            },
          });
      }
    });
  }

  /** The bound tenant's federation switch as the register holds it; off unless the tenant has turned it on. */
  async ownFederation(scope: TenantScope): Promise<boolean> {
    const rows = await this.run(scope, (tx) => tx.select().from(tenantRegister));
    const row = rows[0];
    if (!row) throw new TenantNotRegisteredError();
    return row.federationEnabled;
  }

  /**
   * Sets the bound tenant's federation switch on its own register row. The
   * kind is read in the same transaction: a demo slot, or a row whose kind is
   * not exactly a real tenant, is refused with `FederationNotAvailableError`
   * and nothing is written. The database's own check refuses it again.
   */
  async saveFederation(
    scope: TenantScope,
    request: { enabled: boolean; updatedBy: string },
    now: Date
  ): Promise<void> {
    await this.run(scope, async (tx) => {
      const rows = await tx.select().from(tenantRegister);
      const row = rows[0];
      if (!row) throw new TenantNotRegisteredError();
      if (parseTenantKind(row.kind) !== 'REAL') throw new FederationNotAvailableError();
      // The register's history trigger records this change under this label.
      await bind(tx, 'portal.changed_by', parseChangedBy(request.updatedBy));
      await tx
        .update(tenantRegister)
        .set({
          federationEnabled: request.enabled,
          federationUpdatedBy: request.updatedBy,
          federationUpdatedAt: now,
        })
        .where(eq(tenantRegister.tenantId, scope.tenantId));
    });
  }

  /**
   * The bound tenant's custom domains: the connected ones, then the requests not
   * yet proven, each oldest first.
   */
  async customDomains(scope: TenantScope): Promise<CustomDomainView[]> {
    const { connected, requests } = await this.run(scope, async (tx) => ({
      connected: await tx
        .select()
        .from(connectedDomain)
        .orderBy(asc(connectedDomain.connectedAt), asc(connectedDomain.fqdn)),
      requests: await tx
        .select()
        .from(customDomainRequest)
        .orderBy(asc(customDomainRequest.requestedAt), asc(customDomainRequest.fqdn)),
    }));
    return [...connected.map(deriveConnectedView), ...requests.map(derivePendingView)];
  }

  /**
   * Starts connecting `domain` for the bound tenant and returns the one-time
   * record to set. The domain is normalised, and refused when it is not a plain
   * domain name (`InvalidCustomDomainError`) or is, or is under, a domain the
   * platform owns (`CustomDomainOwnedError`). Only a real tenant may connect a
   * domain: a demo slot is refused (`CustomDomainNotAllowedError`). Asking again
   * for a domain already requested returns the same record and token, and for
   * one already connected returns the connection. Nothing is connected here: the
   * domain is not served until `connectCustomDomain`. `ownedDomains` must be the
   * edge's own list and must not be empty.
   */
  async requestCustomDomain(
    scope: TenantScope,
    request: { domain: unknown; ownedDomains: readonly string[] },
    now: Date
  ): Promise<CustomDomainView> {
    if (request.ownedDomains.length === 0) {
      throw new TypeError('the platform-owned domains must be given');
    }
    const fqdn = normaliseCustomDomain(request.domain);
    assertOutsideOwnedDomains(fqdn, request.ownedDomains);
    if ((await this.ownKind(scope)) !== 'REAL') throw new CustomDomainNotAllowedError();
    const token = newVerificationToken();
    return this.run(scope, async (tx) => {
      const own = await tx.select().from(connectedDomain).where(eq(connectedDomain.fqdn, fqdn));
      if (own[0]) return deriveConnectedView(own[0]);
      await tx
        .insert(customDomainRequest)
        .values({ tenantId: scope.tenantId, fqdn, verificationToken: token, requestedAt: now })
        .onConflictDoNothing();
      const rows = await tx
        .select()
        .from(customDomainRequest)
        .where(eq(customDomainRequest.fqdn, fqdn));
      if (!rows[0]) throw new CustomDomainNotRequestedError();
      return derivePendingView(rows[0]);
    });
  }

  /**
   * Connects a requested domain, on the strength of a passing check. The proof
   * is the one `checkCustomDomain` returns and nothing else is accepted: a
   * look-alike, or a proof older than ten minutes, is refused
   * (`DomainProofInvalidError`). The proof must be for a domain this tenant
   * requested, with the token it was given (`CustomDomainNotRequestedError`),
   * and the domain must not be connected to another tenant
   * (`CustomDomainTakenError`, which names neither). Connecting twice returns
   * the first connection unchanged.
   */
  async connectCustomDomain(
    scope: TenantScope,
    proof: DomainProof,
    now: Date
  ): Promise<ConnectedDomainView> {
    if (!isIssuedProof(proof) || !isFreshProof(proof, now)) throw new DomainProofInvalidError();
    try {
      return await this.run(scope, async (tx) => {
        const own = await tx
          .select()
          .from(connectedDomain)
          .where(eq(connectedDomain.fqdn, proof.fqdn));
        if (own[0]) return deriveConnectedView(own[0]);
        const requests = await tx
          .select()
          .from(customDomainRequest)
          .where(eq(customDomainRequest.fqdn, proof.fqdn));
        if (!requests[0] || requests[0].verificationToken !== proof.token) {
          throw new CustomDomainNotRequestedError();
        }
        const made = await tx
          .insert(connectedDomain)
          .values({ fqdn: proof.fqdn, tenantId: scope.tenantId, connectedAt: now })
          .returning();
        await tx.delete(customDomainRequest).where(eq(customDomainRequest.fqdn, proof.fqdn));
        if (!made[0]) throw new CustomDomainNotRequestedError();
        return deriveConnectedView(made[0]);
      });
    } catch (error) {
      const info = readDatabaseError(error);
      if (info?.code === UNIQUE_VIOLATION && info.constraint === CONNECTED_FQDN_KEY) {
        throw new CustomDomainTakenError();
      }
      throw error;
    }
  }

  /**
   * Removes the bound tenant's request or connection for `domain`. Once the
   * connection row is gone the domain is no longer one the edge may serve, and
   * it is free for any tenant to prove. Returns whether anything was removed.
   */
  async removeCustomDomain(scope: TenantScope, domain: unknown): Promise<boolean> {
    const fqdn = normaliseCustomDomain(domain);
    return this.run(scope, async (tx) => {
      const gone = await tx
        .delete(connectedDomain)
        .where(eq(connectedDomain.fqdn, fqdn))
        .returning();
      const dropped = await tx
        .delete(customDomainRequest)
        .where(eq(customDomainRequest.fqdn, fqdn))
        .returning();
      return gone.length + dropped.length > 0;
    });
  }

  /**
   * Stores a held classification as a queue item for the bound tenant. Only
   * references and scores are accepted (`InvalidQueueItemError` otherwise),
   * the tenant is the scope's, and a subject already in the queue is returned
   * as it stands rather than duplicated or overwritten.
   */
  async holdItem(scope: TenantScope, request: HoldRequest, now: Date): Promise<QueueItemView> {
    validateHold(request);
    const row = await this.run(scope, async (tx) => {
      const inserted = await tx
        .insert(moderationItem)
        .values({
          tenantId: scope.tenantId,
          subjectKind: request.subjectKind as 'comment' | 'post',
          subjectId: request.subjectId,
          memberId: request.memberId,
          classifiers: request.classifiers.map((c) => ({
            name: c.name,
            confidence: c.confidence,
            state: c.state,
          })),
          status: 'held',
          decidedBy: request.decidedBy,
          decidedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) return inserted[0];
      const existing = await tx
        .select()
        .from(moderationItem)
        .where(
          and(
            eq(moderationItem.subjectKind, request.subjectKind),
            eq(moderationItem.subjectId, request.subjectId)
          )
        );
      return existing[0];
    });
    if (!row) throw new InvalidQueueItemError('the item could not be stored');
    return deriveQueueItem(row);
  }

  /** The bound tenant's queue items, newest decision first; optionally one status only. */
  async moderationItems(scope: TenantScope, status?: ItemStatus): Promise<QueueItemView[]> {
    const rows = await this.run(scope, (tx) =>
      tx
        .select()
        .from(moderationItem)
        .where(status ? eq(moderationItem.status, status) : undefined)
        .orderBy(desc(moderationItem.decidedAt), asc(moderationItem.id))
    );
    return rows.map(deriveQueueItem);
  }

  /** One of the bound tenant's items, or null: another tenant's id is simply absent. */
  async moderationItem(scope: TenantScope, id: string): Promise<QueueItemView | null> {
    if (!UUID.test(id)) return null;
    const rows = await this.run(scope, (tx) =>
      tx.select().from(moderationItem).where(eq(moderationItem.id, id))
    );
    return rows[0] ? deriveQueueItem(rows[0]) : null;
  }

  /**
   * Opens an item: the stored decision plus the content fetched from the
   * tenant's own Ghost now. Nothing fetched is written anywhere; content
   * Ghost no longer has comes back as `gone`, which is a result, not an error.
   * The fetch runs after the read transaction has closed.
   */
  async openModerationItem(
    scope: TenantScope,
    id: string,
    source: ContentSource
  ): Promise<OpenedItem | null> {
    const item = await this.moderationItem(scope, id);
    if (!item) return null;
    const live = await source.fetch({
      tenantId: scope.tenantId,
      subjectKind: item.subjectKind,
      subjectId: item.subjectId,
      memberId: item.memberId,
    });
    if (!live) return { item, content: { state: 'gone' } };
    return {
      item,
      content: {
        state: 'present',
        text: live.text,
        memberDisplayName: live.memberDisplayName,
        postTitle: live.postTitle,
      },
    };
  }

  /**
   * Turns the signed-in session's Zitadel organisation into a bound tenant.
   * This is the only tenant-facing statement that runs before a tenant is
   * bound: it binds the organisation instead, and the database lets that
   * binding read the one register row for that organisation.
   *
   * It is also what the tenant portal asks to admit a sign-in, so the answer is
   * read from the register each time: null means no tenant may sign in as this
   * organisation, whether it has no row, or its row carries a mark in place of an
   * organisation: the one no sign-in can reach (`NO_SIGN_IN_ORG_PREFIX`), or a
   * sign-up's own, which only `scopeForSignup` may look up. A database failure
   * rejects; it is never read as an admission.
   */
  async scopeForOrganisation(zitadelOrgId: string): Promise<TenantScope | null> {
    const scopes = await this.tenantsForOrganisation(zitadelOrgId);
    return scopes[0] ?? null;
  }

  /**
   * Every tenant on the account the organisation names, oldest first, so one
   * sign-in reaches each of them. The register's organisation lookup follows the
   * account, so a second account's session reads none of these rows. Empty by the
   * same rules `scopeForOrganisation` applies: no tenant may sign in as a mark, and
   * a database failure rejects.
   */
  async tenantsForOrganisation(zitadelOrgId: string): Promise<TenantScope[]> {
    // Every mark holds a colon and no identity-provider organisation id does.
    if (zitadelOrgId.includes(':')) return [];
    const rows = await this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_tenant');
      await bind(tx, 'portal.organisation_id', zitadelOrgId);
      return tx
        .select({ tenantId: tenantRegister.tenantId })
        .from(tenantRegister)
        .orderBy(asc(tenantRegister.createdAt), asc(tenantRegister.tenantId));
    });
    return rows.map((row) => bindTenant(parseTenantId(row.tenantId)));
  }

  /**
   * Turns the signed-in person into the tenant they signed up, found by the mark
   * their own sign-up left on the register row (`pendingOrganisationFor`). It is
   * there from the sign-up on, whether or not the owner has approved; null once the
   * sign-up has lapsed or the tenant has been erased, and for anyone who never
   * signed up. A database failure rejects, as above.
   */
  async scopeForSignup(verifiedSubject: string): Promise<TenantScope | null> {
    return this.scopeOfRowNaming(pendingOrganisationFor(verifiedSubject));
  }

  private async scopeOfRowNaming(zitadelOrgId: string): Promise<TenantScope | null> {
    const rows = await this.db.transaction(async (tx) => {
      await enterRole(tx, 'portal_tenant');
      await bind(tx, 'portal.organisation_id', zitadelOrgId);
      return tx.select({ tenantId: tenantRegister.tenantId }).from(tenantRegister);
    });
    const row = rows[0];
    return row ? bindTenant(parseTenantId(row.tenantId)) : null;
  }
}
