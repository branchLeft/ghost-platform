import { sql } from 'drizzle-orm';
import {
  AnyPgColumn,
  boolean,
  check,
  date,
  integer,
  jsonb,
  pgPolicy,
  pgRole,
  pgSchema,
  primaryKey,
  foreignKey,
  index,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { SUPPORT_ACCESS_STATES, SUPPORT_LANES, SUPPORT_REQUEST_STATUSES } from './supportAccess.js';
import { ERASURE_STATUSES } from './tenantErasure.js';
import { TENANT_KINDS } from './tenantKind.js';
import { BILLING_REFERENCE_PATTERN, CARD_NUMBER_LIKE_PATTERN, PAYMENT_STATES } from './billing.js';
import { BYLINE_MAX, PUBLICATION_NAME_MAX, SITE_WORDS_PATTERN, TAGLINE_MAX } from './siteWords.js';
import { TENANT_NAME_PATTERN } from './tenantName.js';
import { ACCEPTED_IDENTITY_MAX_CHARS } from './acceptedIdentity.js';
import {
  APP_HOST_PORT_MAX,
  APP_HOST_PORT_MIN,
  APP_HOST_UID_MAX,
  APP_HOST_UID_MIN,
  IMAGE_DIGEST_PATTERN,
  MEDIA_MODES,
  OPAQUE_NAME_PATTERN,
} from './provisioningFacts.js';
import { ALL_APPROVAL_SCOPES, ONBOARDING_APPROVAL_SCOPES } from './approvals.js';
import {
  CHANGED_BY_MAX,
  DKIM_SELECTOR_PATTERN,
  HISTORY_FIELDS,
  PLACEMENT_HOST_PATTERN,
  PLACEMENT_RINGS,
  TENANT_TIERS,
} from './tenantSettings.js';
import { CUSTOM_DOMAIN_FQDN_PATTERN, VERIFICATION_TOKEN_PATTERN } from './customDomain.js';
import {
  DEMO_STATES,
  LABEL_PATTERN,
  LEASE_DAYS,
  NEXT_STATES,
  STATES_BEFORE_LEASE,
  STATES_WITH_LEASE,
} from './demoStates.js';
import { EVALUATING_MAX, MISSING_MAX } from './demoExtension.js';
import {
  ADDRESS_MAX,
  ADDRESS_PATTERN,
  COLOUR_PATTERN,
  DESCRIPTION_MAX,
  IMPORT_SOURCE_MAX,
  OUTLET_TYPE_OTHER_MAX,
  LOGO_HASH_PATTERN,
  NAME_MAX,
  SLUG_PATTERN,
  SUBJECT_MAX,
  WORDING_MAX,
} from './demoRequest.js';

/**
 * Both roles are created by provisioning, never by a migration, so they are
 * declared here as existing: the policies below name them and nothing more.
 */
export const portalTenant = pgRole('portal_tenant').existing();
export const portalOwner = pgRole('portal_owner').existing();
/** The provisioning controller's read-only role; created by provisioning like the others. */
export const portalController = pgRole('portal_controller').existing();
/** The provisioning documents gate's read-only role; created by provisioning like the others. */
export const portalDocumentsReader = pgRole('portal_documents_reader').existing();

export const portal = pgSchema('portal');

const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');

/**
 * The tenant register: the platform's tenant id against its Zitadel
 * organisation id and its kind (a real tenant or a demo slot). A tenant reads
 * its own row and holds no write privilege on it, so it cannot change its own
 * kind; the owner role bypasses row security by attribute. The kind has no
 * default: a row that names none is refused, never guessed. A real tenant's
 * sign-up name is held here, unique, and nowhere in any repository. The
 * policies are explained in the package README.
 */
export const tenantRegister = portal
  .table(
    'tenant_register',
    {
      tenantId: uuid('tenant_id').primaryKey(),
      // Not unique: many tenant rows may share one account, and the account holds
      // the identity organisation's uniqueness.
      zitadelOrgId: text('zitadel_org_id').notNull(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      kind: text('kind').notNull(),
      tenantName: text('tenant_name'),
      // The customer account this tenant belongs to. Every tenant has one; the
      // account row is the only place its identity organisation is named.
      accountId: uuid('account_id')
        .notNull()
        .references((): AnyPgColumn => account.accountId),
      // The tenant's ActivityPub federation switch. Off by default and for every
      // row that existed before this column; the who and when are the last change.
      federationEnabled: boolean('federation_enabled').notNull().default(false),
      federationUpdatedBy: text('federation_updated_by'),
      federationUpdatedAt: timestamp('federation_updated_at', { withTimezone: true }),
      // Settings the owner sets. Unset (null) until set; the tenant role holds
      // no write privilege on any of them.
      tier: text('tier'),
      limitStorageMb: integer('limit_storage_mb'),
      limitMonthlyMail: integer('limit_monthly_mail'),
      limitMemoryMb: integer('limit_memory_mb'),
      mailDomain: text('mail_domain'),
      // The promotion this tenant came from (migration 0032); null for every other tenant.
      promotionId: uuid('promotion_id'),
      // The demo this tenant's sign-up came from (migration 0032); null when it had none.
      demoId: uuid('demo_id').references(() => demoRequest.demoId),
      mailDkimSelector: text('mail_dkim_selector'),
      // Placement: the ring, and the host and slot the tenant runs in.
      ring: text('ring'),
      host: text('host'),
      slot: integer('slot'),
      // What the provisioning controller plans an onboarding from
      // (`provisioningFacts.ts`). Unset (null) until the owner sets them, and
      // the tenant role holds no write privilege on any of them. The three
      // switches carry the controller's own defaults.
      appHostPort: integer('app_host_port'),
      appHostUid: integer('app_host_uid'),
      stateFolder: text('state_folder'),
      mediaFolder: text('media_folder'),
      mediaBucket: text('media_bucket'),
      imageDigest: text('image_digest'),
      mailEnabled: boolean('mail_enabled').notNull().default(true),
      backupsEnabled: boolean('backups_enabled').notNull().default(true),
      mediaMode: text('media_mode').notNull().default('gateway'),
      // The customer's own words for their site, from the sign-up (`siteWords.ts`): its
      // title, and a tagline they may leave out. Null for a tenant made without them.
      publicationName: text('publication_name'),
      tagline: text('tagline'),
      // The byline on the holder's posts before they change their name (`siteWords.ts`). Null when none was given.
      byline: text('byline'),
    },
    (table) => [
      check(
        'tenant_register_kind_known',
        sql`${table.kind} IN (${sql.raw(sqlList(TENANT_KINDS))})`
      ),
      // A demo slot can never have federation on, whatever a statement says.
      check(
        'tenant_register_federation_demo_off',
        sql`NOT (${table.federationEnabled} AND ${table.kind} = 'DEMO')`
      ),
      check(
        'tenant_register_tier_known',
        sql`${table.tier} IN (${sql.raw(sqlList(TENANT_TIERS))})`
      ),
      // A demo slot is not a paying tenant: it has no tier.
      check(
        'tenant_register_tier_not_demo',
        sql`NOT (${table.tier} IS NOT NULL AND ${table.kind} = 'DEMO')`
      ),
      check('tenant_register_limit_storage_positive', sql`${table.limitStorageMb} > 0`),
      check('tenant_register_limit_mail_not_negative', sql`${table.limitMonthlyMail} >= 0`),
      check('tenant_register_limit_memory_positive', sql`${table.limitMemoryMb} > 0`),
      // The sending domain and its DKIM selector go together or not at all.
      check(
        'tenant_register_mail_identity_shape',
        sql`(${table.mailDomain} IS NULL) = (${table.mailDkimSelector} IS NULL) AND ${table.mailDomain} ~ ${sql.raw(`'${CUSTOM_DOMAIN_FQDN_PATTERN}'`)} AND ${table.mailDkimSelector} ~ ${sql.raw(`'${DKIM_SELECTOR_PATTERN}'`)}`
      ),
      check(
        'tenant_register_ring_known',
        sql`${table.ring} IN (${sql.raw(sqlList(PLACEMENT_RINGS))})`
      ),
      // A host and a slot on it go together or not at all, and no two tenants share one.
      check(
        'tenant_register_placement_shape',
        sql`(${table.host} IS NULL) = (${table.slot} IS NULL) AND ${table.host} ~ ${sql.raw(`'${PLACEMENT_HOST_PATTERN}'`)} AND ${table.slot} >= 0`
      ),
      unique('tenant_register_host_slot_unique').on(table.host, table.slot),
      check(
        'tenant_register_app_host_port_range',
        sql`${table.appHostPort} BETWEEN ${sql.raw(String(APP_HOST_PORT_MIN))} AND ${sql.raw(String(APP_HOST_PORT_MAX))}`
      ),
      check(
        'tenant_register_app_host_uid_range',
        sql`${table.appHostUid} BETWEEN ${sql.raw(String(APP_HOST_UID_MIN))} AND ${sql.raw(String(APP_HOST_UID_MAX))}`
      ),
      check(
        'tenant_register_state_folder_shape',
        sql`${table.stateFolder} ~ ${sql.raw(`'${OPAQUE_NAME_PATTERN}'`)}`
      ),
      check(
        'tenant_register_media_folder_shape',
        sql`${table.mediaFolder} ~ ${sql.raw(`'${OPAQUE_NAME_PATTERN}'`)}`
      ),
      check(
        'tenant_register_media_bucket_shape',
        sql`${table.mediaBucket} ~ ${sql.raw(`'${OPAQUE_NAME_PATTERN}'`)}`
      ),
      check(
        'tenant_register_image_digest_shape',
        sql`${table.imageDigest} ~ ${sql.raw(`'${IMAGE_DIGEST_PATTERN}'`)}`
      ),
      check(
        'tenant_register_media_mode_known',
        sql`${table.mediaMode} IN (${sql.raw(sqlList(MEDIA_MODES))})`
      ),
      // A state prefix is random, so it can be neither the tenant's id nor the media folder.
      check(
        'tenant_register_state_folder_not_derived',
        sql`lower(${table.stateFolder}) <> lower(${table.tenantId}::text) AND lower(${table.stateFolder}) <> lower(${table.mediaFolder})`
      ),
      // Assigned once to one tenant, and never reissued to another.
      unique('tenant_register_state_folder_unique').on(table.stateFolder),
      unique('tenant_register_media_folder_unique').on(table.mediaFolder),
      // One port and one uid per slot's host.
      unique('tenant_register_host_port_unique').on(table.host, table.appHostPort),
      unique('tenant_register_host_uid_unique').on(table.host, table.appHostUid),
      // The name a customer signed up under, in its stored (normalised) form.
      // Null for a demo slot. Unique, so a second sign-up under a taken name is
      // refused by the table even to a statement that skips the code.
      unique('tenant_register_tenant_name_unique').on(table.tenantName),
      check(
        'tenant_register_tenant_name_shape',
        sql`${table.tenantName} ~ ${sql.raw(`'${TENANT_NAME_PATTERN}'`)}`
      ),
      check(
        'tenant_register_publication_name_shape',
        sql`char_length(${table.publicationName}) <= ${sql.raw(String(PUBLICATION_NAME_MAX))} AND ${table.publicationName} ~ ${sql.raw(`'${SITE_WORDS_PATTERN}'`)}`
      ),
      check(
        'tenant_register_tagline_shape',
        sql`char_length(${table.tagline}) <= ${sql.raw(String(TAGLINE_MAX))} AND ${table.tagline} ~ ${sql.raw(`'${SITE_WORDS_PATTERN}'`)}`
      ),
      check(
        'tenant_register_byline_shape',
        sql`char_length(${table.byline}) <= ${sql.raw(String(BYLINE_MAX))} AND ${table.byline} ~ ${sql.raw(`'${SITE_WORDS_PATTERN}'`)}`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      // An organisation reads every tenant of the account it names.
      pgPolicy('organisation_lookup', {
        as: 'permissive',
        for: 'select',
        to: portalTenant,
        using: sql`${table.accountId} = portal.organisation_account_id()`,
      }),
      // The provisioning controller reads every tenant's row, and nothing else.
      pgPolicy('controller_read', {
        as: 'permissive',
        for: 'select',
        to: portalController,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * A customer account: the one identity-provider organisation a customer logs
 * in with, held once, and the tenants that belong to it. Each existing tenant
 * was backfilled into an account of its own. A tenant reads only its own
 * account, through its own register row; the owner role bypasses row security
 * by attribute, and nothing a tenant does can write an account.
 */
export const account = portal
  .table(
    'account',
    {
      accountId: uuid('account_id').primaryKey().defaultRandom(),
      identityOrgId: text('identity_org_id').notNull().unique(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      // What ties a sign-up to the identity that made it: the SHA-256 of the sign-in
      // subject, lower-case hex, the same digest the `pending:` placeholder carries.
      // Unique, so each identity holds one open sign-up. Null for an account no sign-up
      // made, and null again once the tenant's erasure reaches key_destroyed.
      signupKey: text('signup_key'),
    },
    (table) => [
      unique('account_signup_key_unique').on(table.signupKey),
      check('account_signup_key_shape', sql`${table.signupKey} ~ '^[0-9a-f]{64}$'`),
      pgPolicy('tenant_account', {
        as: 'permissive',
        for: 'select',
        to: portalTenant,
        using: sql`${table.accountId} = (SELECT ${tenantRegister.accountId} FROM ${tenantRegister} WHERE ${tenantRegister.tenantId} = public.bound_tenant())`,
      }),
    ]
  )
  .enableRLS();

/**
 * The append-only history of every change to a tenant's settings or placement:
 * one row per field changed, with its old and new value as text, the
 * database-clock time, who the caller said made it and the database login it
 * came through. The rows are written by a trigger on the register in the same
 * transaction as the change (migration 0022), never by application code, so no
 * write path can skip one. Nobody but the table's owner can write here: the
 * tenant role holds no privilege on it at all, and the owner role may read
 * (the console's history of one tenant) and nothing else. The first rows of an
 * existing tenant are its state when this table was added. The one exception
 * to the append-only rule is the erasure step's function, which nulls a tenant's
 * identifying values once its erasure reaches key_destroyed (migration 0025); the
 * owner role may call it and nothing else may.
 */
export const tenantHistory = portal
  .table(
    'tenant_history',
    {
      historyId: uuid('history_id').primaryKey().defaultRandom(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      field: text('field').notNull(),
      oldValue: text('old_value'),
      newValue: text('new_value'),
      changedAt: timestamp('changed_at', { withTimezone: true })
        .notNull()
        .default(sql`clock_timestamp()`),
      changedBy: text('changed_by'),
      changedByLogin: text('changed_by_login').notNull(),
      // Set by the erasure step (migration 0025) when it nulls a row's identifying
      // values. Only an erased row may hold equal values, both null, so the value
      // check still refuses every other row that records nothing.
      valuesErased: boolean('values_erased').notNull().default(false),
    },
    (table) => [
      check(
        'tenant_history_field_known',
        sql`${table.field} IN (${sql.raw(sqlList(HISTORY_FIELDS))})`
      ),
      check(
        'tenant_history_changed_by_length',
        sql`length(${table.changedBy}) BETWEEN 1 AND ${sql.raw(String(CHANGED_BY_MAX))}`
      ),
      check(
        'tenant_history_value_changed',
        sql`(${table.oldValue} IS DISTINCT FROM ${table.newValue}) OR ${table.valuesErased}`
      ),
      index('tenant_history_tenant_time').on(table.tenantId, table.changedAt),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * The owner's approvals: one row per decision the owner made in the console,
 * the only trigger the provisioning controller acts on. Append-only. The
 * console's owner role inserts (the approval the provisioning API returned,
 * under the API's own id, so a retried click records it once) and reads; the
 * controller role reads; nobody else holds anything. No role holds UPDATE or
 * DELETE, and a trigger refuses both, and TRUNCATE, even to the table's owner
 * (migration 0024), so a recorded approval can be neither changed nor taken back.
 * A departure's approval has the one scope `departure`, and an onboarding
 * approval never carries it.
 */
export const approval = portal
  .table(
    'approval',
    {
      approvalId: uuid('approval_id').primaryKey(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
      scopes: text('scopes').array().notNull(),
      recordedAt: timestamp('recorded_at', { withTimezone: true })
        .notNull()
        .default(sql`clock_timestamp()`),
      recordedByLogin: text('recorded_by_login')
        .notNull()
        .default(sql`session_user`),
    },
    (table) => [
      check(
        'approval_scopes_shape',
        sql`cardinality(${table.scopes}) BETWEEN 1 AND ${sql.raw(String(ONBOARDING_APPROVAL_SCOPES.length))} AND ${table.scopes} <@ ARRAY[${sql.raw(sqlList(ALL_APPROVAL_SCOPES))}]::text[] AND NOT (${table.scopes} @> ARRAY['departure']::text[] AND cardinality(${table.scopes}) > 1)`
      ),
      index('approval_tenant_time').on(table.tenantId, table.approvedAt),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      pgPolicy('controller_read', {
        as: 'permissive',
        for: 'select',
        to: portalController,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/** The states a tenant's health reading can be in. */
export const HEALTH_STATES = ['healthy', 'unhealthy', 'unknown'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/**
 * The latest health and version reading for each tenant, written by the owner
 * role's ingestion and read by the tenant (its own row only) and the owner
 * console (every row). `version_match` is the sidecar's own comparison of the
 * reported version against the descriptor's intended one; null means it could
 * not be made. `mismatch_since` dates the first reading of a continuing
 * mismatch.
 */
export const healthReading = portal
  .table(
    'health_reading',
    {
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenantRegister.tenantId),
      health: text('health').notNull(),
      reportedVersion: text('reported_version'),
      versionMatch: boolean('version_match'),
      mismatchSince: timestamp('mismatch_since', { withTimezone: true }),
      observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      check(
        'health_reading_health_known',
        sql`${table.health} IN ('healthy', 'unhealthy', 'unknown')`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * The latest support-access reading for each tenant: whether the support
 * account on the tenant's own host is open, closed or unknown, with the clock
 * of the grant when one is open. It carries no reason, no reference and no
 * identity. Written by the owner role's collector and read by the tenant (its
 * own row only) and the owner console. The tenant role holds `SELECT` alone,
 * so the page can show access but nothing in the portal can open or close it.
 */
export const supportAccessReading = portal
  .table(
    'support_access_reading',
    {
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenantRegister.tenantId),
      state: text('state').notNull(),
      lane: text('lane'),
      grantedAt: timestamp('granted_at', { withTimezone: true }),
      deadlineAt: timestamp('deadline_at', { withTimezone: true }),
      observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      check(
        'support_access_reading_state_known',
        sql`${table.state} IN (${sql.raw(sqlList(SUPPORT_ACCESS_STATES))})`
      ),
      check(
        'support_access_reading_lane_known',
        sql`${table.lane} IN (${sql.raw(sqlList(SUPPORT_LANES))})`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * A paying tenant's billing record: an opaque reference into the owner's
 * invoicing tool and a payment state (`unpaid`, `paid`, `overdue`), one row per
 * tenant. Nothing else about payment is held: no card or bank detail, no name
 * or address, no provider key, and no column that holds free text. The
 * reference is checked for shape, and one that reads as a card number is
 * refused (`billing.ts`). The state has no default: a row that names none is
 * refused, never guessed. `state_changed_at` is the database's clock and moves
 * only when the state does. The owner role writes; the tenant role reads its
 * own row and holds no write privilege, so it cannot mark itself paid.
 */
export const tenantBilling = portal
  .table(
    'tenant_billing',
    {
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenantRegister.tenantId),
      billingReference: text('billing_reference'),
      paymentState: text('payment_state').notNull(),
      stateChangedAt: timestamp('state_changed_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      check(
        'tenant_billing_payment_state_known',
        sql`${table.paymentState} IN (${sql.raw(sqlList(PAYMENT_STATES))})`
      ),
      check(
        'tenant_billing_reference_shape',
        sql`${table.billingReference} ~ ${sql.raw(`'${BILLING_REFERENCE_PATTERN}'`)}`
      ),
      check(
        'tenant_billing_reference_not_card_like',
        sql`${table.billingReference} !~ ${sql.raw(`'${CARD_NUMBER_LIKE_PATTERN}'`)}`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * A tenant's request for support access, holding the tenant, the database-clock
 * time, a status (`open`, then `dealt_with`) and no text. A tenant has at most
 * one open request (a partial unique index) and any number dealt with, kept as
 * history. The tenant role may insert its own open row and read its rows; only
 * the owner role updates the status, and no role deletes a row. A request opens nothing: access
 * is opened and closed on the tenant's host by the owner, and the portal holds
 * no way to do either.
 */
export const supportAccessRequest = portal
  .table(
    'support_access_request',
    {
      requestId: uuid('request_id').primaryKey().defaultRandom(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
      status: text('status').notNull().default('open'),
    },
    (table) => [
      // One open request per tenant; any number dealt with stay as history.
      uniqueIndex('support_access_request_one_open')
        .on(table.tenantId)
        .where(sql`${table.status} = 'open'`),
      check(
        'support_access_request_status_known',
        sql`${table.status} IN (${sql.raw(sqlList(SUPPORT_REQUEST_STATUSES))})`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      // A tenant files an open request and nothing else; the owner console
      // alone moves one to dealt_with.
      pgPolicy('tenant_insert_open', {
        as: 'restrictive',
        for: 'insert',
        to: portalTenant,
        withCheck: sql`${table.status} = 'open'`,
      }),
    ]
  )
  .enableRLS();

/**
 * One row per Professional enquiry the tenant portal has sent: the tenant and
 * the database-clock time, and nothing else. It holds no contact and no text:
 * the email is the enquiry, and this row is only the count the owner console
 * shows. The tenant role may insert its own row; the owner role reads the
 * count. No role updates or deletes a row.
 */
export const professionalEnquiry = portal
  .table(
    'professional_enquiry',
    {
      enquiryId: uuid('enquiry_id').primaryKey().defaultRandom(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * A tenant's own request to erase its whole site: one row per tenant for all
 * time, with the database-clock time of the request, a status (`requested`,
 * then `key_destroyed`) and the database-clock time at which the owner role
 * recorded that the tenant's backup key was destroyed. No text. The tenant role
 * may insert its own `requested` row and read it; only the owner role updates
 * it, and no role deletes it. A row opens nothing and destroys nothing: the key
 * is destroyed on the control host, and the row says so only once the owner
 * role has been given that command's green proof. The check ties the two
 * columns together, so a `key_destroyed` row always carries its moment and a
 * `requested` row never does.
 */
export const tenantErasureRequest = portal
  .table(
    'tenant_erasure_request',
    {
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenantRegister.tenantId),
      requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
      status: text('status').notNull().default('requested'),
      keyDestroyedAt: timestamp('key_destroyed_at', { withTimezone: true }),
    },
    (table) => [
      check(
        'tenant_erasure_request_status_known',
        sql`${table.status} IN (${sql.raw(sqlList(ERASURE_STATUSES))})`
      ),
      check(
        'tenant_erasure_request_destroyed_moment',
        sql`(${table.status} = 'requested' AND ${table.keyDestroyedAt} IS NULL) OR (${table.status} = 'key_destroyed' AND ${table.keyDestroyedAt} IS NOT NULL)`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      // A tenant files a request and nothing more: it cannot file one that
      // already says the key is destroyed.
      pgPolicy('tenant_insert_requested', {
        as: 'restrictive',
        for: 'insert',
        to: portalTenant,
        withCheck: sql`${table.status} = 'requested' AND ${table.keyDestroyedAt} IS NULL`,
      }),
    ]
  )
  .enableRLS();

/** The kinds of versioned document the portal serves. */
export const DOCUMENT_KINDS = ['terms', 'usage', 'subprocessors'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** The kinds a tenant accepts; the sub-processor list is notified, not accepted. */
export const ACCEPTABLE_KINDS = ['terms', 'usage'] as const;
export type AcceptableKind = (typeof ACCEPTABLE_KINDS)[number];

/**
 * The notice, in days, before a new sub-processor list version goes live:
 * owner ruling, 2026-10-08. The table refuses any list version with less.
 */
export const SUBPROCESSOR_NOTICE_DAYS = 30;

/** One entry of a sub-processor list version; the text is placeholder until the owner supplies it. */
export interface SubprocessorEntry {
  name: string;
  purpose: string;
}

/**
 * The portal's versioned documents: one immutable row per published version,
 * shared by every tenant (no tenant column). A version is current once
 * `effective_at` has passed. For the sub-processor list the table refuses an
 * effective date earlier than `published_at` plus the notice, and
 * `published_at` is the database's own clock, so no entry goes live inside its
 * notice. It holds no tenant's data, so it has no row policy: see the README.
 */
export const documentVersion = portal.table(
  'document_version',
  {
    kind: text('kind').notNull(),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    entries: jsonb('entries')
      .$type<SubprocessorEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    noticeDays: integer('notice_days').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.version] }),
    check('document_version_kind_known', sql`${table.kind} IN ('terms', 'usage', 'subprocessors')`),
    check('document_version_version_positive', sql`${table.version} >= 1`),
    check('document_version_notice_not_negative', sql`${table.noticeDays} >= 0`),
    check(
      'document_version_notice_elapsed',
      sql`${table.kind} <> 'subprocessors' OR ${table.effectiveAt} >= ${table.publishedAt} + make_interval(hours => ${table.noticeDays} * 24)`
    ),
    check(
      'document_version_subprocessors_noticed',
      sql`${table.kind} <> 'subprocessors' OR ${table.noticeDays} >= ${sql.raw(String(SUBPROCESSOR_NOTICE_DAYS))}`
    ),
  ]
);

/**
 * Which tenant accepted which version of which document, who for, and when.
 * Insert-only and tenant-isolated like every tenant table; it points at an
 * immutable version row, so a later document change cannot alter it.
 */
export const documentAcceptance = portal
  .table(
    'document_acceptance',
    {
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      kind: text('kind').notNull(),
      version: integer('version').notNull(),
      acceptedBy: text('accepted_by').notNull(),
      acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull(),
      // The name and the address the sign-in service gave the person when they accepted;
      // null when the sign-in gave none. Written once with the row, never changed by a tenant.
      acceptedName: text('accepted_name'),
      acceptedAddress: text('accepted_address'),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.kind, table.version] }),
      foreignKey({
        columns: [table.kind, table.version],
        foreignColumns: [documentVersion.kind, documentVersion.version],
      }),
      check('document_acceptance_kind_acceptable', sql`${table.kind} IN ('terms', 'usage')`),
      check(
        'document_acceptance_accepted_name_shape',
        sql`${table.acceptedName} IS NULL OR (char_length(${table.acceptedName}) BETWEEN 1 AND ${sql.raw(String(ACCEPTED_IDENTITY_MAX_CHARS))} AND ${table.acceptedName} !~ '[[:cntrl:]]')`
      ),
      check(
        'document_acceptance_accepted_address_shape',
        sql`${table.acceptedAddress} IS NULL OR (char_length(${table.acceptedAddress}) BETWEEN 1 AND ${sql.raw(String(ACCEPTED_IDENTITY_MAX_CHARS))} AND ${table.acceptedAddress} !~ '[[:cntrl:]]')`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      // The provisioning documents gate reads which versions each tenant has
      // accepted, across tenants, through three columns (never who accepted).
      pgPolicy('documents_reader_read', {
        as: 'permissive',
        for: 'select',
        to: portalDocumentsReader,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * The comment checks a tenant may configure, and the sensitivities each takes.
 * Nothing outside this list can be stored: the table below refuses any other
 * check, so a mandatory or absolute check is not a row this table can hold.
 */
export const COMMENT_CHECKS = [
  'harassment',
  'spam',
  'sexual_content',
  'self_harm',
  'off_topic',
] as const;
export type CommentCheck = (typeof COMMENT_CHECKS)[number];

export const SENSITIVITIES = ['low', 'medium', 'high'] as const;
export type Sensitivity = (typeof SENSITIVITIES)[number];

/**
 * A tenant's choice for one comment check: on or off, and how sensitive. One
 * row per tenant and check, replaced in place, with who changed it and when.
 * A tenant has a row only for a check it has saved; the page shows a
 * placeholder default for the rest. Isolated like every tenant table, and the
 * closed list of checks is a database constraint as well as a code rule.
 */
export const moderationSetting = portal
  .table(
    'moderation_setting',
    {
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      checkId: text('check_id').notNull(),
      enabled: boolean('enabled').notNull(),
      sensitivity: text('sensitivity').notNull(),
      updatedBy: text('updated_by').notNull(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.checkId] }),
      check(
        'moderation_setting_check_configurable',
        sql`${table.checkId} IN (${sql.raw(sqlList(COMMENT_CHECKS))})`
      ),
      check(
        'moderation_setting_sensitivity_known',
        sql`${table.sensitivity} IN (${sql.raw(sqlList(SENSITIVITIES))})`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

const FQDN_SHAPE = sql.raw(`'${CUSTOM_DOMAIN_FQDN_PATTERN}'`);

/**
 * A domain a real tenant has asked to connect, not yet proven: one row per
 * tenant and domain, holding the one-time token its verification record must
 * carry. Nothing here is served. A request is not unique across tenants, so an
 * unproven request never blocks the domain's real owner. Isolated like every
 * tenant table; the row goes when the domain is connected or removed.
 */
export const customDomainRequest = portal
  .table(
    'custom_domain_request',
    {
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      fqdn: text('fqdn').notNull(),
      verificationToken: text('verification_token').notNull(),
      requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.fqdn] }),
      check(
        'custom_domain_request_fqdn_shape',
        sql`${table.fqdn} ~ ${FQDN_SHAPE} AND length(${table.fqdn}) <= 253`
      ),
      check(
        'custom_domain_request_token_shape',
        sql`${table.verificationToken} ~ ${sql.raw(`'${VERIFICATION_TOKEN_PATTERN}'`)}`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/**
 * A domain that was checked (it pointed at the edge and carried its record) and
 * connected: the only rows the edge may serve. The domain is the key, so it is
 * connected to one tenant at a time, and a second tenant's connection is
 * refused by the table even to a statement that skips the code. Isolated like
 * every tenant table; deleting the row is how a tenant disconnects the domain.
 */
export const connectedDomain = portal
  .table(
    'connected_domain',
    {
      fqdn: text('fqdn').primaryKey(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      connectedAt: timestamp('connected_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      check(
        'connected_domain_fqdn_shape',
        sql`${table.fqdn} ~ ${FQDN_SHAPE} AND length(${table.fqdn}) <= 253`
      ),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      // The controller reads the names a tenant's site is served under.
      pgPolicy('controller_read', {
        as: 'permissive',
        for: 'select',
        to: portalController,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/** The role that writes the hostname register and the demo's state events; declared as existing like the others. */
export const portalProvisioner = pgRole('portal_provisioner').existing();

const TRANSITION_ALLOWED = DEMO_STATES.filter((from) => NEXT_STATES[from].length > 0)
  .map((from) => `(from_state = '${from}' AND to_state IN (${sqlList(NEXT_STATES[from])}))`)
  .join(' OR ');

/**
 * One row per transition of a demo, appended and never changed: the demo's
 * state history and the only place its state is held. The current state and
 * the term in force are the latest row's. The database refuses a pair that is
 * not an allowed transition (check), a row that does not continue the demo's
 * real previous row (foreign key on the previous sequence and state) and two
 * rows for one position (primary key). The term (`lease_*`) belongs to rows
 * from PROVISIONING on; on that row it is seven days and starts at the row's
 * own database-clock time. No person is recorded.
 */
export const demoStateEvent = portal.table(
  'demo_state_event',
  {
    demoId: uuid('demo_id').notNull(),
    sequence: integer('sequence').notNull(),
    previousSequence: integer('previous_sequence'),
    fromState: text('from_state'),
    toState: text('to_state').notNull(),
    leaseIssuedAt: timestamp('lease_issued_at', { withTimezone: true }),
    leaseEndsAt: timestamp('lease_ends_at', { withTimezone: true }),
    extensionDays: integer('extension_days').notNull().default(0),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.demoId, table.sequence] }),
    unique('demo_state_event_demo_sequence_state_unique').on(
      table.demoId,
      table.sequence,
      table.toState
    ),
    foreignKey({
      name: 'demo_state_event_continues_previous_fk',
      columns: [table.demoId, table.previousSequence, table.fromState],
      foreignColumns: [table.demoId, table.sequence, table.toState],
    }),
    check(
      'demo_state_event_transition_allowed',
      sql`(${table.fromState} IS NULL AND ${table.sequence} = 1 AND ${table.toState} = 'VERIFIED') OR (${table.fromState} IS NOT NULL AND (${sql.raw(TRANSITION_ALLOWED)}))`
    ),
    check(
      'demo_state_event_sequence_chain',
      sql`${table.sequence} >= 1 AND (${table.sequence} = 1) = (${table.previousSequence} IS NULL) AND (${table.previousSequence} IS NULL) = (${table.fromState} IS NULL) AND (${table.previousSequence} IS NULL OR ${table.previousSequence} = ${table.sequence} - 1)`
    ),
    check(
      'demo_state_event_lease_complete',
      sql`(${table.leaseIssuedAt} IS NULL) = (${table.leaseEndsAt} IS NULL)`
    ),
    check('demo_state_event_lease_finite', sql`${table.leaseEndsAt} > ${table.leaseIssuedAt}`),
    check(
      'demo_state_event_lease_by_state',
      sql`(${table.toState} IN (${sql.raw(sqlList(STATES_BEFORE_LEASE))}) AND ${table.leaseEndsAt} IS NULL) OR (${table.toState} IN (${sql.raw(sqlList(STATES_WITH_LEASE))}) AND ${table.leaseEndsAt} IS NOT NULL) OR ${table.toState} IN ('FAILED', 'KILLED', 'FROZEN')`
    ),
    check(
      'demo_state_event_term_set',
      sql`${table.toState} <> 'PROVISIONING' OR (${table.leaseIssuedAt} = ${table.recordedAt} AND ${table.leaseEndsAt} = ${table.leaseIssuedAt} + make_interval(hours => ${sql.raw(String(LEASE_DAYS * 24))}))`
    ),
    check(
      'demo_state_event_extension_only_extended',
      sql`${table.extensionDays} >= 0 AND (${table.extensionDays} = 0 OR ${table.toState} = 'EXTENDED')`
    ),
  ]
);

/**
 * Every hostname ever allocated, one row per demo and one per label, for all
 * time: the primary key is the label and `demo_id` is unique, so a name is
 * never given twice and a demo never has a second. Append-only by grant: the
 * writing role may insert and cannot update or delete. It holds no personal
 * data: the label is random, the demo id opaque.
 */
export const hostnameRegister = portal.table(
  'hostname_register',
  {
    label: text('label').primaryKey(),
    demoId: uuid('demo_id').notNull().unique(),
    allocatedAt: timestamp('allocated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('hostname_register_label_shape', sql`${table.label} ~ ${sql.raw(`'${LABEL_PATTERN}'`)}`),
  ]
);

/** A hostname's retirement is a row here, keyed on the label, so the register itself is never edited. */
export const hostnameRetirement = portal.table('hostname_retirement', {
  label: text('label')
    .primaryKey()
    .references(() => hostnameRegister.label),
  retiredAt: timestamp('retired_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The demo1 slot a demo holds. The provisioner writes it once, after a
 * reconcile answers `running` with the slot it sent; the reaper reads it to
 * address `/reset`, and deletes it once the demo is PURGED. A demo with no row
 * is never reset: the reaper leaves it alone.
 */
export const demoSlotBinding = portal.table(
  'demo_slot_binding',
  {
    demoId: uuid('demo_id')
      .primaryKey()
      .references(() => demoRequest.demoId),
    slot: integer('slot').notNull(),
    boundAt: timestamp('bound_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('demo_slot_binding_slot_range', sql`${table.slot} BETWEEN 0 AND 5`)]
);

/**
 * The approvals of a demo's move. The portal service (the owner role) writes a row
 * when the owner approves and moves it from `live` to `ended` once; a fresh approval
 * is a new row. Nothing else about a row ever changes and none is deleted (a trigger
 * holds it). The controller and the lifecycle worker read it; the customer's login
 * holds nothing on it.
 */
export const moveApproval = portal
  .table(
    'move_approval',
    {
      approvalId: uuid('approval_id').primaryKey(),
      requestId: uuid('request_id').notNull(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      demoId: uuid('demo_id').notNull(),
      consentId: uuid('consent_id').notNull(),
      consentRecordedAt: timestamp('consent_recorded_at', { withTimezone: true }).notNull(),
      consentWordingVersion: text('consent_wording_version').notNull(),
      approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
      expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
      signature: text('signature'),
      state: text('state').notNull(),
    },
    (table) => [
      check('move_approval_state_known', sql`${table.state} IN ('live', 'ended')`),
      check(
        'move_approval_whole_seconds',
        sql`${table.approvedAt} = date_trunc('second', ${table.approvedAt}) AND ${table.expiresAt} = date_trunc('second', ${table.expiresAt}) AND ${table.consentRecordedAt} = date_trunc('second', ${table.consentRecordedAt})`
      ),
      check(
        'move_approval_window',
        sql`${table.expiresAt} > ${table.approvedAt} AND ${table.expiresAt} <= ${table.approvedAt} + interval '24 hours' AND ${table.consentRecordedAt} <= ${table.approvedAt}`
      ),
      check(
        'move_approval_wording_version_shape',
        sql`length(${table.consentWordingVersion}) BETWEEN 1 AND 64`
      ),
      check(
        'move_approval_signature_shape',
        sql`${table.signature} IS NULL OR length(${table.signature}) BETWEEN 1 AND 4096`
      ),
      uniqueIndex('move_approval_one_live')
        .on(table.requestId)
        .where(sql`${table.state} = 'live'`),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      pgPolicy('controller_read', {
        as: 'permissive',
        for: 'select',
        to: portalController,
        using: sql`true`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * The controller's append-only marks: a failed mark (one per approval) or PROMOTED
 * (one per request, and nothing after it), and name facts (published or withdrawn)
 * for a host name. The controller inserts by column, the owner login and the
 * lifecycle worker read by column, and no login updates or deletes: a trigger holds
 * that for every role. The latest name fact wins.
 */
export const controllerFact = portal.table(
  'controller_fact',
  {
    factId: uuid('fact_id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    requestId: uuid('request_id'),
    approvalId: uuid('approval_id'),
    step: text('step'),
    reason: text('reason'),
    hostname: text('hostname'),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      'controller_fact_kind_known',
      sql`${table.kind} IN ('promoted', 'failed', 'name_published', 'name_withdrawn')`
    ),
    check(
      'controller_fact_terminal_shape',
      sql`(${table.kind} IN ('promoted', 'failed')) = (${table.requestId} IS NOT NULL AND ${table.approvalId} IS NOT NULL)`
    ),
    check(
      'controller_fact_failed_shape',
      sql`(${table.kind} = 'failed' AND ${table.step} ~ '^[a-z0-9][a-z0-9-]{0,63}$' AND ${table.reason} ~ '^[a-z0-9][a-z0-9-]{0,63}$') OR (${table.kind} <> 'failed' AND ${table.step} IS NULL AND ${table.reason} IS NULL)`
    ),
    check(
      'controller_fact_hostname_shape',
      sql`(${table.kind} IN ('name_published', 'name_withdrawn')) = (${table.hostname} IS NOT NULL) AND (${table.hostname} IS NULL OR ${table.hostname} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$')`
    ),
    uniqueIndex('controller_fact_one_final_per_approval')
      .on(table.approvalId)
      .where(sql`${table.kind} IN ('promoted', 'failed')`),
    uniqueIndex('controller_fact_one_promoted')
      .on(table.requestId)
      .where(sql`${table.kind} = 'promoted'`),
    index('controller_fact_hostname_recorded').on(table.hostname, table.recordedAt),
  ]
);

/**
 * The role the internet-facing front door writes as: declared as existing like
 * the others. It can insert a request and read its own, and nothing else.
 */
export const portalProspect = pgRole('portal_prospect').existing();

/**
 * What a signed-in prospect submitted at the front door: the answers, the
 * address the identity service verified and the exact wording shown (the
 * consent wording only when the prospect ticked it), with the
 * database's own time. One row per verified address for all time, so a second
 * submission for an address is refused by the table whichever process sends
 * it. Append-only by grant: the front door's role may insert and, through a row
 * policy on the address its transaction binds, read its own row alone, and
 * cannot update or delete; the lifecycle worker and the owner console read. The
 * demo id is the opaque id the lifecycle will run under; it leads to a person
 * only through this row. Every rule in `demoRequest.ts` is repeated here as a
 * check.
 */
export const demoRequest = portal
  .table(
    'demo_request',
    {
      demoId: uuid('demo_id').primaryKey(),
      verifiedSubject: text('verified_subject').notNull(),
      verifiedAddress: text('verified_address').notNull(),
      publicationName: text('publication_name').notNull(),
      description: text('description'),
      accentColour: text('accent_colour'),
      theme: text('theme'),
      font: text('font'),
      newToGhost: boolean('new_to_ghost').notNull(),
      importSource: text('import_source'),
      outletType: text('outlet_type').notNull(),
      // The kind in the prospect's own words, when the outlet type is `other` and they gave one.
      outletTypeOther: text('outlet_type_other'),
      logoHash: text('logo_hash'),
      // The wording the prospect ticked; null when they did not agree to be contacted.
      consentWording: text('consent_wording'),
      explainerWording: text('explainer_wording').notNull(),
      submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
      // True while the request's demo has not FAILED: the lifecycle worker clears it
      // in the transaction that records FAILED. One open request per address.
      claimOpen: boolean('claim_open').notNull().default(true),
      // Whether the trial may send mail to a real address. Trusted by default; an
      // untrusted trial's transactional mail is refused, and the reason is shown.
      mailTrust: text('mail_trust').notNull().default('trusted'),
    },
    (table) => [
      uniqueIndex('demo_request_one_open_claim_per_address')
        .on(table.verifiedAddress)
        .where(sql`${table.claimOpen}`),
      check(
        'demo_request_address_shape',
        sql`${table.verifiedAddress} = lower(${table.verifiedAddress}) AND char_length(${table.verifiedAddress}) <= ${sql.raw(String(ADDRESS_MAX))} AND ${table.verifiedAddress} ~ ${sql.raw(`'${ADDRESS_PATTERN}'`)}`
      ),
      check(
        'demo_request_subject_length',
        sql`char_length(${table.verifiedSubject}) BETWEEN 1 AND ${sql.raw(String(SUBJECT_MAX))}`
      ),
      check(
        'demo_request_name_length',
        sql`char_length(${table.publicationName}) BETWEEN 1 AND ${sql.raw(String(NAME_MAX))}`
      ),
      check(
        'demo_request_description_length',
        sql`${table.description} IS NULL OR char_length(${table.description}) BETWEEN 1 AND ${sql.raw(String(DESCRIPTION_MAX))}`
      ),
      check('demo_request_mail_trust', sql`${table.mailTrust} IN ('trusted', 'untrusted')`),
      check(
        'demo_request_colour_shape',
        sql`${table.accentColour} IS NULL OR ${table.accentColour} ~ ${sql.raw(`'${COLOUR_PATTERN}'`)}`
      ),
      check(
        'demo_request_choices_shape',
        sql`(${table.theme} IS NULL OR ${table.theme} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}) AND (${table.font} IS NULL OR ${table.font} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}) AND ${table.outletType} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}`
      ),
      check(
        'demo_request_import_source_length',
        sql`${table.importSource} IS NULL OR char_length(${table.importSource}) BETWEEN 1 AND ${sql.raw(String(IMPORT_SOURCE_MAX))}`
      ),
      check(
        'demo_request_outlet_type_other_length',
        sql`${table.outletTypeOther} IS NULL OR char_length(${table.outletTypeOther}) BETWEEN 1 AND ${sql.raw(String(OUTLET_TYPE_OTHER_MAX))}`
      ),
      check(
        'demo_request_logo_hash_shape',
        sql`${table.logoHash} IS NULL OR ${table.logoHash} ~ ${sql.raw(`'${LOGO_HASH_PATTERN}'`)}`
      ),
      check(
        'demo_request_wording_length',
        sql`char_length(${table.consentWording}) BETWEEN 1 AND ${sql.raw(String(WORDING_MAX))} AND char_length(${table.explainerWording}) BETWEEN 1 AND ${sql.raw(String(WORDING_MAX))}`
      ),
      // Row security is on, so each role that holds a privilege needs a policy
      // that admits it (the owner role bypasses row security by attribute). The
      // front door appends a request and reads the one whose address its
      // transaction has bound; the lifecycle worker reads every request.
      pgPolicy('request_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalProspect,
        withCheck: sql`true`,
      }),
      pgPolicy('own_request', {
        as: 'permissive',
        for: 'select',
        to: portalProspect,
        using: sql`${table.verifiedAddress} = public.bound_address()`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * A prospect's request to extend the demo it runs: the answers, the consent to
 * be contacted with the exact wording shown, and the database's own time. One
 * row per demo for all time (the demo's one self-service extension is the only
 * one there is), append-only by grant: the front door's role may insert, and
 * only for a demo whose request carries the address its transaction bound; the
 * lifecycle worker reads. Nothing updates or deletes a row, so consent once
 * recorded cannot be altered. Every rule in `demoExtension.ts` is repeated
 * here as a check.
 */
export const demoExtensionRequest = portal
  .table(
    'demo_extension_request',
    {
      demoId: uuid('demo_id')
        .primaryKey()
        .references(() => demoRequest.demoId),
      stillEvaluating: text('still_evaluating').notNull(),
      whatIsMissing: text('what_is_missing'),
      audienceSize: text('audience_size').notNull(),
      chargesReaders: boolean('charges_readers').notNull(),
      moveWhen: text('move_when').notNull(),
      consentWording: text('consent_wording').notNull(),
      consentedAt: timestamp('consented_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      check(
        'demo_extension_request_evaluating_length',
        sql`char_length(${table.stillEvaluating}) BETWEEN 1 AND ${sql.raw(String(EVALUATING_MAX))}`
      ),
      check(
        'demo_extension_request_missing_length',
        sql`${table.whatIsMissing} IS NULL OR char_length(${table.whatIsMissing}) BETWEEN 1 AND ${sql.raw(String(MISSING_MAX))}`
      ),
      check(
        'demo_extension_request_choices_shape',
        sql`${table.audienceSize} ~ ${sql.raw(`'${SLUG_PATTERN}'`)} AND ${table.moveWhen} ~ ${sql.raw(`'${SLUG_PATTERN}'`)}`
      ),
      check(
        'demo_extension_request_consent_wording_length',
        sql`char_length(${table.consentWording}) BETWEEN 1 AND ${sql.raw(String(WORDING_MAX))}`
      ),
      // The front door files a request only for the demo whose own request holds
      // the address its transaction bound. The subquery runs as the front door,
      // which holds no SELECT on the address column, so it names the demo alone
      // and the request table's own-row policy does the narrowing.
      pgPolicy('extension_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalProspect,
        withCheck: sql`EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = ${table.demoId})`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * The prospect's request to end their own demo now. One row per demo for all
 * time: the demo's end is once. The row carries only the database's time of
 * the request. It is the consent the lifecycle worker looks for before it
 * moves a term to now, so the worker never ends a demo on its own say-so.
 * The front door files it only for the demo whose own request holds the
 * address its transaction bound (the same policy shape as the extension
 * request), and the lifecycle worker reads it.
 */
export const demoEndRequest = portal
  .table(
    'demo_end_request',
    {
      demoId: uuid('demo_id')
        .primaryKey()
        .references(() => demoRequest.demoId),
      requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      pgPolicy('end_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalProspect,
        withCheck: sql`EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = ${table.demoId})`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * The owner's stop, on record: one row per demo the owner has asked to stop
 * from the admin screen. Written by the owner's login alone; the stop worker in
 * services/broker reads it, resets the demo's slot, retires its address and
 * records KILLED. A row is never edited.
 */
export const demoStopRequest = portal
  .table(
    'demo_stop_request',
    {
      demoId: uuid('demo_id')
        .primaryKey()
        .references(() => demoRequest.demoId),
      requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      pgPolicy('stop_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalOwner,
        withCheck: sql`EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = ${table.demoId})`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * A trial the owner has given no end date: one row per demo, added from the admin
 * screen by the owner's login alone. While it stands the reaper does not expire
 * the trial (see `expiredTermRows`); the owner's stop still ends it. A row is
 * never edited. It goes with the trial's request when the trial's record is erased.
 */
export const demoOpenTerm = portal
  .table(
    'demo_open_term',
    {
      demoId: uuid('demo_id')
        .primaryKey()
        .references(() => demoRequest.demoId, { onDelete: 'cascade' }),
      setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      pgPolicy('open_term_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalOwner,
        withCheck: sql`EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = ${table.demoId})`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
      pgPolicy('own_open_term', {
        as: 'permissive',
        for: 'select',
        to: portalProspect,
        using: sql`${table.demoId} IN (SELECT r.demo_id FROM portal.demo_request r WHERE r.verified_address = public.bound_address())`,
      }),
    ]
  )
  .enableRLS();

/**
 * A stranger's request for an account: the address they typed, which nobody has
 * proved is theirs, and their name. The front door may add a row and nothing
 * else. A row is one waiting request, keyed on the address: asking again while it
 * waits changes nothing. No role can read or delete a row until the program that
 * makes the account is added, so nothing may be let in before that.
 */
export const accountRequest = portal.table(
  'account_request',
  {
    address: text('address').primaryKey(),
    givenName: text('given_name').notNull(),
    familyName: text('family_name').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'account_request_address_shape',
      sql`${table.address} = lower(${table.address}) AND char_length(${table.address}) <= ${sql.raw(String(ADDRESS_MAX))} AND ${table.address} ~ ${sql.raw(`'${ADDRESS_PATTERN}'`)}`
    ),
    check(
      'account_request_given_name_length',
      sql`char_length(${table.givenName}) BETWEEN 1 AND ${sql.raw(String(NAME_MAX))}`
    ),
    check(
      'account_request_family_name_length',
      sql`char_length(${table.familyName}) BETWEEN 1 AND ${sql.raw(String(NAME_MAX))}`
    ),
  ]
);

/**
 * The verified address a sign-up was made with: who the new site's owner is, when there is no trial
 * to say. Written only by `portal.accept_signup`, read by the owner role alone, and gone with the
 * sign-up or the tenant's erasure.
 */
export const signupAddress = portal
  .table(
    'signup_address',
    {
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenantRegister.tenantId, { onDelete: 'cascade' }),
      address: text('address').notNull(),
    },
    (table) => [
      check(
        'signup_address_shape',
        sql`${table.address} = lower(${table.address}) AND char_length(${table.address}) <= ${sql.raw(String(ADDRESS_MAX))} AND ${table.address} ~ ${sql.raw(`'${ADDRESS_PATTERN}'`)}`
      ),
      // The tenant role holds no grant on it; every tenant table carries this policy.
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      pgPolicy('owner_read', { for: 'select', to: portalOwner, using: sql`true` }),
    ]
  )
  .enableRLS();

/**
 * What is still owed to a customer who was never approved and asked to erase their records. Keyed
 * on the sign-up's key (the hash of the identity), never on a name, an address or a trial. A row
 * is taken away once both moments are set.
 */
export const erasureOwed = portal.table(
  'erasure_owed',
  {
    signupKey: text('signup_key').primaryKey(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    accountRemovedAt: timestamp('account_removed_at', { withTimezone: true }),
    trialsErasedAt: timestamp('trials_erased_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'erasure_owed_signup_key_shape',
      sql`${table.signupKey} ~ ${sql.raw(`'^[0-9a-f]{64}$'`)}`
    ),
  ]
);
/**
 * The hold on a trial whose customer has asked to move it to a paid plan. Append-only:
 * a `held` row (its hold_event_id is its hold_id) is written by the customer's own
 * login before the provisioning API is asked, and at most one `released` row for that
 * hold names why it ended. While a hold is open, the sweep does not expire the demo and
 * no transition to EXPIRING or PURGED is made (the check is in the provisioner's append).
 * A hold is ended only by a named reason: `controller-not-recorded` (the API said it did
 * not record the request, written by the customer's login) or `promotion-recorded` (the
 * controller's PROMOTED mark, written by a trigger). A failed or pending request keeps it.
 * The database refuses a hold on a demo that is not the tenant's own trial in LIVE or
 * EXTENDED: the check and the write run under the demo's advisory lock.
 */
export const demoUpgradeHold = portal
  .table(
    'demo_upgrade_hold',
    {
      holdEventId: uuid('hold_event_id').primaryKey().defaultRandom(),
      holdId: uuid('hold_id').notNull(),
      demoId: uuid('demo_id')
        .notNull()
        .references(() => demoRequest.demoId),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      kind: text('kind').notNull(),
      reason: text('reason'),
      recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      check('demo_upgrade_hold_kind_known', sql`${table.kind} IN ('held', 'released')`),
      check(
        'demo_upgrade_hold_shape',
        sql`(${table.kind} = 'held' AND ${table.reason} IS NULL AND ${table.holdEventId} = ${table.holdId}) OR (${table.kind} = 'released' AND ${table.reason} IN ('controller-not-recorded', 'promotion-recorded', 'erasure-requested') AND ${table.holdEventId} <> ${table.holdId})`
      ),
      uniqueIndex('demo_upgrade_hold_one_held')
        .on(table.holdId)
        .where(sql`${table.kind} = 'held'`),
      uniqueIndex('demo_upgrade_hold_one_release')
        .on(table.holdId)
        .where(sql`${table.kind} = 'released'`),
      index('demo_upgrade_hold_by_demo').on(table.demoId),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
      pgPolicy('owner_read', {
        as: 'permissive',
        for: 'select',
        to: portalOwner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * The key of the coded marks of erased trial addresses: one row, read only by the definer
 * functions of migration 0046. No application role reads it.
 */
export const trialMarkKey = portal.table(
  'trial_mark_key',
  {
    id: boolean('id').primaryKey().default(true),
    key: text('key').notNull(),
  },
  (table) => [
    check('trial_mark_key_one_row', sql`${table.id}`),
    check('trial_mark_key_shape', sql`${table.key} ~ '^[0-9a-f]{64}$'`),
  ]
);

/**
 * One coded mark per erased trial address: a keyed hash of the address (never the address),
 * and when its trial was erased. Only `portal.erase_ended_trials` writes it; a new trial request
 * for a marked address is refused until the owner rules.
 */
export const trialErasureMark = portal.table(
  'trial_erasure_mark',
  {
    mark: text('mark').primaryKey(),
    erasedAt: timestamp('erased_at', { withTimezone: true }).notNull(),
  },
  (table) => [check('trial_erasure_mark_shape', sql`${table.mark} ~ '^[0-9a-f]{64}$'`)]
);

/**
 * What the erasure of ended trials did, one row a day (UTC): how many records it erased that
 * day, how many its latest run held back, and when that run was. Only
 * `portal.erase_ended_trials` writes it. It names no trial and no person.
 */
export const trialErasureDay = portal.table(
  'trial_erasure_day',
  {
    day: date('day').primaryKey(),
    erased: integer('erased').notNull(),
    heldBack: integer('held_back').notNull(),
    ranAt: timestamp('ran_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('trial_erasure_day_counts', sql`${table.erased} >= 0 AND ${table.heldBack} >= 0`),
  ]
);

/** What a queue item is about; the content itself is never stored. */
export const SUBJECT_KINDS = ['comment', 'post'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

/** Where a queue item stands. A new item is held; the other states are set by later work. */
export const ITEM_STATUSES = ['held', 'released', 'removed', 'expired'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** Whether a classifier's floor is mandatory or the tenant's own setting applied. */
export const CLASSIFIER_STATES = ['floor', 'setting'] as const;
export type ClassifierState = (typeof CLASSIFIER_STATES)[number];

/** One classifier's verdict on the held subject: a name and a score, no text. */
export interface StoredClassifier {
  name: string;
  confidence: number;
  state: ClassifierState;
}

/**
 * The shape every reference stored in the queue must have (Ghost ids, member
 * ids, the deciding party). Letters, digits and four punctuation marks, at
 * most 64 characters: a sentence of comment text cannot be written into a
 * column that holds it. Mirrored in the table's constraints.
 */
export const REFERENCE_PATTERN = '^[A-Za-z0-9_.:-]{1,64}$';

/**
 * A tenant's moderation queue: one row per held subject, a reference to the
 * content in the tenant's own Ghost and the safety service's decision about
 * it. It never holds the comment text, the member's display name or the post;
 * those are fetched live when an item is opened. Isolated like every tenant
 * table; a tenant inserts and reads, and nothing here updates or deletes yet.
 */
export const moderationItem = portal
  .table(
    'moderation_item',
    {
      id: uuid('id').primaryKey().defaultRandom(),
      tenantId: uuid('tenant_id')
        .notNull()
        .references(() => tenantRegister.tenantId),
      subjectKind: text('subject_kind').notNull(),
      subjectId: text('subject_id').notNull(),
      memberId: text('member_id').notNull(),
      classifiers: jsonb('classifiers').$type<StoredClassifier[]>().notNull(),
      status: text('status').notNull(),
      decidedBy: text('decided_by').notNull(),
      decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
    },
    (table) => [
      unique('moderation_item_subject_unique').on(
        table.tenantId,
        table.subjectKind,
        table.subjectId
      ),
      check(
        'moderation_item_subject_kind_known',
        sql`${table.subjectKind} IN (${sql.raw(sqlList(SUBJECT_KINDS))})`
      ),
      check(
        'moderation_item_status_known',
        sql`${table.status} IN (${sql.raw(sqlList(ITEM_STATUSES))})`
      ),
      check(
        'moderation_item_references_bounded',
        sql`${table.subjectId} ~ ${sql.raw(`'${REFERENCE_PATTERN}'`)} AND ${table.memberId} ~ ${sql.raw(`'${REFERENCE_PATTERN}'`)} AND ${table.decidedBy} ~ ${sql.raw(`'${REFERENCE_PATTERN}'`)}`
      ),
      check('moderation_item_classifiers_array', sql`jsonb_typeof(${table.classifiers}) = 'array'`),
      pgPolicy('tenant_isolation', {
        as: 'permissive',
        for: 'all',
        to: portalTenant,
        using: sql`${table.tenantId} = public.bound_tenant()`,
        withCheck: sql`${table.tenantId} = public.bound_tenant()`,
      }),
    ]
  )
  .enableRLS();

/** The outcomes an owner can record for a sealed item: a real report made, or a test of the recording. */
export const SAFETY_REPORT_OUTCOMES = ['reported', 'test'] as const;

/**
 * One row for each sealed item the owner records as dealt with, per site. The site is the metrics
 * label the adapter writes, stored as it is (not the slug). A second report of the same item is a
 * second row, and the newest counts: nothing here is unique, so a repeat is kept, not refused. The
 * table holds no hash, no digest, no name of a reporting body and no free text.
 *
 * Written only by the owner role, through the column grant in migration 0047: the four data columns.
 * `recorded_at` and `recorded_by_login` are set by the database from their defaults, so no writer
 * can say when or by whom a row was written. No role may UPDATE, DELETE or TRUNCATE a row (a trigger).
 */
export const safetyReport = portal
  .table(
    'safety_report',
    {
      safetyReportId: uuid('safety_report_id').primaryKey().defaultRandom(),
      siteLabel: text('site_label').notNull(),
      itemNumber: integer('item_number').notNull(),
      outcome: text('outcome').notNull(),
      reportMadeAt: timestamp('report_made_at', { withTimezone: true }).notNull(),
      recordedAt: timestamp('recorded_at', { withTimezone: true })
        .notNull()
        .default(sql`clock_timestamp()`),
      recordedByLogin: text('recorded_by_login')
        .notNull()
        .default(sql`session_user`),
    },
    (table) => [
      index('safety_report_site_item').on(table.siteLabel, table.itemNumber),
      check('safety_report_site_label_known', sql`length(${table.siteLabel}) > 0`),
      check('safety_report_item_number_positive', sql`${table.itemNumber} > 0`),
      check(
        'safety_report_outcome_known',
        sql`${table.outcome} IN (${sql.raw(sqlList(SAFETY_REPORT_OUTCOMES))})`
      ),
      check('safety_report_made_not_future', sql`${table.reportMadeAt} <= ${table.recordedAt}`),
      pgPolicy('owner_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalOwner,
        withCheck: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * One trial reminder per demo and end date: the sweep claims a row before it sends, so a
 * second pass never repeats the mail. A failed send deletes its row, so the next pass retries.
 */
export const demoReminder = portal
  .table(
    'demo_reminder',
    {
      demoId: uuid('demo_id')
        .notNull()
        .references(() => demoRequest.demoId, { onDelete: 'cascade' }),
      endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
      claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      primaryKey({ columns: [table.demoId, table.endsAt] }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
      pgPolicy('provisioner_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalProvisioner,
        withCheck: sql`true`,
      }),
      pgPolicy('provisioner_delete', {
        as: 'permissive',
        for: 'delete',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();

/**
 * One ended-trial mail per demo and end date: the sweep claims a row before it sends, so a
 * second pass never repeats the mail. A failed send deletes its row, so the next pass retries.
 */
export const demoEndedMail = portal
  .table(
    'demo_ended_mail',
    {
      demoId: uuid('demo_id')
        .notNull()
        .references(() => demoRequest.demoId, { onDelete: 'cascade' }),
      endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
      claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
      primaryKey({ columns: [table.demoId, table.endsAt] }),
      pgPolicy('provisioner_read', {
        as: 'permissive',
        for: 'select',
        to: portalProvisioner,
        using: sql`true`,
      }),
      pgPolicy('provisioner_insert', {
        as: 'permissive',
        for: 'insert',
        to: portalProvisioner,
        withCheck: sql`true`,
      }),
      pgPolicy('provisioner_delete', {
        as: 'permissive',
        for: 'delete',
        to: portalProvisioner,
        using: sql`true`,
      }),
    ]
  )
  .enableRLS();
