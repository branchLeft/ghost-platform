/**
 * The one email address Ghost sends member mail *as*, computed once and
 * handed to both `settings.ts` and `environment.ts` so the two can never
 * disagree. See mail.md#sending-address.
 */

import type { TenantUid } from './brand.js';
import type { BulkProvider, MailRoute, MailSpec, SendingIdentitySpec } from './descriptor.js';
import type { ZoneConfig } from './validate.js';

/**
 * The one list of sending targets. The `MailRoute` type in descriptor.ts is each
 * value in it, so a route cannot be in the type and missing from the list, or
 * the other way round.
 */
export const MAIL_ROUTE_VALUES = ['mx1', 'sweego'] as const;

/** Every value `mail.route.primary` may take; anything else is refused by `validate()`. */
export const MAIL_ROUTES: readonly MailRoute[] = MAIL_ROUTE_VALUES;

/** The most a tenant's `mail.route.sweegoAllowance` may be: a sanity ceiling, not a plan size. */
export const MAX_SWEEGO_ALLOWANCE = 100_000_000;

/**
 * Whose bulk account a paying tenant's newsletters go through: `ours` is the platform's bulk path
 * (the host spool and its three `bulkEmail__*` keys); `customer` is an account the site's owner holds,
 * so the platform renders none of those keys and turns on the own-Mailgun switch. See mail.md#bulk-provider.
 */
export const BULK_PROVIDER_VALUES = ['ours', 'customer'] as const;

/**
 * The switch that turns on the module which sends a `customer` site's mail through the
 * customer's own Mailgun. Ghost reads it as `mail:ownMailgun`, so it renders as `mail__ownMailgun`.
 * It is on exactly when the site is enabled and its bulk provider is `customer`. See mail.md#bulk-provider.
 */
export const OWN_MAILGUN_SWITCH = 'mail__ownMailgun';

/** What an absent `mail.bulkProvider` means. */
export const DEFAULT_BULK_PROVIDER: BulkProvider = 'ours';

/** Whether a descriptor's mail turns on the own-Mailgun switch. See OWN_MAILGUN_SWITCH. */
export function ownMailgunOn(mail: Pick<MailSpec, 'enabled' | 'bulkProvider'>): boolean {
  return mail.enabled && bulkProviderOf(mail) === 'customer';
}

/** The bulk provider a descriptor's mail uses: its `bulkProvider`, or `ours` when it carries none. See mail.md#bulk-provider. */
export function bulkProviderOf(mail: Pick<MailSpec, 'bulkProvider'>): BulkProvider {
  return mail.bulkProvider ?? DEFAULT_BULK_PROVIDER;
}

/** What an absent `mail.route` means. */
export const DEFAULT_MAIL_ROUTE: MailRoute = 'mx1';

/** The sending target a descriptor's mail uses: its `route.primary`, or `mx1` when it carries no route. See mail.md#mail-route. */
export function mailRouteOf(mail: Pick<MailSpec, 'route'>): MailRoute {
  return mail.route?.primary ?? DEFAULT_MAIL_ROUTE;
}

/**
 * The fixed local part every paying tenant sends member mail from. Not a
 * descriptor field: a tenant's own sending domain already isolates it
 * (`SendingIdentitySpec`'s own doc comment — only a demo needs a per-slot
 * local part, because every demo shares one domain). An implementation
 * choice, not a design one — "field names and the exact rendered Ghost
 * keys" are the story's own incidental mark.
 */
const TENANT_SENDING_LOCAL_PART = 'hello';

/** The platform's own subdomain that holds every site's sending domain. The bare platform domain is never a sender. */
export const SITE_MAIL_PARENT = 'sites.publicpress.co.uk';

/** The domain half of the sending address: the fixed domain every demo
 * shares, the site's subdomain, or the tenant's own. */
export function sendingDomainOf(
  identity: SendingIdentitySpec,
  zones: Pick<ZoneConfig, 'demoMailDomain'>
): string {
  if (identity.kind === 'demo') return zones.demoMailDomain;
  if (identity.kind === 'site') return `${identity.slug}.${SITE_MAIL_PARENT}`;
  return identity.domain;
}

/**
 * The identity a Ghost authenticates to the host's mail spool as: the spool's
 * "credential domain", on the Mailgun route and as the SMTP username. A demo
 * slot gets its own, `slot-<uid>.<demoMailDomain>`, so one slot's key cannot
 * submit as another; the shared sender domain stays `sendingDomainOf`. A
 * paying tenant's is its own sending domain. See mail.md#credential-domain.
 */
export function credentialDomainOf(
  identity: SendingIdentitySpec,
  zones: Pick<ZoneConfig, 'demoMailDomain'>,
  uid: TenantUid
): string {
  if (identity.kind === 'demo') return `slot-${uid}.${zones.demoMailDomain}`;
  return sendingDomainOf(identity, zones);
}

/** The full address both `settings.ts` and `environment.ts` render — see
 * the module doc comment for why this is the only place that computes it. */
export function renderSendingAddress(
  identity: SendingIdentitySpec,
  zones: Pick<ZoneConfig, 'demoMailDomain'>
): string {
  if (identity.kind === 'site') {
    // The site arm's local part is not chosen yet; refuse to render an address
    // rather than fall through to the tenant's local part.
    throw new Error(
      'a site sending identity has no rendered address until its local part is built'
    );
  }
  const localPart = identity.kind === 'demo' ? identity.localPart : TENANT_SENDING_LOCAL_PART;
  return `${localPart}@${sendingDomainOf(identity, zones)}`;
}

/** The shape a `mail.bulk.credentialRef` must take: a secrets-file key in the bulk-mail family. */
export const BULK_CREDENTIAL_REF_PATTERN = /^GHOST_BULK_[A-Z0-9_]{1,48}$/;

/** The most characters a `mail.bulk.domain` may be. */
export const MAX_BULK_DOMAIN_LENGTH = 253;

/** The characters a `mail.bulk.domain` may use: nothing a URL path or a shell reads specially. */
export const BULK_DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
