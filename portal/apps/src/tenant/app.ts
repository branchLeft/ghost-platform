import type { BlockList } from 'node:net';
import { CALLBACK_PATH, withOptionalIdentity } from 'ghost-platform-identity/dist/index.js';
import type { TokenVerifierOptions } from 'ghost-platform-identity/dist/index.js';
import {
  NotCurrentVersionError,
  TenantDb,
  parseFederationForm,
  type ContentSource,
  type DocumentKind,
  type EdgeTarget,
  type TenantScope,
} from 'ghost-platform-portal-data/tenant';
import { renderDocuments } from '../shell/documentsHtml.js';
import { renderBilling } from '../shell/billingHtml.js';
import { renderHealth } from '../shell/healthHtml.js';
import { CONFIRM_PATH, renderErasure, renderErasureConfirm } from '../shell/erasureHtml.js';
import { escapeHtml, type NavItem } from '../shell/html.js';
import { renderSupportAccess } from '../shell/supportAccessHtml.js';
import { createShell, type Signed } from '../shell/app.js';
import { portalRefusalPage } from '../shell/portalRefusalPage.js';
import { portalRefusalPage as approvedRefusalPage } from '../shell/refusalWords.js';
import { createAdmission } from './admission.js';
import { explainerLinks, guideBody, payingOnlyBody, renderFaqPage } from './explainerPages.js';
import { createDemoRoutes } from './demoScreen.js';
import { federationBody } from './federationSettings.js';
import { moderationBody, saveModeration } from './moderationSettings.js';
import { ITEM_PATH, QUEUE_PATH, itemBody, queueBody } from './moderationQueue.js';
import { createPromotionRoutes } from './promotionRoutes.js';
import { PROFESSIONAL_PATH } from './promotionPages.js';
import type { ProvisioningSettings } from './provisioningSettings.js';
import type { SupportSettings } from './supportMailer.js';
import { createThirdPartyOff, type ThirdPartyOffCopy } from './thirdPartyOff.js';
import { createSiteRoutes } from './site.js';
import { DOMAIN_PATH, renderDomainPage } from './customDomainScreen.js';
import { createSupportRoutes } from './supportRoutes.js';
import { createTicketRecorder } from './ticketRecorder.js';

export interface TenantPortalOptions {
  readonly issuer: string;
  /** The portal's own client id; the console's is never given to this application. */
  readonly clientId: string;
  readonly projectId: string;
  /** The organisation customers sign up into; absent, no customer is admitted by their sign-up. */
  readonly prospectOrgId?: string;
  readonly publicOrigin: string;
  readonly db: TenantDb;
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
  /** Absent, there is no support page, no support action and no navigation entry. */
  readonly support?: SupportSettings;
  /**
   * How to reach the provisioning API. Absent, no screen that calls it is
   * served: no page, no action and no navigation entry.
   */
  readonly provisioning?: ProvisioningSettings;
  /**
   * True only for a ring under inspection, where an unfilled placeholder in the
   * third-party-off copy may be read. Absent or false, a tenant is never shown one:
   * the block and the line are left out.
   */
  readonly allowPlaceholderCopy?: boolean;
  /** The third-party-off copy; absent, the owner's copy in `thirdPartyOff.ts`. */
  readonly thirdPartyOffCopy?: ThirdPartyOffCopy;
  /**
   * The tenant's own Ghost, read when a reviewer opens a held item. Absent, the
   * item screen is not served and the queue lists the held items without links.
   */
  readonly moderationContent?: ContentSource;
  /**
   * Whether the moderation settings, queue, held item and save are served. Absent, they
   * are served as today; the portal's config sets it from `PORTAL_MODERATION_ON`, off by
   * default, where /moderation is the coming-soon page and the others are not found.
   */
  readonly moderationOn?: boolean;
  /** The one subject who may upgrade a trial to Essentials during the alpha; absent, nobody may. */
  readonly alphaOwnerSubject?: string;
  /** The owner's address: a sign-in whose verified address it is may upgrade too. */
  readonly alphaOwnerAddress?: string;
  /**
   * Where the edge answers, shown on the custom-domain page as the second record to add.
   * Absent, the page says the edge record is not set up and makes up no address.
   */
  readonly customDomainEdge?: EdgeTarget;
  /** The build the portal runs from, shown in each signed-in page's footer. */
  readonly version?: string;
}

/**
 * The tenant portal. The tenant comes from the signed-in session's identity
 * and from nothing else (`admission.ts`): it is resolved at sign-in, and again from the
 * same identity at each request, into a bound scope, and the landing page is rendered
 * from that scope with no access to the request. The tenant's kind (a real tenant or a
 * demo slot) comes from the same place, its own register row, and is supplied
 * here from `options.db`, so it is not an option a caller can leave out. This
 * module imports only the tenant entry point of the data layer.
 */
/** The page for a log-in with no site left, with the owner's approved words. */
const mainRefusalPage = portalRefusalPage({ title: 'PublicPress', signOutLabel: 'Log out' });

export function createTenantPortal(options: TenantPortalOptions) {
  const admission = createAdmission(options.db, {
    issuer: options.issuer,
    clientId: options.clientId,
    prospectOrgId: options.prospectOrgId,
    leewaySeconds: 30,
    clock: options.clock,
    fetchKeys: options.fetchKeys,
    fetch: options.fetch,
  });
  // The name and the confirmed address the sign-in gives, asked with the token. They are
  // optional: a sign-in that gives neither still signs the tenant in.
  const verifier = withOptionalIdentity(admission.verifier, {
    issuer: options.issuer,
    fetch: options.fetch,
  });
  const now = (): Date =>
    new Date((options.clock ?? (() => Math.floor(Date.now() / 1000)))() * 1000);
  const recorder = createTicketRecorder(options.provisioning, options.onError);
  const support = createSupportRoutes(
    options.support,
    options.db,
    () => Math.floor(now().getTime() / 1000),
    recorder
  );
  const thirdPartyOff = createThirdPartyOff({
    ...(options.thirdPartyOffCopy === undefined ? {} : { copy: options.thirdPartyOffCopy }),
    allowPlaceholders: options.allowPlaceholderCopy === true,
  });
  const site = createSiteRoutes(options.provisioning, {
    onError: options.onError,
    thirdPartyOff,
    customDomainPath: DOMAIN_PATH,
  });
  const demo = createDemoRoutes(options.provisioning);
  const promotion = createPromotionRoutes(
    options.provisioning,
    options.support,
    options.db,
    () => Math.floor(now().getTime() / 1000),
    options.db,
    thirdPartyOff,
    options.onError,
    recorder,
    options.alphaOwnerSubject,
    options.alphaOwnerAddress
  );
  const content = options.moderationContent;
  const moderationOn = options.moderationOn !== false;
  const moderationItemPages: Readonly<
    Record<
      string,
      (scope: TenantScope, identity: unknown, query: URLSearchParams) => Promise<string>
    >
  > =
    content === undefined || !moderationOn
      ? {}
      : {
          [ITEM_PATH]: async (scope: TenantScope, _identity: unknown, query: URLSearchParams) =>
            itemBody(
              scope,
              (bound) => options.db.ownKind(bound),
              options.db,
              content,
              query.get('id') ?? ''
            ),
        };
  const navTail = [...demo.nav, ...site.nav, ...support.nav, ...promotion.nav];
  // The Professional enquiry is for a trial site only: its page says so to anyone else,
  // so a paying tenant is not offered the menu item that leads there.
  const payingNavTail = navTail.filter((item) => item.href !== PROFESSIONAL_PATH);
  const realNav: readonly NavItem[] = [
    { label: 'Home', href: '/' },
    { label: 'Documents', href: '/documents' },
    { label: 'Moderation', href: '/moderation' },
    { label: 'Fediverse', href: '/federation' },
    { label: 'BILLING_NAV_LABEL', href: '/billing' },
    { label: 'Support access', href: '/site-access' },
    { label: 'Erase your site', href: '/erasure' },
    ...payingNavTail,
  ];
  const trialNav: readonly NavItem[] = [
    { label: 'Home', href: '/' },
    { label: 'Documents', href: '/documents' },
    { label: 'Trial guide', href: '/explainer' },
    { label: 'Support access', href: '/site-access' },
    { label: 'Erase your site', href: '/erasure' },
    ...navTail,
  ];
  return createShell<TenantScope>({
    issuer: options.issuer,
    clientId: options.clientId,
    projectId: options.projectId,
    redirectUri: `${options.publicOrigin}${CALLBACK_PATH}`,
    publicOrigin: options.publicOrigin,
    cookiePrefix: 'portal',
    refusalPage: (code) =>
      code === 'NO_SITE_FOR_LOGIN' || code === 'SIGN_IN_REFUSED'
        // Main's page, with the sign-in refusal and the Log out label, until the owner settles the wording of these two.
        ? mainRefusalPage(code)
        : approvedRefusalPage(code, { kind: 'portal' }),
    unboundCode: 'NO_SITE_FOR_LOGIN',
    verifier,
    secureCookies: options.secureCookies,
    title: 'PublicPress',
    nav: realNav,
    // A trial is offered only what a trial has: no comment checks, held comments
    // or social web, and its own guide in place of the explainer. A kind that
    // cannot be read gets the trial menu, never more than a trial is offered.
    navFor: async (bound) => {
      try {
        return (await options.db.ownKind(bound)) === 'REAL' ? realNav : trialNav;
      } catch {
        return trialNav;
      }
    },
    signOutLabel: 'Log out',
    version: options.version,
    clock: options.clock,
    fetch: options.fetch,
    sessionSeconds: options.sessionSeconds,
    onError: options.onError,
    ...(options.trustedProxies === undefined
      ? {}
      : { clientLimit: { trustedProxies: options.trustedProxies } }),
    bind: admission.bind,
    rebindEachRequest: true,
    // Without this scope the sign-in service gives no address, and no customer is admitted.
    // The profile scope gives the name the acceptance records (the name of the person accepting).
    extraScopes: ['email', 'profile'],
    selectAccount: true,
    landing: async (scope) => {
      const own = await options.db.ownRegistration(scope);
      const id = own ? escapeHtml(own.tenantId) : 'none yet';
      const health = await options.db.ownHealth(scope);
      const pending = await options.db.pendingAcceptances(scope, now());
      const notice =
        pending.length === 0
          ? ''
          : '<p><a href="/documents">There are documents for you to read and accept</a></p>';
      const explainer = explainerLinks(await options.db.ownKind(scope));
      return `<h1>Home.</h1><p>Your site's reference: <code>${id}</code></p>${notice}${explainer}${renderHealth(health)}${support.linkFrom('HOME')}`;
    },
    pages: {
      ...support.pages,
      '/explainer': async (scope) => guideBody(scope, (bound) => options.db.ownKind(bound)),
      '/faq': async (scope) =>
        payingOnlyBody(
          scope,
          (bound) => options.db.ownKind(bound),
          () => renderFaqPage(options.support !== undefined, moderationOn)
        ),
      ...site.pages,
      ...demo.pages,
      ...promotion.pages,
      '/moderation': async (scope) =>
        moderationOn
          ? (await moderationBody(
              scope,
              (bound) => options.db.ownKind(bound),
              (bound) => options.db.moderationSettings(bound)
            )) +
            `<p><a href="${QUEUE_PATH}">MODERATION_QUEUE_LINK</a></p>` +
            support.linkFrom('MODERATION')
          : '<h1>COMING_SOON_LABEL</h1><h2>COMMENT_CHECKS_HEADING</h2><p>COMMENT_CHECKS_BODY</p>',
      ...(moderationOn
        ? {
            [QUEUE_PATH]: async (scope: TenantScope) =>
              queueBody(
                scope,
                (bound) => options.db.ownKind(bound),
                options.db,
                content !== undefined
              ),
          }
        : {}),
      ...moderationItemPages,
      '/federation': async (scope) => federationBody(scope, options.db),
      '/site-access': async (scope) => {
        const [access, request] = await Promise.all([
          options.db.ownSupportAccess(scope, now()),
          options.db.ownSupportRequest(scope),
        ]);
        return renderSupportAccess(access, request);
      },
      '/billing': async (scope) => renderBilling(await options.db.ownBilling(scope)),
      '/erasure': async (scope) => renderErasure(await options.db.ownErasure(scope)),
      [DOMAIN_PATH]: async (scope) =>
        renderDomainPage(await options.db.customDomains(scope), options.customDomainEdge),
      // What the first press opens. Only the button on it records a request.
      [CONFIRM_PATH]: async (scope) => renderErasureConfirm(await options.db.ownErasure(scope)),
      '/documents': async (scope) => {
        const at = now();
        const [documents, pending, accepted, upcoming] = await Promise.all([
          options.db.currentDocuments(scope, at),
          options.db.pendingAcceptances(scope, at),
          options.db.acceptances(scope),
          options.db.upcomingSubprocessors(scope, at),
        ]);
        return (
          renderDocuments(
            documents,
            new Set(pending.map((d) => `${d.kind}:${d.version}`)),
            accepted,
            upcoming,
            support.objectPath
          ) + support.linkFrom('DOCUMENTS')
        );
      },
    },
    actions: {
      ...support.actions,
      ...promotion.actions,
      ...(moderationOn
        ? {
            '/moderation/save': async (
              scope: TenantScope,
              identity: Signed,
              form: URLSearchParams
            ) => {
              await saveModeration({
                scope,
                kindOf: (bound) => options.db.ownKind(bound),
                store: options.db,
                updatedBy: identity.subject,
                form,
                now: now(),
              });
              return '/moderation';
            },
          }
        : {}),
      // The switch the page posts. The tenant is the session's; the store reads
      // the tenant's own kind in the same transaction and refuses a demo slot.
      '/federation/save': async (scope, identity, form) => {
        await options.db.saveFederation(
          scope,
          { enabled: parseFederationForm(form), updatedBy: identity.subject },
          now()
        );
        return '/federation';
      },
      // The only thing the page can do: file the signed-in tenant's request.
      // It reads no field of the form, so nothing the visitor sends reaches it.
      '/site-access/request': async (scope) => {
        await options.db.requestSupportAccess(scope);
        return '/site-access';
      },
      // The tenant's own request to erase its whole site. It reads no field of
      // the form, so nothing the visitor sends reaches it, and it destroys
      // nothing: it records the request, and the page keeps saying nothing has
      // been erased until the owner records the key as destroyed.
      '/erasure/request': async (scope) => {
        await options.db.requestOwnErasure(scope);
        return '/erasure';
      },
      '/documents/accept': async (scope, identity, form) => {
        const kind = form.get('kind') ?? '';
        const version = Number(form.get('version'));
        try {
          await options.db.acceptDocument(
            scope,
            {
              kind: kind as DocumentKind,
              version,
              acceptedBy: identity.subject,
              // The name and address come from the verified sign-in, never from the form.
              acceptedName: identity.name ?? null,
              acceptedAddress: identity.address ?? null,
            },
            now()
          );
        } catch (error) {
          // The version in force has moved on since the page was shown: send the
          // tenant back to read the current one. Any other failure still refuses.
          if (!(error instanceof NotCurrentVersionError)) throw error;
        }
        return '/documents';
      },
    },
  });
}
