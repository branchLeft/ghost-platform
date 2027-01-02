import { randomUUID } from 'node:crypto';
import type {
  Approval,
  ConsentRecord,
  Demo,
  DemoState,
  Departure,
  DepartureProgress,
  PromotionRequest,
  PromotionRequestState,
  PromotionTier,
  Tenant,
  Ticket,
  TicketKind,
  TicketState,
} from '../generated/index.js';
import { isDemoId, isSiteSlug, type SignedApproval } from './approvalSignature.js';
import { canMoveTicket, OPEN_TICKET_LIMIT } from './ticketLifecycle.js';

/**
 * The provisioning API's rules over a set of tenants and their requests, in
 * memory. The in-memory mock serves it as it is and loses it at exit; the
 * real service (./service.ts) adds `onChange`, which is called with the whole
 * state after every change so it can be written down, and restores it at start.
 * The rules below are the ones the contract (openapi.yaml) states, nothing more.
 *
 * Tickets are the owner's record of every contact request a tenant raised. A
 * promotion request records its own ticket in the same change; a support
 * ticket or an enquiry is recorded by `createTicket`.
 */

/** The demo states a promotion can be asked from (the portal's `demoPromotion` precondition). */
const PROMOTABLE: readonly DemoState[] = ['LIVE', 'EXTENDED', 'EXPIRING'];

/** What one approval covers, in the order the controller's plan takes them. */
const APPROVAL_SCOPES: Approval['scopes'] = ['setup', 'web-address', 'first-deploy'];

/** What one departure approval covers: all of a departure and nothing of an onboarding. */
const DEPARTURE_APPROVAL_SCOPES: Approval['scopes'] = ['departure'];

/**
 * The step whose completion is the controller saying a tenant's backup key is destroyed. Only this
 * report starts a residual window; nothing else the controller reports does.
 */
const KEY_DESTROYED_STEP: NonNullable<DepartureProgress['step']> = 'erase-backup-identity';

const DEMO_TERM_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An approval is good for this long after the owner gave it, at most (the demo host refuses more). */
const APPROVAL_WINDOW_MS = DAY_MS;

/** One tenant's side of the state: the tenant as the API reports it, and its demo. */
export interface TenantRecord {
  tenant: Tenant;
  demo: Demo;
}

/** The whole state, as it is written down and read back. */
/**
 * The portal's signature on one approval, kept with the state so it survives a restart (the same
 * write). `live` is false once a fresh approval replaces it; the record stays, as dead.
 * Not a secret: it is a signature, checked by the demo host with the public half.
 */
export interface ApprovalSignatureRecord {
  readonly request_id: string;
  readonly approval_id: string;
  readonly signature: string;
  readonly live: boolean;
}

export interface StoreState {
  readonly version: 1;
  readonly sequence: number;
  readonly tenants: readonly TenantRecord[];
  readonly requests: readonly PromotionRequest[];
  readonly tickets: readonly Ticket[];
  readonly departures: readonly Departure[];
  /** The promotion requests recorded PROMOTED, by request id. Absent when there are none. */
  readonly promoted?: readonly string[];
  /** Absent in a state written before signing: read as none. */
  readonly approval_signatures?: readonly ApprovalSignatureRecord[];
}

/**
 * How an approval is signed for the demo host (workspace#5359). Absent, nothing is signed: the
 * switch is off. Present, an approval that cannot be signed is not recorded at all.
 */
/** ISO 8601 in UTC to the whole second, e.g. 2026-12-21T11:00:00Z: the one format the signed fields use. */
export function wholeSecondIso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface ApprovalSigning {
  /** Signs the fields and returns the SSHSIG text. Throws when it cannot. */
  readonly sign: (fields: SignedApproval) => string;
}

export interface StoreOptions {
  /** Time source; a test passes a fixed one. */
  readonly now?: () => Date;
  /** Signs each promotion approval when set; see ApprovalSigning. */
  readonly approvalSigning?: ApprovalSigning;
  /** Id source; a test passes a counter. */
  readonly newId?: () => string;
  /** Id source for tickets alone, so recording one never moves the ids of requests. */
  readonly newTicketId?: () => string;
  /**
   * Whether approving also finishes provisioning, so the tenant is `live` the
   * moment the request is approved. Off, the tenant stays `provisioning` until
   * `settle` is called, which is how a test sees the in-between state.
   * @default true
   */
  readonly settleOnApprove?: boolean;
  /**
   * Called with the whole state and the owner addresses after every change,
   * before the change is answered. The addresses are kept apart from the state
   * and written to their own file. If it throws the change is undone and the
   * throw goes on, so nothing is answered that was not written down.
   */
  readonly onChange?: (state: StoreState, owners: readonly OwnerEntry[]) => void;
  /** Called first in every read and write, so a source of tenants can be looked at again. */
  readonly refresh?: () => void;
  /**
   * When set, the only tenants the store acts for: a tenant it says no to is answered as if
   * the store had never heard of it, whatever records it holds. Unset, every held tenant is acted for.
   */
  readonly admits?: (tenantId: string) => boolean;
}

/** Most repeat consents one pending request keeps; a later one is refused (`consent-limit`). */
export const REPEAT_CONSENT_LIMIT = 50;

export type CreateOutcome =
  | { readonly kind: 'recorded'; readonly request: PromotionRequest }
  | { readonly kind: 'no-demo' }
  | { readonly kind: 'not-promotable' }
  | { readonly kind: 'other-request-open' }
  | { readonly kind: 'consent-limit' };

export type FailOutcome =
  | { readonly kind: 'failed'; readonly request: PromotionRequest }
  | { readonly kind: 'no-request' }
  | { readonly kind: 'not-failable' };

export type ApproveOutcome =
  | { readonly kind: 'approved'; readonly request: PromotionRequest }
  | { readonly kind: 'no-request' }
  | { readonly kind: 'not-approvable' }
  | { readonly kind: 'consent-missing' }
  | { readonly kind: 'signup-address-required' }
  | { readonly kind: 'signing-failed' }
  /** Signing is on and the tenant's site name is missing or not a valid slug: nothing is recorded. */
  | { readonly kind: 'slug-unavailable' }
  /** Signing is on and the demo's own id is not known: nothing is recorded. */
  | { readonly kind: 'demo-id-unavailable' };

/** A tenant's Ghost owner address, as the owners file holds it. Never in the state, a response or a log. */
export interface OwnerEntry {
  readonly tenantId: string;
  readonly address: string;
}

export type ApproveDepartureOutcome =
  { readonly kind: 'approved'; readonly departure: Departure } | { readonly kind: 'no-tenant' };

export type DepartureProgressOutcome =
  { readonly kind: 'recorded'; readonly departure: Departure } | { readonly kind: 'no-departure' };

export type SeedOutcome =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'present' }
  | {
      readonly kind: 'refused';
      readonly reason: 'no-demo' | 'not-promotable' | 'other-request-open' | 'consent-limit';
    };

export type MarkPromotedOutcome =
  | { readonly kind: 'promoted' }
  | { readonly kind: 'already-promoted' }
  | { readonly kind: 'no-request' }
  | { readonly kind: 'not-approved' };

export type CreateTicketOutcome =
  { readonly kind: 'recorded'; readonly ticket: Ticket } | { readonly kind: 'limit' };

export type MoveTicketOutcome =
  | { readonly kind: 'moved'; readonly ticket: Ticket }
  | { readonly kind: 'no-ticket' }
  | { readonly kind: 'illegal' };

/** What a tenant wrote on a form; an Essentials request has none. */
export interface TicketText {
  readonly contact: string;
  readonly message: string;
}

/** Held in place of a demo's id for a tenant that came from no trial: the nil UUID, no demo's own. */
export const NO_DEMO_ID = '00000000-0000-0000-0000-000000000000';

export class ProvisioningStore {
  private readonly tenants = new Map<string, TenantRecord>();
  private readonly requests = new Map<string, PromotionRequest>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly departures = new Map<string, Departure>();
  /** Request ids recorded PROMOTED. Only ever added to: a promotion is never un-promoted. */
  private readonly promoted = new Set<string>();
  /** Tenant id to the owner's address. Private: kept out of `snapshot`, so it is written only to the owners file. */
  private readonly owners = new Map<string, string>();
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly newTicketId: () => string;
  private readonly settleOnApprove: boolean;
  private readonly approvalSigning: ApprovalSigning | undefined;
  /** Approval id to its signature record; written with the state. */
  private approvalSignatures = new Map<string, ApprovalSignatureRecord>();
  private readonly onChange:
    ((state: StoreState, owners: readonly OwnerEntry[]) => void) | undefined;
  private readonly refresh: (() => void) | undefined;
  private readonly admits: ((tenantId: string) => boolean) | undefined;
  private sequence = 0;

  constructor(options: StoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.newTicketId = options.newTicketId ?? randomUUID;
    this.settleOnApprove = options.settleOnApprove ?? true;
    this.approvalSigning = options.approvalSigning;
    this.onChange = options.onChange;
    this.refresh = options.refresh;
    this.admits = options.admits;
  }

  private refused(tenantId: string): boolean {
    return this.admits !== undefined && !this.admits(tenantId);
  }

  /** The whole state, copied, in the order it was made. */
  snapshot(): StoreState {
    return {
      version: 1,
      sequence: this.sequence,
      tenants: [...this.tenants.values()].map((record) => structuredClone(record)),
      requests: [...this.requests.values()].map((request) => structuredClone(request)),
      tickets: [...this.tickets.values()].map((ticket) => structuredClone(ticket)),
      departures: [...this.departures.values()].map((departure) => structuredClone(departure)),
      ...(this.promoted.size > 0 && { promoted: [...this.promoted] }),
      approval_signatures: [...this.approvalSignatures.values()].map((record) => ({ ...record })),
    };
  }

  /** Replaces the whole state with one that was written down by `snapshot`. */
  restore(state: StoreState): void {
    this.tenants.clear();
    this.requests.clear();
    this.tickets.clear();
    this.departures.clear();
    for (const record of state.tenants)
      this.tenants.set(record.tenant.tenant_id, structuredClone(record));
    // A request stored before consent was recorded has no `consent` field: it is read as none, never as consented.
    for (const request of state.requests)
      this.requests.set(request.request_id, {
        ...structuredClone(request),
        consent: request.consent ?? null,
        repeat_consents: request.repeat_consents ?? [],
        earlier_approvals: request.earlier_approvals ?? [],
        failure: request.failure ?? null,
        earlier_failures: request.earlier_failures ?? [],
      });
    for (const ticket of state.tickets) this.tickets.set(ticket.ticket_id, structuredClone(ticket));
    for (const departure of state.departures)
      this.departures.set(departure.tenant_id, structuredClone(departure));
    this.promoted.clear();
    for (const requestId of state.promoted ?? []) this.promoted.add(requestId);
    this.approvalSignatures = new Map(
      (state.approval_signatures ?? []).map((record) => [record.approval_id, { ...record }])
    );
    this.sequence = state.sequence;
  }

  /**
   * Adds a tenant whose demo exists already, as a register of demos names it, or
   * brings an existing tenant's demo up to what the register now says. A tenant
   * past the demo tier is the store's own and the register no longer speaks for
   * it. The demo's id never changes: requests are recorded against it. Returns
   * whether anything changed.
   */
  seedDemo(demo: Demo, tenantId: string, hostnames: readonly string[]): boolean {
    const existing = this.tenants.get(tenantId);
    if (existing === undefined) {
      this.tenants.set(tenantId, {
        tenant: {
          tenant_id: tenantId,
          tier: 'demo',
          state: 'live',
          invoice_ref: null,
          hostnames: [...hostnames],
        },
        demo: { ...demo },
      });
      return true;
    }
    if (existing.tenant.tier !== 'demo') return false;
    const next: Demo = { ...demo, demo_id: existing.demo.demo_id };
    const same =
      JSON.stringify(next) === JSON.stringify(existing.demo) &&
      JSON.stringify(hostnames) === JSON.stringify(existing.tenant.hostnames);
    if (same) return false;
    existing.demo = next;
    existing.tenant = { ...existing.tenant, hostnames: [...hostnames] };
    return true;
  }

  /** The owner addresses held, oldest tenant first. Read by the service to write the owners file. */
  ownerEntries(): OwnerEntry[] {
    return [...this.owners.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tenantId, address]) => ({ tenantId, address }));
  }

  /** Replaces the owner addresses with those read back from the owners file at start. */
  restoreOwners(entries: readonly OwnerEntry[]): void {
    this.owners.clear();
    for (const entry of entries) this.owners.set(entry.tenantId, entry.address);
  }

  private persist(): void {
    this.onChange?.(this.snapshot(), this.ownerEntries());
  }

  /** Adds a demo tenant with a `LIVE` demo, as a prospect who has signed in would have. */
  seedDemoTenant(tenantId: string, demoState: DemoState = 'LIVE'): void {
    this.sequence += 1;
    const label = `demo-${String(this.sequence)}`;
    const expires = new Date(this.now().getTime() + DEMO_TERM_DAYS * DAY_MS);
    this.tenants.set(tenantId, {
      tenant: {
        tenant_id: tenantId,
        tier: 'demo',
        state: 'live',
        invoice_ref: null,
        hostnames: [`${label}.example.test`],
      },
      demo: {
        demo_id: this.newId(),
        address: `${label}.example.test`,
        state: demoState,
        expires_at: expires.toISOString(),
      },
    });
  }

  /**
   * Gives a tenant the register names, and that has no record here, one: the tier it starts
   * at and the trial it came from, `demoId`, as the register links it, with no address and no
   * end. The id is the register's and is never made here: with none (null) the record says so,
   * and the tenant has no demo to see or to ask from. A tenant that has a record keeps it; while it
   * is still at the demo tier its trial's id is brought to the register's. Returns whether a record was made.
   *
   * A tenant with no trial and no place (`placed`) is a sign-up that asked for Essentials by
   * signing up, so it is also given its one pending request (`recordSignupRequest`).
   */
  seedKnownTenant(tenantId: string, demoId: string | null, placed = true): boolean {
    const made = this.holdKnownTenant(tenantId, demoId ?? NO_DEMO_ID);
    if (demoId === null && !placed) this.recordSignupRequest(tenantId);
    return made;
  }

  private holdKnownTenant(tenantId: string, linked: string): boolean {
    const held = this.tenants.get(tenantId);
    if (held !== undefined) {
      if (held.tenant.tier === 'demo') held.demo = { ...held.demo, demo_id: linked };
      return false;
    }
    this.tenants.set(tenantId, {
      tenant: {
        tenant_id: tenantId,
        tier: 'demo',
        state: 'live',
        invoice_ref: null,
        hostnames: [],
      },
      demo: { demo_id: linked, address: null, state: 'LIVE', expires_at: null },
    });
    return true;
  }

  /**
   * Records the one Essentials request of a sign-up with no trial, once. It names no demo and
   * holds no consent record: there is no trial whose move the customer could consent to, and the
   * site is built new. It records no ticket, since nobody sent a contact request. The register
   * cannot say here whether the sign-up has paid, so the owner console asks the database that
   * before it shows the request or approves it.
   */
  private recordSignupRequest(tenantId: string): void {
    if (this.tenants.get(tenantId)?.tenant.tier !== 'demo') return;
    for (const request of this.requests.values()) if (request.tenant_id === tenantId) return;
    const request: PromotionRequest = {
      request_id: this.newId(),
      tenant_id: tenantId,
      demo_id: NO_DEMO_ID,
      tier: 'essentials',
      state: 'pending',
      requested_at: this.now().toISOString(),
      approval: null,
      consent: null,
      repeat_consents: [],
      earlier_approvals: [],
      failure: null,
      earlier_failures: [],
    };
    this.requests.set(request.request_id, request);
    try {
      this.persist();
    } catch (error) {
      this.requests.delete(request.request_id);
      throw error;
    }
  }

  /** Whether the owner has approved this tenant's departure. */
  hasDeparture(tenantId: string): boolean {
    return this.departures.has(tenantId);
  }

  /** Every tenant the register names, for the tenant credentials to be checked against. */
  tenantIds(): string[] {
    this.refresh?.();
    return [...this.tenants.keys()];
  }

  hasTenant(tenantId: string): boolean {
    this.refresh?.();
    return !this.refused(tenantId) && this.tenants.has(tenantId);
  }

  getDemo(tenantId: string): Demo | undefined {
    this.refresh?.();
    if (this.refused(tenantId)) return undefined;
    const demo = this.tenants.get(tenantId)?.demo;
    return demo?.demo_id === NO_DEMO_ID ? undefined : demo;
  }

  getTenant(tenantId: string): Tenant | undefined {
    this.refresh?.();
    if (this.refused(tenantId)) return undefined;
    return this.tenants.get(tenantId)?.tenant;
  }

  /** Whether the request was recorded PROMOTED. */
  isPromoted(requestId: string): boolean {
    this.refresh?.();
    return this.promoted.has(requestId);
  }

  /**
   * Records an approved promotion PROMOTED, once. Called by the controller only when the import
   * passed and the first dump and the publication are recorded. Repeating it changes nothing; a
   * request that is not approved (pending, or unknown) is refused and nothing is written.
   */
  markPromoted(requestId: string): MarkPromotedOutcome {
    this.refresh?.();
    const existing = this.requests.get(requestId);
    if (existing === undefined || this.refused(existing.tenant_id)) return { kind: 'no-request' };
    if (this.promoted.has(requestId)) return { kind: 'already-promoted' };
    if (existing.state !== 'approved' || existing.approval === null)
      return { kind: 'not-approved' };
    this.promoted.add(requestId);
    try {
      this.persist();
    } catch (error) {
      this.promoted.delete(requestId);
      throw error;
    }
    return { kind: 'promoted' };
  }

  listRequests(state: PromotionRequestState | undefined): PromotionRequest[] {
    this.refresh?.();
    return [...this.requests.values()]
      .filter((request) => state === undefined || request.state === state)
      .sort((a, b) => a.requested_at.localeCompare(b.requested_at));
  }

  /** One request by id, as recorded; undefined when there is none. */
  getRequest(requestId: string): PromotionRequest | undefined {
    this.refresh?.();
    const found = this.requests.get(requestId);
    return found !== undefined && this.refused(found.tenant_id) ? undefined : found;
  }

  /** The tenant's own open (pending) request; undefined when it has none, and never another tenant's. */
  openRequestOf(tenantId: string): PromotionRequest | undefined {
    this.refresh?.();
    if (this.refused(tenantId)) return undefined;
    return [...this.requests.values()].find(
      (request) => request.tenant_id === tenantId && request.state === 'pending'
    );
  }

  createRequest(tenantId: string, tier: PromotionTier, consent?: ConsentRecord): CreateOutcome {
    this.refresh?.();
    if (this.refused(tenantId)) return { kind: 'no-demo' };
    const record = this.tenants.get(tenantId);
    if (record === undefined || record.demo.demo_id === NO_DEMO_ID) return { kind: 'no-demo' };
    const open = [...this.requests.values()].find(
      (request) => request.tenant_id === tenantId && request.state === 'pending'
    );
    if (open !== undefined) {
      if (open.tier !== tier) return { kind: 'other-request-open' };
      return consent === undefined
        ? { kind: 'recorded', request: open }
        : this.recordAskedAgain(open, consent);
    }
    // After a failure the customer may ask again: the failed request is reopened as pending, with
    // every earlier approval, consent and failure still on it, and the owner gets a new ticket.
    const failed = [...this.requests.values()]
      .filter(
        (request) =>
          request.tenant_id === tenantId && request.state === 'failed' && request.tier === tier
      )
      .sort((a, b) => b.requested_at.localeCompare(a.requested_at))[0];
    if (failed !== undefined) return this.reopen(failed, consent);
    if (!PROMOTABLE.includes(record.demo.state)) return { kind: 'not-promotable' };
    const request: PromotionRequest = {
      request_id: this.newId(),
      tenant_id: tenantId,
      demo_id: record.demo.demo_id,
      tier,
      state: 'pending',
      requested_at: this.now().toISOString(),
      approval: null,
      consent: consent === undefined ? null : { ...consent },
      repeat_consents: [],
      earlier_approvals: [],
      failure: null,
      earlier_failures: [],
    };
    const ticket = this.newTicket(tenantId, tier, request.requested_at, null, request.request_id);
    this.requests.set(request.request_id, request);
    this.tickets.set(ticket.ticket_id, ticket);
    try {
      this.persist();
    } catch (error) {
      this.requests.delete(request.request_id);
      this.tickets.delete(ticket.ticket_id);
      throw error;
    }
    return { kind: 'recorded', request };
  }

  private reopen(failed: PromotionRequest, consent: ConsentRecord | undefined): CreateOutcome {
    const asked: PromotionRequest = {
      ...failed,
      state: 'pending',
      failure: null,
      earlier_failures:
        failed.failure === null
          ? failed.earlier_failures
          : [...failed.earlier_failures, failed.failure],
      ...(consent === undefined
        ? {}
        : failed.consent === null
          ? { consent: { ...consent } }
          : { repeat_consents: [...failed.repeat_consents, { ...consent }] }),
    };
    const ticket = this.newTicket(
      failed.tenant_id,
      failed.tier,
      this.now().toISOString(),
      null,
      failed.request_id
    );
    this.requests.set(failed.request_id, asked);
    this.tickets.set(ticket.ticket_id, ticket);
    try {
      this.persist();
    } catch (error) {
      this.requests.set(failed.request_id, failed);
      this.tickets.delete(ticket.ticket_id);
      throw error;
    }
    return { kind: 'recorded', request: asked };
  }

  /**
   * Records that an approved promotion stopped, with the step and a short reason. The request
   * keeps its approval as an earlier one and holds none live, so the controller cannot run it again
   * until the owner approves afresh. Failing a failed request again changes nothing; one that was
   * never approved cannot fail.
   */
  markFailed(requestId: string, step: string, reason: string): FailOutcome {
    this.refresh?.();
    const existing = this.requests.get(requestId);
    if (existing === undefined || this.refused(existing.tenant_id)) return { kind: 'no-request' };
    // A promoted request is finished: nothing marks it failed.
    if (this.promoted.has(requestId)) return { kind: 'not-failable' };
    if (existing.state === 'failed') return { kind: 'failed', request: existing };
    if (existing.state !== 'approved' || existing.approval === null)
      return { kind: 'not-failable' };
    const failed: PromotionRequest = {
      ...existing,
      state: 'failed',
      approval: null,
      earlier_approvals: [...existing.earlier_approvals, existing.approval],
      failure: { step, reason, failed_at: this.now().toISOString() },
    };
    this.requests.set(requestId, failed);
    try {
      this.persist();
    } catch (error) {
      this.requests.set(requestId, existing);
      throw error;
    }
    return { kind: 'failed', request: failed };
  }

  /**
   * Records consent given on asking again for a pending request. The first consent
   * is kept as the request's consent; a later one is kept beside it, never in place of it.
   */
  private recordAskedAgain(open: PromotionRequest, consent: ConsentRecord): CreateOutcome {
    // Past the limit the consent is refused, not kept: the request's size stays bounded.
    if (open.consent !== null && open.repeat_consents.length >= REPEAT_CONSENT_LIMIT) {
      return { kind: 'consent-limit' };
    }
    const next: PromotionRequest =
      open.consent === null
        ? { ...open, consent: { ...consent } }
        : { ...open, repeat_consents: [...open.repeat_consents, { ...consent }] };
    this.requests.set(open.request_id, next);
    try {
      this.persist();
    } catch (error) {
      this.requests.set(open.request_id, open);
      throw error;
    }
    return { kind: 'recorded', request: next };
  }

  /**
   * Records a request a seed names, once. A tenant that already holds a request
   * of that tier, pending or approved, is left as it is: a second delivery of
   * the seed changes nothing, and an approval is never overwritten.
   */
  seedRequest(tenantId: string, tier: PromotionTier): SeedOutcome {
    this.refresh?.();
    const held = [...this.requests.values()].some(
      (request) => request.tenant_id === tenantId && request.tier === tier
    );
    if (held) return { kind: 'present' };
    const outcome = this.createRequest(tenantId, tier);
    if (outcome.kind === 'recorded') return { kind: 'recorded' };
    return { kind: 'refused', reason: outcome.kind };
  }

  private newTicket(
    tenantId: string,
    kind: TicketKind,
    at: string,
    text: TicketText | null,
    requestId: string | null
  ): Ticket {
    return {
      ticket_id: this.newTicketId(),
      tenant_id: tenantId,
      kind,
      state: 'new',
      contact: text?.contact ?? null,
      message: text?.message ?? null,
      request_id: requestId,
      created_at: at,
      updated_at: at,
      history: [{ state: 'new', at }],
    };
  }

  /** Every ticket, oldest first, optionally only those in one state and of one kind. */
  listTickets(state: TicketState | undefined, kind: TicketKind | undefined): Ticket[] {
    this.refresh?.();
    return [...this.tickets.values()]
      .filter((ticket) => state === undefined || ticket.state === state)
      .filter((ticket) => kind === undefined || ticket.kind === kind)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  /**
   * Records a support ticket or an enquiry for a tenant, in state `new`. A tenant
   * that already holds the limit of tickets that are not closed records nothing.
   */
  createTicket(
    tenantId: string,
    kind: Exclude<TicketKind, 'essentials'>,
    text: TicketText
  ): CreateTicketOutcome {
    this.refresh?.();
    const held = [...this.tickets.values()].filter(
      (ticket) => ticket.tenant_id === tenantId && ticket.state !== 'closed'
    ).length;
    if (held >= OPEN_TICKET_LIMIT) return { kind: 'limit' };
    const ticket = this.newTicket(tenantId, kind, this.now().toISOString(), text, null);
    this.tickets.set(ticket.ticket_id, ticket);
    try {
      this.persist();
    } catch (error) {
      this.tickets.delete(ticket.ticket_id);
      throw error;
    }
    return { kind: 'recorded', ticket };
  }

  /**
   * Moves a ticket to another state if the lifecycle allows it, and records the
   * move in its history. A move the lifecycle refuses, to the state the ticket
   * is already in included, changes nothing.
   */
  moveTicket(ticketId: string, to: TicketState): MoveTicketOutcome {
    this.refresh?.();
    const existing = this.tickets.get(ticketId);
    if (existing === undefined) return { kind: 'no-ticket' };
    if (!canMoveTicket(existing.state, to)) return { kind: 'illegal' };
    const at = this.now().toISOString();
    const moved: Ticket = {
      ...existing,
      state: to,
      updated_at: at,
      history: [...existing.history, { state: to, at }],
    };
    this.tickets.set(ticketId, moved);
    try {
      this.persist();
    } catch (error) {
      this.tickets.set(ticketId, existing);
      throw error;
    }
    return { kind: 'moved', ticket: moved };
  }

  /**
   * Records one approval. An already approved request is returned exactly as
   * it was, so a second approve changes nothing and answers the same body.
   *
   * An Essentials approval must carry the verified sign-up address the owner
   * console sends; without one it is refused and nothing is recorded (fail
   * closed). The address is held apart from the state, in the owner addresses,
   * and goes to the owners file only. It reaches no response or log line.
   */
  /** The SSHSIG text the portal made for an approval, dead or live; undefined when not signed. */
  approvalSignatureOf(approvalId: string): string | undefined {
    return this.approvalSignatures.get(approvalId)?.signature;
  }

  /**
   * The signature of a request's current approval, or undefined: none while the request is not
   * approved, and none for an approval a fresh one has replaced.
   */
  liveApprovalSignature(requestId: string): string | undefined {
    const request = this.requests.get(requestId);
    if (request?.state !== 'approved' || request.approval === null) return undefined;
    const record = this.approvalSignatures.get(request.approval.approval_id);
    return record?.live === true ? record.signature : undefined;
  }

  /**
   * Approves a pending request. `slug` is the tenant's site name as the register holds it, and
   * `demoId` is the demo's own id as the demo host holds it. The handler reads both before this
   * call. Both are required while signing is on, and both are signed; with signing off they are ignored.
   */
  approve(
    requestId: string,
    signupAddress?: string,
    slug?: string,
    demoId?: string
  ): ApproveOutcome {
    this.refresh?.();
    const existing = this.requests.get(requestId);
    if (existing === undefined) return { kind: 'no-request' };
    // The request is its own tenant's and nobody else's: the tenant it names is the one asked.
    if (this.refused(existing.tenant_id)) return { kind: 'no-request' };
    if (existing.tier !== 'essentials') return { kind: 'not-approvable' };
    if (existing.state === 'approved') return { kind: 'approved', request: existing };
    // A sign-up with no trial has nothing to move: no consent to a move to hold it to, and no demo
    // host to sign for. Its demo id is only ever set from the register, never by a caller.
    const builtNew = existing.demo_id === NO_DEMO_ID;
    // Every other essentials request is approved only with the customer's consent on it.
    if (!builtNew && existing.consent === null) return { kind: 'consent-missing' };
    if (signupAddress === undefined) return { kind: 'signup-address-required' };

    const approvalId = this.newId();
    const approvedAt = wholeSecondIso(this.now().getTime());
    // Signed before anything changes: if the signature cannot be made, the approval is not recorded.
    let signature: string | undefined;
    if (this.approvalSigning !== undefined && !builtNew) {
      if (slug === undefined || !isSiteSlug(slug)) return { kind: 'slug-unavailable' };
      if (demoId === undefined || !isDemoId(demoId)) return { kind: 'demo-id-unavailable' };
      try {
        signature = this.approvalSigning.sign({
          approval_id: approvalId,
          approved_at: approvedAt,
          demo_id: demoId,
          expires_at: wholeSecondIso(Date.parse(approvedAt) + APPROVAL_WINDOW_MS),
          promotion_id: requestId,
          slug,
        });
      } catch {
        return { kind: 'signing-failed' };
      }
    }

    const previousSignatures = this.approvalSignatures;
    if (signature !== undefined) {
      // A fresh approval replaces the request's earlier signatures: they stay on record, as dead.
      const next = new Map<string, ApprovalSignatureRecord>();
      for (const [id, record] of previousSignatures)
        next.set(id, record.request_id === requestId ? { ...record, live: false } : record);
      next.set(approvalId, {
        request_id: requestId,
        approval_id: approvalId,
        signature,
        live: true,
      });
      this.approvalSignatures = next;
    }

    const approved: PromotionRequest = {
      ...existing,
      state: 'approved',
      // A request failed earlier holds no live approval; any it does hold is kept as an earlier one.
      earlier_approvals:
        existing.approval === null
          ? existing.earlier_approvals
          : [...existing.earlier_approvals, existing.approval],
      failure: null,
      earlier_failures:
        existing.failure === null
          ? existing.earlier_failures
          : [...existing.earlier_failures, existing.failure],
      approval: {
        approval_id: approvalId,
        tenant_id: existing.tenant_id,
        approved_at: approvedAt,
        scopes: [...APPROVAL_SCOPES],
      },
    };
    const record = this.tenants.get(existing.tenant_id);
    // Fields are replaced, never edited in place, so holding them is a copy.
    const before = record === undefined ? undefined : { tenant: record.tenant, demo: record.demo };
    const sequenceBefore = this.sequence;
    const ownerBefore = this.owners.get(existing.tenant_id);
    this.owners.set(existing.tenant_id, signupAddress);
    this.requests.set(requestId, approved);

    if (record !== undefined) {
      record.demo = { ...record.demo, state: 'PROMOTING' };
      record.tenant = { ...record.tenant, tier: 'essentials', state: 'provisioning' };
      if (this.settleOnApprove) this.settle(existing.tenant_id);
    }
    try {
      this.persist();
    } catch (error) {
      this.requests.set(requestId, existing);
      this.approvalSignatures = previousSignatures;
      if (ownerBefore === undefined) this.owners.delete(existing.tenant_id);
      else this.owners.set(existing.tenant_id, ownerBefore);
      if (record !== undefined && before !== undefined) {
        record.tenant = before.tenant;
        record.demo = before.demo;
      }
      this.sequence = sequenceBefore;
      throw error;
    }
    return { kind: 'approved', request: approved };
  }

  /**
   * Records the owner's one approval of a tenant's departure, with the scope `departure` and no
   * other. An already approved departure is returned exactly as it is, so a second approve changes
   * nothing and keeps the first approval. The approval erases nothing; it is the record the
   * controller reads to plan the departure.
   */
  approveDeparture(tenantId: string): ApproveDepartureOutcome {
    this.refresh?.();
    if (this.refused(tenantId)) return { kind: 'no-tenant' };
    const existing = this.departures.get(tenantId);
    if (existing !== undefined) return { kind: 'approved', departure: existing };
    if (!this.tenants.has(tenantId)) return { kind: 'no-tenant' };
    const departure: Departure = {
      tenant_id: tenantId,
      approval: {
        approval_id: this.newId(),
        tenant_id: tenantId,
        approved_at: this.now().toISOString(),
        scopes: [...DEPARTURE_APPROVAL_SCOPES],
      },
      progress: [],
      backup_key_destroyed_at: null,
    };
    this.departures.set(tenantId, departure);
    try {
      this.persist();
    } catch (error) {
      this.departures.delete(tenantId);
      throw error;
    }
    return { kind: 'approved', departure };
  }

  /** Every approved departure, oldest approval first. */
  listDepartures(): Departure[] {
    this.refresh?.();
    return [...this.departures.values()].sort((a, b) =>
      a.approval.approved_at.localeCompare(b.approval.approved_at)
    );
  }

  /**
   * Records one progress event the controller reported for a departure. The backup key counts as
   * destroyed only when the controller reports the erase-backup-identity step complete, and from
   * the first such report; no other event, and nothing the portal does, sets it.
   */
  recordDepartureProgress(tenantId: string, event: DepartureProgress): DepartureProgressOutcome {
    this.refresh?.();
    const existing = this.departures.get(tenantId);
    if (existing === undefined) return { kind: 'no-departure' };
    const destroyed =
      event.type === 'step-complete' && event.step === KEY_DESTROYED_STEP
        ? (existing.backup_key_destroyed_at ?? event.at)
        : existing.backup_key_destroyed_at;
    const next: Departure = {
      ...existing,
      progress: [...existing.progress, { ...event }],
      backup_key_destroyed_at: destroyed,
    };
    this.departures.set(tenantId, next);
    try {
      this.persist();
    } catch (error) {
      this.departures.set(tenantId, existing);
      throw error;
    }
    return { kind: 'recorded', departure: next };
  }

  /** Finishes provisioning a tenant that was approved: it gets its site, hostnames and invoice reference. */
  settle(tenantId: string): void {
    const record = this.tenants.get(tenantId);
    if (record === undefined || record.tenant.tier !== 'essentials') return;
    this.sequence += 1;
    record.demo = { ...record.demo, state: 'PROMOTED' };
    record.tenant = {
      ...record.tenant,
      state: 'live',
      invoice_ref: `MOCK_INVOICE_REF_${String(this.sequence)}`,
      hostnames: [`essentials-${String(this.sequence)}.example.test`],
    };
  }
}

/** The in-memory mock's name for the same store. */
export { ProvisioningStore as MockStore };
