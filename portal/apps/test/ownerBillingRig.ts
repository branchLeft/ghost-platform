import {
  InvalidPaymentStateError,
  TenantNotBillableError,
  TenantNotRegisteredError,
  type BillingView,
  type OwnerDb,
  type PaymentState,
} from 'ghost-platform-portal-data/owner';
import { createOwnerConsole } from '../src/console/app.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_CONSOLE,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  OWNER_ORG,
  PROJECT_ID,
} from './idp.js';

/** The billing methods the console's billing screen may call, and nothing else. */
export type BillingDb = Pick<
  OwnerDb,
  'setPaymentState' | 'setBillingReference' | 'listOverdue' | 'listBilling'
>;

/**
 * An in-memory stand-in for the data layer's billing rows. It enforces what the
 * real one does at the boundary (a registered real tenant only, a known state),
 * so the screen's refusals are tested against the same answers. Nothing is stored.
 */
export class FakeBillingStore {
  readonly rows = new Map<string, BillingView>();
  /** Every call the console made, by name and tenant: the change record. */
  readonly calls: string[] = [];

  constructor(readonly registered: readonly string[]) {}

  private row(tenantId: string): BillingView {
    const existing = this.rows.get(tenantId);
    if (existing !== undefined) return existing;
    const fresh: BillingView = {
      tenantId,
      billingReference: null,
      paymentState: 'unpaid',
      stateChangedAt: new Date(NOW),
    };
    this.rows.set(tenantId, fresh);
    return fresh;
  }

  private assertBillable(tenantId: string): void {
    if (!this.registered.includes(tenantId)) throw new TenantNotRegisteredError();
  }

  db(): BillingDb {
    return {
      setPaymentState: async (tenantId: string, state: string) => {
        this.calls.push(`state:${tenantId}`);
        this.assertBillable(tenantId);
        if (!['unpaid', 'paid', 'overdue'].includes(state)) throw new InvalidPaymentStateError();
        const next: BillingView = { ...this.row(tenantId), paymentState: state as PaymentState };
        this.rows.set(tenantId, next);
        return next;
      },
      setBillingReference: async (tenantId: string, reference: string | null) => {
        this.calls.push(`reference:${tenantId}`);
        this.assertBillable(tenantId);
        const next: BillingView = { ...this.row(tenantId), billingReference: reference };
        this.rows.set(tenantId, next);
        return next;
      },
      listOverdue: async () => [...this.rows.values()].filter((r) => r.paymentState === 'overdue'),
      listBilling: async () => [...this.rows.values()],
    } as unknown as BillingDb;
  }
}

/** Refused by the data layer for a tenant that is a demo slot, not a real tenant. */
export const NOT_BILLABLE = TenantNotBillableError;

export interface BillingRig {
  readonly console_: Running;
  readonly issuer: FakeIssuer;
  readonly store: FakeBillingStore;
  /** The lines the console wrote through `onError`. */
  readonly errors: string[];
  ownerBrowser(): Promise<Browser>;
  post(
    browser: Browser,
    path: string,
    fields: Record<string, string>
  ): ReturnType<Browser['request']>;
  close(): Promise<void>;
}

/** Form fields for one tenant's state change; test values only. */
export const STATE_FORM = (tenant: string, state: string): Record<string, string> => ({
  tenant_id: tenant,
  state,
});

/** Form fields for one tenant's reference change; test values only. */
export const REFERENCE_FORM = (tenant: string, reference: string): Record<string, string> => ({
  tenant_id: tenant,
  reference,
});

export async function startBillingRig(
  options: {
    readonly build?: typeof createOwnerConsole;
    readonly registered?: readonly string[];
  } = {}
): Promise<BillingRig> {
  const store = new FakeBillingStore(options.registered ?? []);
  const errors: string[] = [];
  const issuer = new FakeIssuer();
  const build = options.build ?? createOwnerConsole;
  const console_ = await serve((origin) =>
    build({
      issuer: ISSUER,
      clientId: CLIENT_CONSOLE,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      customerPortalOrigin: 'https://portal.example.test',
      ownerOrgId: OWNER_ORG,
      db: {
        listHealth: () => Promise.resolve([]),
        listSupportRequests: () => Promise.resolve([]),
        countProfessionalEnquiries: () => Promise.resolve(0),
        listErasureRequests: () => Promise.resolve([]),
        erasuresWaiting: () => Promise.resolve({ count: 0, oldest: null }),
        waitingCount: () => Promise.resolve(0),
        trialErasures: () => Promise.resolve({ erased: 0, heldBack: 0, ranAt: null }),
        ...store.db(),
      } as unknown as OwnerDb,
      secureCookies: false,
      clock: () => NOW,
      fetch: issuer.fetch,
      fetchKeys: async () => jwks,
      onError: (line) => errors.push(line),
    })
  );
  return {
    console_,
    issuer,
    store,
    errors,
    async ownerBrowser() {
      const browser = new Browser(console_.origin);
      const token = mint({ org: OWNER_ORG, client: CLIENT_CONSOLE, role: 'owner' });
      await browser.finish(issuer.issue(token));
      return browser;
    },
    post: (browser, path, fields) =>
      browser.request(path, {
        method: 'POST',
        headers: {
          origin: console_.origin,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(fields).toString(),
      }),
    close: () => console_.close(),
  };
}
