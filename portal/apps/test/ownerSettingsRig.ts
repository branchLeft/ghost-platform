import type {
  HistoryEntry,
  OwnerDb,
  TenantLimits,
  TenantSettingsView,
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

interface FakeTenant {
  limits: TenantLimits;
  history: HistoryEntry[];
}

const FIELDS = ['limit_storage_mb', 'limit_monthly_mail', 'limit_memory_mb'] as const;
const KEYS: Readonly<Record<(typeof FIELDS)[number], keyof TenantLimits>> = {
  limit_storage_mb: 'storageMb',
  limit_monthly_mail: 'monthlyMail',
  limit_memory_mb: 'memoryMb',
};

/**
 * An in-memory stand-in for the register's settings rows. `setLimits` writes the
 * row and, as the register's trigger does in the same transaction, one history
 * row per limit that changed. `setLimitsUnrecorded` writes the row only: it is
 * the path the sabotage test swaps in, to prove a change that skips history is
 * caught. Nothing is stored outside this object.
 */
export class FakeSettingsStore {
  readonly tenants = new Map<string, FakeTenant>();
  /** Every change the console made, by name and tenant. */
  readonly calls: string[] = [];

  constructor(registered: readonly string[]) {
    for (const id of registered) {
      const limits = { storageMb: 100, monthlyMail: 10, memoryMb: 256 };
      this.tenants.set(id, { limits, history: [] });
    }
  }

  private tenant(tenantId: string): FakeTenant {
    const found = this.tenants.get(tenantId);
    if (found === undefined) throw new NotRegisteredFake();
    return found;
  }

  private view(tenantId: string): TenantSettingsView {
    const t = this.tenant(tenantId);
    return {
      tenantId,
      tier: 'essentials',
      limits: { ...t.limits },
      mailIdentity: null,
      federationEnabled: false,
      placement: { ring: 'production', host: null, slot: null },
    } as unknown as TenantSettingsView;
  }

  db(): Pick<OwnerDb, 'listTenants' | 'settingsOf' | 'historyOf' | 'setLimits'> & {
    setLimitsUnrecorded: (tenantId: string, limits: TenantLimits) => Promise<TenantSettingsView>;
  } {
    const write = (tenantId: string, limits: TenantLimits, recorded: boolean) => {
      const t = this.tenant(tenantId);
      const before = { ...t.limits };
      t.limits = { ...limits };
      if (recorded) {
        for (const field of FIELDS) {
          const key = KEYS[field];
          if (before[key] === limits[key]) continue;
          t.history.push({
            field,
            oldValue: before[key] === null ? null : String(before[key]),
            newValue: limits[key] === null ? null : String(limits[key]),
            changedAt: new Date(NOW * 1000),
            changedBy: 'owner-test',
            changedByLogin: 'owner-test',
          } as HistoryEntry);
        }
      }
      return this.view(tenantId);
    };
    return {
      listTenants: async () =>
        [...this.tenants.keys()].map((tenantId) => ({
          tenantId,
          zitadelOrgId: 'org-x',
          kind: 'real',
        })) as unknown as Awaited<ReturnType<OwnerDb['listTenants']>>,
      settingsOf: async (tenantId: string) =>
        this.tenants.has(tenantId) ? this.view(tenantId) : null,
      historyOf: async (tenantId: string) => {
        this.tenant(tenantId);
        return [...this.tenant(tenantId).history];
      },
      setLimits: async (tenantId: string, limits: TenantLimits) => {
        this.calls.push(`limits:${tenantId}`);
        this.tenant(tenantId);
        return write(tenantId, limits, true);
      },
      setLimitsUnrecorded: async (tenantId: string, limits: TenantLimits) => {
        this.calls.push(`limits:${tenantId}`);
        this.tenant(tenantId);
        return write(tenantId, limits, false);
      },
    };
  }
}

class NotRegisteredFake extends Error {
  constructor() {
    super('not registered');
    this.name = 'SettingTenantNotRegisteredError';
  }
}

export interface SettingsRig {
  readonly console_: Running;
  readonly issuer: FakeIssuer;
  readonly store: FakeSettingsStore;
  readonly errors: string[];
  ownerBrowser(): Promise<Browser>;
  post(
    browser: Browser,
    path: string,
    fields: Record<string, string>
  ): ReturnType<Browser['request']>;
  close(): Promise<void>;
}

export async function startSettingsRig(
  options: {
    readonly build?: typeof createOwnerConsole;
    readonly registered?: readonly string[];
  } = {}
): Promise<SettingsRig> {
  const store = new FakeSettingsStore(options.registered ?? []);
  const db = store.db();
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
        listOverdue: () => Promise.resolve([]),
        listBilling: () => Promise.resolve([]),
        ...db,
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
