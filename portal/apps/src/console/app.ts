import type { BlockList } from 'node:net';
import {
  CALLBACK_PATH,
  createTokenVerifier,
  ROLE_OWNER,
} from 'ghost-platform-identity/dist/index.js';
import type { TokenVerifierOptions } from 'ghost-platform-identity/dist/index.js';
import { OwnerDb, parseAdminTheme, type EstateSettings } from 'ghost-platform-portal-data/owner';
import { renderErasureQueue, renderErasuresWaiting } from '../shell/erasureHtml.js';
import { renderHealth } from '../shell/healthHtml.js';
import { escapeHtml } from '../shell/html.js';
import { renderSupportQueue } from '../shell/supportAccessHtml.js';
import { createShell, type Signed } from '../shell/app.js';
import { portalRefusalPage } from '../shell/portalRefusalPage.js';
import { createApprovalReconciler } from './approvalReconcile.js';
import { createDeparturesScreen, DEPARTURES_PATH } from './departuresScreen.js';
import { createBillingScreen } from './billingScreen.js';
import { createDocumentsScreen } from './documentsScreen.js';
import { createSettingsScreen } from './settingsScreen.js';
import { createHoldsScreen } from './holdsScreen.js';
import { createSafetyScreen } from './safetyScreen.js';
import {
  approvalRecorder,
  createRequestsScreen,
  NO_TRIAL_DEMO_ID,
  QUEUE_PATH,
  WAITING_STEPS,
  type ProvisioningOptions,
  type WaitingStep,
} from './requestsScreen.js';
import { createSignupLock, type SignupLock } from './signupLock.js';
import { createTicketsScreen } from './ticketsScreen.js';
import { safeReturnPath } from './returnPath.js';
import { createTrialsScreen } from './trialsScreen.js';

/** The signed-in action that saves the admin's colour theme. */
const THEME_PATH = '/theme';

/** The line under a list for approvals the API has and the database is holding back, by reason. */
const WAITING_NOTICE: Readonly<Record<WaitingStep, string>> = {
  'not-paid': 'Approved, waiting for payment:',
  'name-missing': 'Approved, waiting for a name:',
  'sign-in-not-ready': 'Approved, waiting for a log-in:',
  'no-free-place': 'Approved, waiting for a server place:',
};

export interface OwnerConsoleOptions {
  readonly issuer: string;
  /** The console's own client id; the portal's is never given to this application. */
  readonly clientId: string;
  readonly projectId: string;
  readonly publicOrigin: string;
  /** The owner's own organisation, and no other. */
  readonly ownerOrgId: string;
  readonly db: OwnerDb;
  /**
   * The provisioning API and the owner credential. Absent, the request queue,
   * Approve and the ticket list are not served and have no nav entry.
   */
  readonly provisioning?: ProvisioningOptions;
  /**
   * The estate's placement settings. Given, an approval also gives a new tenant
   * its host, slot and storage names; absent, it only records the approval.
   */
  readonly estate?: EstateSettings;
  readonly secureCookies: boolean;
  readonly clock?: () => number;
  readonly fetch?: typeof fetch;
  readonly fetchKeys?: TokenVerifierOptions['fetchKeys'];
  readonly sessionSeconds?: number;
  /** Receives one line per swallowed handler error: the step and the error name only. */
  readonly onError?: (line: string) => void;
  /**
   * The proxies whose `X-Forwarded-For` is believed. Given, `GET /login` and
   * the callback are limited per client address; absent, they are not.
   */
  readonly trustedProxies?: BlockList;
  /**
   * Shared with the sign-up expiry tick (`main.ts`), so an approval is never sent while the tick
   * is deciding what lapsed. Absent, the console keeps one of its own.
   */
  readonly signupLock?: SignupLock;
}

/**
 * The owner console. It admits only the owner's organisation holding the owner
 * role, and it alone reads across tenants, through the owner entry point of the
 * data layer. It shares no code path with the tenant portal beyond the page
 * shell and the sign-in plumbing.
 */
export function createOwnerConsole(options: OwnerConsoleOptions) {
  const verifier = createTokenVerifier({
    issuer: options.issuer,
    clientId: options.clientId,
    requiredRole: ROLE_OWNER,
    allowedOrgIds: new Set([options.ownerOrgId]),
    leewaySeconds: 30,
    clock: options.clock,
    fetchKeys: options.fetchKeys,
  });
  const recorder = approvalRecorder(options.db, options.estate);
  const signupLock = options.signupLock ?? createSignupLock();
  // The database's rules (paid, named, signed in) hold for every approval, with or without the
  // estate's settings; the console asks the same questions before it calls the provisioning API.
  const estate = options.estate;
  const checks = {
    readinessOf: (tenantId: string, demoId: string | undefined) =>
      options.db.approvalReadinessOf(tenantId, estate, demoId),
    markPaid: (tenantId: string, reference: string) => options.db.markPaid(tenantId, reference),
    recordReference: (tenantId: string, reference: string) =>
      options.db.setBillingReference(tenantId, reference),
  };
  const requests = createRequestsScreen(
    options.provisioning,
    options.ownerOrgId,
    async (demoId, tenantId) =>
      demoId === NO_TRIAL_DEMO_ID
        ? options.db.signupAddressOf(tenantId)
        : (await options.db.demoRequest(demoId))?.verifiedAddress,
    recorder,
    (tenantIds) => options.db.registeredAmong(tenantIds),
    signupLock,
    checks,
    (tenantIds) => options.db.namesOf(tenantIds)
  );
  const tickets = createTicketsScreen(options.provisioning, options.ownerOrgId);
  const departures = createDeparturesScreen(
    options.provisioning,
    options.ownerOrgId,
    async () => (await options.db.listHealth()).map((tenant) => tenant.tenantId),
    recorder
  );
  const trials = createTrialsScreen(
    options.ownerOrgId,
    async () =>
      (await options.db.runningDemos()).map((demo) => ({
        demoId: demo.demoId,
        state: demo.state,
        hostname: demo.hostname,
        leaseEndsAt: demo.leaseEndsAt,
      })),
    async () => {
      // A trial is not stoppable when a move is approved for it or an upgrade hold is open on it.
      const [moved, held] = await Promise.all([
        options.db.movedDemoIds(),
        options.db.heldDemoIds(),
      ]);
      return new Set([...moved, ...held]);
    },
    (demoId) => options.db.requestDemoStop(demoId),
    () => options.db.noEndDateDemoIds(),
    (demoId) => options.db.giveNoEndDate(demoId)
  );
  const documents = createDocumentsScreen(options.db, options.ownerOrgId);
  const billing = createBillingScreen(options.db, options.ownerOrgId, options.onError);
  const settings = createSettingsScreen(options.db, options.ownerOrgId, options.onError);
  const holds = createHoldsScreen(options.db);
  const safety = createSafetyScreen(options.db, options.ownerOrgId, options.onError);
  // An approval the API accepted but the database write lost is written again when the owner
  // opens either list (and on the timer in main.ts): see approvalReconcile.ts.
  const reconciler =
    options.provisioning === undefined
      ? undefined
      : createApprovalReconciler(options.provisioning, recorder, options.onError);
  const reconciling = <
    P extends Record<string, (bound: true, identity: Signed) => Promise<string>>,
  >(
    pages: P,
    paths: readonly string[]
  ): P =>
    Object.fromEntries(
      Object.entries(pages).map(([path, page]) => [
        path,
        !paths.includes(path) || reconciler === undefined
          ? page
          : async (bound: true, identity: Signed) => {
              const outcome = await reconciler.run().catch(() => undefined);
              // An approval for a tenant with no register row yet is as unrecorded as one the
              // database refused: the notice counts both, and clears when it is written.
              const waiting = outcome === undefined ? 0 : outcome.failed + outcome.missing;
              const unrecorded =
                waiting > 0
                  ? `<p>Approvals not yet recorded, being tried again: ${String(waiting)}</p>`
                  : '';
              const held = WAITING_STEPS.flatMap((step) => {
                const count = outcome?.waiting?.[step] ?? 0;
                return count > 0 ? [`<p>${WAITING_NOTICE[step]} ${String(count)}</p>`] : [];
              }).join('');
              return (await page(bound, identity)) + unrecorded + held;
            },
      ])
    ) as P;
  return createShell<true>({
    issuer: options.issuer,
    clientId: options.clientId,
    projectId: options.projectId,
    redirectUri: `${options.publicOrigin}${CALLBACK_PATH}`,
    publicOrigin: options.publicOrigin,
    cookiePrefix: 'console',
    refusalPage: portalRefusalPage({ title: 'OWNER_CONSOLE', signOutLabel: 'Log out' }),
    // The sign-in service reuses a browser's single open session without asking, whatever
    // organisation it belongs to. Naming the owner's organisation makes it pass over every other
    // one and ask for the owner's log-in, so a customer's session cannot shut the owner out.
    extraScopes: [`urn:zitadel:iam:org:id:${options.ownerOrgId}`],
    verifier,
    secureCookies: options.secureCookies,
    title: 'Owner console',
    // The owner's own look, approved with the wording: a neon-green reverse pilcrow and
    // ADMIN CONSOLE in monospace at the head of the header.
    headerBrand: { mark: '\u204B', text: 'ADMIN CONSOLE' },
    // Approvals, Trials, Upgrade requests, Home, then the way out (the sign-out is always last).
    // The other screens have no approved menu words yet, so they are not in the menu; their pages
    // stay served by address until their words are approved.
    nav: [...requests.nav, ...trials.nav, ...holds.nav, { label: 'Home', href: '/' }],
    pages: {
      ...reconciling(requests.pages, [QUEUE_PATH]),
      ...tickets.pages,
      ...reconciling(departures.pages, [DEPARTURES_PATH]),
      ...trials.pages,
      ...documents.pages,
      ...billing.pages,
      ...holds.pages,
      ...safety.pages,
      ...settings.pages,
    },
    formLimits: documents.formLimits,
    signOutLabel: 'Log out',
    // The admin's own colour theme, kept per account across browsers (migration 0057).
    themeOf: (identity) => options.db.adminThemeOf(identity.subject),
    theme: { action: THEME_PATH, labels: { light: 'THEME_LIGHT', dark: 'THEME_DARK' } },
    clock: options.clock,
    fetch: options.fetch,
    sessionSeconds: options.sessionSeconds,
    onError: options.onError,
    ...(options.trustedProxies === undefined
      ? {}
      : { clientLimit: { trustedProxies: options.trustedProxies } }),
    bind: async () => true,
    landing: async () => {
      const [tenants, requests, waiting, erasures, enquiries, owed, trials] = await Promise.all([
        options.db.listHealth(),
        options.db.listSupportRequests(),
        options.db.waitingCount(),
        options.db.listErasureRequests(),
        options.db.countProfessionalEnquiries(),
        options.db.erasuresWaiting(),
        options.db.trialErasures(),
      ]);
      const rows = tenants
        .map((t) => `<li><code>${escapeHtml(t.tenantId)}</code>${renderHealth(t.health)}</li>`)
        .join('');
      const erased =
        trials.ranAt === null
          ? '<p>TRIAL_ERASURE_NOT_RUN_YET</p>'
          : `<p>TRIAL_RECORDS_ERASED ${trials.erased}</p><p>TRIAL_RECORDS_HELD_BACK ${trials.heldBack}</p><p>TRIAL_ERASURE_LAST_RUN ${trials.ranAt.toISOString()}</p>`;
      return `<h1>Home.</h1><p>Tenants registered: ${tenants.length}</p><p>Trials waiting for a place: ${waiting}</p>${erased}<p>Professional enquiries: ${enquiries}</p><ul>${rows}</ul>${renderSupportQueue(requests)}${renderErasuresWaiting(owed)}${renderErasureQueue(erasures)}`;
    },
    actions: {
      ...requests.actions,
      ...tickets.actions,
      ...departures.actions,
      ...trials.actions,
      ...documents.actions,
      ...billing.actions,
      ...safety.actions,
      ...settings.actions,
      // The only thing the queue can do: mark one tenant's open request dealt
      // with. It writes the status and nothing else, and deletes nothing.
      '/support-requests/dealt-with': async (_bound, _identity, form) => {
        await options.db.markSupportRequestDealtWith(form.get('tenant') ?? '');
        return '/';
      },
      // Saves the admin's own theme and returns to the page it was chosen on. The theme is
      // checked by the data layer; the return path is kept only when it is a path on this site.
      [THEME_PATH]: async (_bound, identity, form) => {
        await options.db.setAdminTheme(identity.subject, parseAdminTheme(form.get('theme')));
        return safeReturnPath(form.get('next'));
      },
    },
  });
}
