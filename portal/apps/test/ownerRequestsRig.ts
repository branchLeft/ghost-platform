import type { AddressInfo } from 'node:net';
import type { ApprovalReadiness, EstateSettings, OwnerDb } from 'ghost-platform-portal-data/owner';
import type { DocumentsGate } from '../../../services/provisioning-controller/src/service/documentsGate.js';
import { createMock, type Mock } from '../../../services/provisioning-controller/mock/server.js';
import { createOwnerConsole } from '../src/console/app.js';
import type { ApprovedMove } from '../src/console/moveRecord.js';
import type { SignupLock } from '../src/console/signupLock.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_CONSOLE,
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  OWNER_ORG,
  PROJECT_ID,
} from './idp.js';

export const TENANT_ONE = '11111111-1111-4111-8111-111111111111';
export const TENANT_TWO = '22222222-2222-4222-8222-222222222222';
export const TENANT_THREE = '33333333-3333-4333-8333-333333333333';
export const OWNER_CREDENTIAL = 'TEST_OWNER_CREDENTIAL';
export const TENANT_CREDENTIAL = 'TEST_TENANT_CREDENTIAL';

/** The synthetic verified address the rig's register holds for a demo. */
export const signupAddressFor = (demoId: string): string => `signup-${demoId}@example.test`;

export interface Rig {
  readonly mock: Mock;
  readonly api: { readonly baseUrl: string; close(): Promise<void> };
  readonly console_: Running;
  readonly issuer: FakeIssuer;
  /** Every `approve` the mock was asked to make, whether or not it changed anything. */
  readonly approveCalls: string[];
  /** The sign-up address each of those calls carried; undefined where it carried none. */
  readonly approveAddresses: (string | undefined)[];
  /** Every departure approval the mock was asked to record, whether or not it changed anything. */
  readonly departureCalls: string[];
  /** The demo ids the owner's stop was recorded for, in order. */
  readonly stops: string[];
  /** The lines the console wrote through `onError`. */
  readonly errors: string[];
  /** Every approval the console wrote to the portal database, in order (repeats included). */
  readonly recorded: {
    approvalId: string;
    tenantId: string;
    approvedAt: string;
    scopes: readonly string[];
  }[];
  /** Every move the console wrote with an approval, in order (repeats included). */
  readonly moves: ApprovedMove[];
  /** Every tenant the console marked paid, with the reference it was given, in order. */
  readonly paid: { tenantId: string; reference: string }[];
  /** Every invoice reference the console recorded when an invoice was sent, in order. */
  readonly references: { tenantId: string; reference: string }[];
  /** A browser signed in to the console as the owner. */
  ownerBrowser(): Promise<Browser>;
  /** A POST with this console's origin, as a form submit from its own page. */
  post(
    browser: Browser,
    path: string,
    fields: Record<string, string>
  ): ReturnType<Browser['request']>;
  close(): Promise<void>;
}

export interface RigOptions {
  /** The owner credential the console presents; the mock's own is `OWNER_CREDENTIAL`. */
  readonly consoleCredential?: string;
  /** Left out, the console is built with no provisioning configuration. */
  readonly provisioned?: boolean;
  /** Receives each approval mail the console sends: the address only. Left out, none is sent. */
  readonly approvalMail?: (to: string) => Promise<void>;
  /** Replaces the console builder, for a sabotaged copy of it. */
  readonly build?: typeof createOwnerConsole;
  /** The API origin the console is given, when it should point somewhere else. */
  readonly baseUrl?: string;
  /** The tenants the console's register lists; none when left out. */
  readonly registered?: readonly string[];
  /** Demos whose request the register cannot find; every other demo has one. */
  readonly demosWithoutRequest?: readonly string[];
  /** What the controller's approval waits on; left out, no tenant has a document pending. */
  readonly documents?: DocumentsGate;
  /** Replaces the console's own check of which tenants the register holds, e.g. with the real owner role's. */
  readonly registeredAmong?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /** The names each tenant chose; left out, no tenant has a name held. */
  readonly namesOf?: (
    ids: readonly string[]
  ) => Promise<ReadonlyMap<string, { siteName: string | null; publicationName: string | null }>>;
  /** The lock the console shares with the expiry tick; left out, the console keeps its own. */
  readonly signupLock?: SignupLock;
  /** Tenants whose register row has gone (a sign-up that lapsed): the register no longer holds them. */
  readonly lapsed?: readonly string[];
  /** The database refuses every approval write, as it does for a tenant that is not registered. */
  readonly recordFails?: boolean;
  /** Replaces the approval writer, e.g. with the real owner role's, or one that fails once. */
  readonly recordApproval?: (approval: Rig['recorded'][number]) => Promise<unknown>;
  /** The trials the console's stop list shows, by demo id; none when left out. */
  readonly running?: readonly string[];
  /** The running trials that have a move approval, live or ended: not stoppable. */
  readonly approved?: readonly string[];
  /** Replaces the console's read of a trial's verified address, e.g. with the real owner role's. */
  readonly demoRequest?: OwnerDb['demoRequest'];
  /** The estate's placement settings the console is given; left out, it only records approvals. */
  readonly estate?: EstateSettings;
  /** What the console reads of a tenant before approving, when `estate` is given; ready by default. */
  readonly readiness?: (tenantId: string, demoId: string) => Promise<ApprovalReadiness | null>;
  /** Replaces the console's mark-paid write, e.g. with the real owner role's; recorded either way. */
  readonly markPaid?: (tenantId: string, reference: string) => Promise<unknown>;
  /** The writer, e.g. the real owner role's `approveAndPlace`; it gets the estate, or undefined, and the move. */
  readonly approveAndPlace?: (
    approval: Rig['recorded'][number],
    estate: EstateSettings | undefined,
    move: ApprovedMove | undefined
  ) => Promise<unknown>;
}

/** A tenant that is paid, has a real organisation and has room: nothing stands in the way. */
export const READY: ApprovalReadiness = {
  payment: 'paid',
  billingReference: 'INV-1',
  signIn: 'ready',
  place: 'free',
  blockers: [],
};

/** The request ids the mock hands out, in order, so a test can name them. */
export const requestId = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * The in-memory provisioning mock, served through the generated server on a
 * loopback port, and an owner console pointed at it. No database is involved.
 */
export async function startRig(options: RigOptions = {}): Promise<Rig> {
  let counter = 0;
  let minute = 0;
  const approveCalls: string[] = [];
  const approveAddresses: (string | undefined)[] = [];
  const departureCalls: string[] = [];
  const mock = createMock({
    credentials: {
      owner: OWNER_CREDENTIAL,
      tenants: new Map([[TENANT_CREDENTIAL, TENANT_ONE]]),
    },
    tenants: [TENANT_ONE, TENANT_TWO, TENANT_THREE],
    ...(options.documents === undefined ? {} : { documents: options.documents }),
    newId: () => {
      counter += 1;
      return requestId(counter);
    },
    now: () => new Date(Date.UTC(2026, 0, 1, 0, minute++)),
  });
  // Seeding the demos used ids and times; the requests start from the first.
  counter = 0;
  minute = 0;
  const realApprove = mock.store.approve.bind(mock.store);
  mock.store.approve = (id, address) => {
    approveCalls.push(id);
    approveAddresses.push(address);
    return realApprove(id, address);
  };
  const realApproveDeparture = mock.store.approveDeparture.bind(mock.store);
  mock.store.approveDeparture = (tenantId) => {
    departureCalls.push(tenantId);
    return realApproveDeparture(tenantId);
  };
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${String((mock.server.address() as AddressInfo).port)}`;
  const api = {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        mock.server.close(() => resolve());
        mock.server.closeAllConnections();
      }),
  };

  const errors: string[] = [];
  const recorded: Rig['recorded'] = [];
  const moves: ApprovedMove[] = [];
  const paid: Rig['paid'] = [];
  const references: Rig['references'] = [];
  const stops: string[] = [];
  const issuer = new FakeIssuer();
  const build = options.build ?? createOwnerConsole;
  const console_ = await serve((origin) =>
    build({
      issuer: ISSUER,
      clientId: CLIENT_CONSOLE,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      ownerOrgId: OWNER_ORG,
      db: {
        listHealth: () =>
          Promise.resolve(
            (options.registered ?? []).map((tenantId) => ({ tenantId, health: null }))
          ),
        listSupportRequests: () => Promise.resolve([]),
        countProfessionalEnquiries: () => Promise.resolve(0),
        listErasureRequests: () => Promise.resolve([]),
        erasuresWaiting: () => Promise.resolve({ count: 0, oldest: null }),
        waitingCount: () => Promise.resolve(0),
        trialErasures: () => Promise.resolve({ erased: 0, heldBack: 0, ranAt: null }),
        registeredAmong:
          options.registeredAmong ??
          ((ids: readonly string[]) =>
            Promise.resolve(new Set(ids.filter((id) => !(options.lapsed ?? []).includes(id))))),
        setBillingReference: (tenantId: string, reference: string) => {
          references.push({ tenantId, reference });
          return Promise.resolve({});
        },
        namesOf:
          options.namesOf ??
          ((): Promise<
            ReadonlyMap<string, { siteName: string | null; publicationName: string | null }>
          > => Promise.resolve(new Map())),
        // Every approval goes through the checked write; with no estate it only records.
        approveAndPlace: (
          approval: Rig['recorded'][number],
          estate: EstateSettings | undefined,
          move: ApprovedMove | undefined
        ) => {
          if (options.approveAndPlace !== undefined)
            return options.approveAndPlace(approval, estate, move);
          // A test's own writer, such as the real owner role's, in place of the recording stub.
          if (options.recordApproval !== undefined) return options.recordApproval(approval);
          if (options.recordFails === true)
            return Promise.reject(new Error('refused by the table'));
          recorded.push(approval);
          if (move !== undefined) moves.push(move);
          return Promise.resolve({ inserted: true });
        },
        approvalReadinessOf: (tenantId: string, _estate: unknown, demoId: string) =>
          options.readiness === undefined
            ? Promise.resolve(READY)
            : options.readiness(tenantId, demoId),
        markPaid: (tenantId: string, reference: string) => {
          paid.push({ tenantId, reference });
          return options.markPaid === undefined
            ? Promise.resolve({})
            : options.markPaid(tenantId, reference);
        },
        recordReference: (tenantId: string, reference: string) => {
          references.push({ tenantId, reference });
          return Promise.resolve({});
        },
        runningDemos: () =>
          Promise.resolve(
            (options.running ?? []).map((demoId) => ({
              demoId,
              state: 'LIVE',
              leaseIssuedAt: null,
              leaseEndsAt: new Date(Date.UTC(2026, 0, 8)),
              hostname: 'trial-host',
            }))
          ),
        movedDemoIds: () => Promise.resolve(new Set(options.approved ?? [])),
        heldDemoIds: () => Promise.resolve(new Set<string>()),
        noEndDateDemoIds: () => Promise.resolve(new Set<string>()),
        requestDemoStop: (demoId: string) => {
          stops.push(demoId);
          return Promise.resolve();
        },
        demoRequest:
          options.demoRequest ??
          ((demoId: string) =>
            Promise.resolve(
              (options.demosWithoutRequest ?? []).includes(demoId)
                ? undefined
                : { demoId, verifiedAddress: signupAddressFor(demoId) }
            )),
      } as unknown as OwnerDb,
      secureCookies: false,
      ...(options.estate === undefined ? {} : { estate: options.estate }),
      clock: () => NOW,
      fetch: issuer.fetch,
      fetchKeys: async () => jwks,
      onError: (line) => errors.push(line),
      ...(options.signupLock === undefined ? {} : { signupLock: options.signupLock }),
      ...(options.approvalMail === undefined ? {} : { approvalMail: options.approvalMail }),
      ...(options.provisioned === false
        ? {}
        : {
            provisioning: {
              baseUrl: options.baseUrl ?? baseUrl,
              ownerCredential: options.consoleCredential ?? OWNER_CREDENTIAL,
            },
          }),
    })
  );

  return {
    mock,
    api,
    console_,
    issuer,
    approveCalls,
    approveAddresses,
    departureCalls,
    stops,
    errors,
    recorded,
    moves,
    paid,
    references,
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
    close: async () => {
      await console_.close();
      await api.close();
    },
  };
}

/** A tenant organisation's id, as the identity provider would issue it. */
export const TENANT_ORG = 'org-tenant';

/** Every way into the console that is not the owner organisation holding the owner role. */
export const NOT_THE_OWNER = [
  {
    why: 'a tenant administrator, in the console client',
    org: TENANT_ORG,
    client: CLIENT_CONSOLE,
    role: 'tenant-admin',
  },
  {
    why: 'a tenant administrator, in the tenant portal client',
    org: TENANT_ORG,
    client: CLIENT_PORTAL,
    role: 'tenant-admin',
  },
  {
    why: 'a tenant organisation handed the owner role',
    org: TENANT_ORG,
    client: CLIENT_CONSOLE,
    role: 'owner',
  },
  {
    why: 'the owner organisation holding only the tenant role',
    org: OWNER_ORG,
    client: CLIENT_CONSOLE,
    role: 'tenant-admin',
  },
  {
    why: "the owner's token issued to the portal client",
    org: OWNER_ORG,
    client: CLIENT_PORTAL,
    role: 'owner',
  },
] as const;
