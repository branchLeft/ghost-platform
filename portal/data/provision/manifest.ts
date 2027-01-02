// The closed permission manifest: everything the provisioning command creates
// and everything the portal's roles and logins may hold. The command checks
// the server against this and refuses on any difference, missing or extra; it
// never repairs. A migration that adds an object needs an entry here, or the
// migration-sync test fails before the migration can reach a server.

import {
  BYLINE_MAX,
  PUBLICATION_NAME_MAX,
  SITE_WORDS_PATTERN,
  TAGLINE_MAX,
} from '../src/siteWords.js';

/** The fifteen principals, by the part each plays. */
export type Principal =
  | 'tenantRole'
  | 'ownerRole'
  | 'provisionerRole'
  | 'prospectRole'
  | 'controllerRole'
  | 'provisioningApiRole'
  | 'documentsReaderRole'
  | 'tenantLogin'
  | 'ownerLogin'
  | 'provisionerLogin'
  | 'prospectLogin'
  | 'controllerLogin'
  | 'documentsReaderLogin'
  | 'provisioningApiLogin'
  | 'migratorLogin';
export type Grantee = Principal | 'PUBLIC';

export const TENANT_ROLE = 'portal_tenant';
export const OWNER_ROLE = 'portal_owner';
export const PROVISIONER_ROLE = 'portal_provisioner';
export const PROSPECT_ROLE = 'portal_prospect';
export const CONTROLLER_ROLE = 'portal_controller';
export const DOCUMENTS_READER_ROLE = 'portal_documents_reader';
/** The provisioning API's read-only role: the controller's reads, and no write. */
export const PROVISIONING_API_ROLE = 'portal_provisioning_api';

export interface Names {
  tenantRole: string;
  ownerRole: string;
  provisionerRole: string;
  prospectRole: string;
  controllerRole: string;
  provisioningApiRole: string;
  documentsReaderRole: string;
  tenantLogin: string;
  ownerLogin: string;
  provisionerLogin: string;
  prospectLogin: string;
  controllerLogin: string;
  documentsReaderLogin: string;
  provisioningApiLogin: string;
  migratorLogin: string;
}

export function principalNames(
  tenantLogin: string,
  ownerLogin: string,
  provisionerLogin: string,
  prospectLogin: string,
  controllerLogin: string,
  documentsReaderLogin: string,
  provisioningApiLogin: string,
  migratorLogin: string
): Names {
  return {
    tenantRole: TENANT_ROLE,
    ownerRole: OWNER_ROLE,
    provisionerRole: PROVISIONER_ROLE,
    prospectRole: PROSPECT_ROLE,
    controllerRole: CONTROLLER_ROLE,
    provisioningApiRole: PROVISIONING_API_ROLE,
    documentsReaderRole: DOCUMENTS_READER_ROLE,
    tenantLogin,
    ownerLogin,
    provisionerLogin,
    prospectLogin,
    controllerLogin,
    documentsReaderLogin,
    provisioningApiLogin,
    migratorLogin,
  };
}

/** The attributes each principal has, exactly (M01). */
export interface RoleAttributes {
  canLogin: boolean;
  bypassRls: boolean;
}

export const ROLE_ATTRIBUTES: Record<Principal, RoleAttributes> = {
  tenantRole: { canLogin: false, bypassRls: false },
  // The owner console's cross-tenant reads bypass row security by attribute.
  ownerRole: { canLogin: false, bypassRls: true },
  // Writes the hostname register and the demo's state events, insert-only.
  provisionerRole: { canLogin: false, bypassRls: false },
  // The internet-facing front door: inserts a request and reads its own.
  prospectRole: { canLogin: false, bypassRls: false },
  // The provisioning controller on ops1: reads the register and the owner's
  // approvals, column-limited and by policy, and writes nothing.
  controllerRole: { canLogin: false, bypassRls: false },
  // The provisioning API's read-only role: the same SELECTs and read policies as the controller's
  // role, and no INSERT, UPDATE, DELETE or TRUNCATE on anything.
  provisioningApiRole: { canLogin: false, bypassRls: false },
  // The provisioning service's documents gate on ops1: reads the published
  // documents and which versions each tenant accepted, and writes nothing.
  documentsReaderRole: { canLogin: false, bypassRls: false },
  tenantLogin: { canLogin: true, bypassRls: false },
  ownerLogin: { canLogin: true, bypassRls: false },
  provisionerLogin: { canLogin: true, bypassRls: false },
  prospectLogin: { canLogin: true, bypassRls: false },
  controllerLogin: { canLogin: true, bypassRls: false },
  documentsReaderLogin: { canLogin: true, bypassRls: false },
  // The provisioning API's own login, a member of its read-only role alone: the same reads as the
  // controller's, and no write, under a name of its own so the API can be told apart and cut off
  // without touching the controller's.
  provisioningApiLogin: { canLogin: true, bypassRls: false },
  // Owns the portal database and everything the migrations create, and applies
  // them. A login like the others: no superuser, no BYPASSRLS, no CREATEROLE,
  // no CREATEDB, no REPLICATION, and a member of no role. The database's
  // privileges below it are its own as owner; nothing else on the server is.
  migratorLogin: { canLogin: true, bypassRls: false },
};

/**
 * Each login but the migrator is a member of exactly one role (M02). The
 * migrator is a member of none: its reach is itself.
 */
export const MEMBERSHIPS: readonly (readonly [Principal, Principal])[] = [
  ['tenantLogin', 'tenantRole'],
  ['ownerLogin', 'ownerRole'],
  ['provisionerLogin', 'provisionerRole'],
  ['prospectLogin', 'prospectRole'],
  ['controllerLogin', 'controllerRole'],
  ['documentsReaderLogin', 'documentsReaderRole'],
  ['provisioningApiLogin', 'provisioningApiRole'],
];

export type ObjectKind = 'database' | 'schema' | 'table' | 'sequence' | 'function';

export interface Grant {
  grantee: Grantee;
  privileges: readonly string[];
  /**
   * Limits the privileges to these columns of a table: a column-level grant.
   * The grantee then holds them on no other column, and a statement that
   * names a left-out column, even to write its DEFAULT, is refused. Left out,
   * the grant is the whole table's.
   */
  columns?: readonly string[];
}

/**
 * One object the manifest manages. `since` is the migration that creates it,
 * or `init` for what the command itself sets up on a new database. `grants`
 * is the whole ACL beyond the owner's own entries. `ownedBy` is `migrator`
 * (the non-superuser login that owns the database) unless stated.
 */
export interface ManifestObject {
  kind: ObjectKind;
  /** As `pg_identify_object` prints it, e.g. `portal.tenant_register`. */
  identity: string;
  since: string;
  /** The migration that drops the object: from then on it is an extra. */
  until?: string;
  grants: readonly Grant[];
  /**
   * The ACL the object had before the migration `until` remade it: expected in
   * place of `grants` while that migration is not applied.
   */
  earlier?: { until: string; grants: readonly Grant[] };
  /**
   * Grants a later migration gave the object: expected once that migration is
   * applied, and an extra before it, so a server held back still verifies. One
   * with `until` is taken away again by that migration.
   */
  added?: readonly { since: string; until?: string; grants: readonly Grant[] }[];
  ownedBy?: 'migrator' | 'pg_database_owner' | 'bootstrap';
}

/** Whether `applied` holds what `since` makes, and no `until` that takes it away. */
export function inForce(
  span: { since: string; until?: string },
  applied: readonly string[]
): boolean {
  return (
    applied.includes(span.since) && (span.until === undefined || !applied.includes(span.until))
  );
}

/** The whole ACL the manifest gives `object` once the migrations in `applied` are in. */
export function grantsAt(object: ManifestObject, applied: readonly string[]): readonly Grant[] {
  const earlier = object.earlier;
  return [
    ...(earlier !== undefined && !applied.includes(earlier.until) ? earlier.grants : object.grants),
    ...(object.added ?? [])
      .filter((later) => inForce(later, applied))
      .flatMap((later) => later.grants),
  ];
}

export const INIT = 'init';
const FIRST = '0000_binding_functions';
const REGISTER = '0001_tenant_register';
const HEALTH = '0002_health_reading';
const DOCUMENTS = '0003_versioned_documents';
const MODERATION = '0004_moderation_setting';
const KIND = '0005_tenant_kind';
const DEMO_LIFECYCLE = '0006_demo_lifecycle_register';
const DEMO_REBUILD = '0007_demo_rebuild_extended';
const TENANT_NAME = '0008_tenant_name';
const CUSTOM_DOMAIN = '0009_custom_domain';
const DEMO_REQUEST = '0010_demo_request';
const SUPPORT_ACCESS = '0011_support_access';
export const STATUS_READ = '0012_demo_request_status_read';
/**
 * The columns the front door may read of a request (M07): the demo id, the
 * publication name and the time it was recorded, which is what a status page
 * shows. Every other column stays out of its reach.
 */
export const STATUS_COLUMNS = {
  privileges: ['SELECT'],
  columns: ['demo_id', 'publication_name', 'submitted_at'],
} as const;
const QUEUE = '0013_moderation_item';
const TENANT_BILLING = '0014_tenant_billing';
const DEMO_EXTENSION = '0016_demo_extension_request';
const DEMO_SLOT = '0028_demo_slot_binding';
const TENANT_ERASURE = '0015_tenant_erasure_request';
const PROFESSIONAL_ENQUIRY = '0017_professional_enquiry';
const ACCOUNT = '0019_account_entity';
const FEDERATION = '0018_federation_setting';
const OPEN_CLAIM = '0020_demo_one_open_claim';
const SETTINGS_MIGRATION = '0021_tenant_settings_placement_history';
const HISTORY_TRIGGER = '0022_tenant_register_history_trigger';
/** The register's facts for the controller, the approvals table, and the controller's policies. */
const FACTS = '0023_tenant_provisioning_facts_and_approval';
/** The history function with the new fields, and the approvals' append-only triggers. */
const FACTS_TRIGGERS = '0024_register_facts_history_and_approval_append_only';
/** The owner's safety reports: one table, its policy, its grant and its append-only guard. */
const SAFETY_REPORT = '0047_safety_report';
const ERASURE_HISTORY = '0025_tenant_history_erasure';
/** The documents gate's row policy on the acceptances. */
export const DOCUMENTS_READER_MIGRATION = '0026_documents_reader_policy';
const DOCUMENTS_READER = DOCUMENTS_READER_MIGRATION;
/** The prospect's request to end their own demo now. */
const DEMO_END = '0027_demo_end_request';
/** The owner's stop, on record: the stop worker carries each one out. */
const DEMO_STOP = '0043_demo_stop_request';
/** The owner's "no end date" for one trial: the reaper leaves such a trial. */
const DEMO_OPEN_TERM = '0051_demo_open_term';
/** An account holds at most one active demo: the register's BEFORE trigger and its function (0053). */
const ONE_ACTIVE_DEMO = '0053_demo_one_active_per_account';
/** The customer's page reads the "no end date" of its own trial (0054). */
const OPEN_TERM_FRONT_DOOR = '0054_open_term_front_door_read';
/** The trial reminder's claim table (0055), and the provisioner's read of move_approval.state for it. */
const DEMO_REMINDER = '0056_demo_reminder';
/** The front door reads its own request's queue place and the five places' taken flags (0057). */
const OWN_REQUEST_QUEUE = '0057_own_request_queue';
/** The ended-trial sweep's claim table (0059). */
const DEMO_ENDED_MAIL = '0059_demo_ended_mail';
/** A sign-up tied to a running trial takes the trial's publication name (0060). */
const PROMOTED_TRIAL_NAME = '0060_promoted_trial_publication_name';
/** A move approval takes no demo that has a stop on record. */
const DEMO_STOP_APPROVAL = '0044_move_approval_stop_guard';
/** The customer's hold on a trial with an open upgrade request (0040). */
const DEMO_HOLD = '0040_demo_upgrade_hold';
/** A hold is refused while the owner's stop is on record (0045 replaces the guard's body). */
const DEMO_HOLD_STOP = '0045_hold_refuses_stop';
/** The identity organisation is unique on the account; the register's own uniqueness is dropped. */
const ORG_ON_ACCOUNT = '0050_identity_org_on_account';
/** A sign-up makes the customer's record and reserves its name. */
const TENANT_SIGNUP = '0029_tenant_signup';
/** An abandoned sign-up frees its name after 30 days. */
const SIGNUP_EXPIRY = '0030_signup_expiry';
/** The sign-up refuses `activitypub`, an infrastructure name on the public register. */
const SIGNUP_RESERVED = '0033_signup_reserved_name';
/** The expiry again, letting go of what an unapproved customer wrote in the portal too. */
const SIGNUP_EXPIRY_OWN_RECORDS = '0034_signup_expiry_own_records';
/** The tie from a sign-up to its trial again, for every trial still running and not only a LIVE one. */
const SIGNUP_RUNNING_TRIAL = '0035_signup_running_trial';
/** A stranger's request for an account, which waits here until it is handled. */
const ACCOUNT_REQUEST = '0037_account_request';
/** A trial request holds the consent wording only when the prospect ticked it, and the kind in their words. */
const FORM_ANSWERS = '0038_demo_request_form_answers';
/** An erasure asked by a sign-up never approved: the sign-up may go, and what is owed is kept. */
const ERASE_UNAPPROVED = '0039_erase_unapproved';
/** The number of sign-ups waiting for approval, read by the cap and by the monitoring's read-only login. */
const SIGNUPS_WAITING = '0041_signups_waiting';
/** A trial's record is erased 30 days after the trial ended, and each day's count is kept. */
const TRIAL_ERASURE = '0046_trial_record_erasure';
/**
 * The first move-approval tables, and the replacement that drops and remakes
 * them. A server at the first is what the replacement is applied to, so both
 * states are described.
 */
const CONTROLLER_FACT_FIRST = '0031_controller_fact';
const CONTROLLER_FACT = '0032_controller_fact';
/** The customer's read of their own demo's state and label (0049): row security and the front door's grants. */
const CUSTOMER_READ = '0049_customer_demo_read';
/** The portal admin account's read of five safety-report columns (0052): the collector's series. */
const SAFETY_REPORT_OWNER_READ = '0052_safety_report_owner_read';
/** The customer policies' condition as the server deparses it (a subquery over the request table). */
const OWN_DEMO_REQUEST_SUBQUERY =
  '(demo_id IN ( SELECT r.demo_id\n   FROM portal.demo_request r\n  WHERE (r.verified_address = public.bound_address())))';
/** The customer's own words for their site, from the sign-up: its name and tagline. */
const SITE_WORDS = '0036_signup_site_words';
/** The name and the confirmed address the sign-in gave an acceptance: two nullable columns and their checks. */
const DOCUMENT_ACCEPTANCE_IDENTITY = '0042_document_acceptance_identity';
/** The verified address a sign-up was made with, and the sign-up that keeps it. */
const SIGNUP_ADDRESS = '0055_signup_address';
const ACCEPT_SIGNUP_WITH_ADDRESS =
  'portal.accept_signup(pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text)';
const ACCEPT_SIGNUP_WITH_WORDS =
  'portal.accept_signup(pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text)';
/** The customer's byline: a nullable column and its check, and the sign-up that takes it (0058). */
const SIGNUP_BYLINE = '0058_signup_byline';
const ACCEPT_SIGNUP_WITH_BYLINE =
  'portal.accept_signup(pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text,pg_catalog.text)';

/**
 * Schema `public` (OID 2200) is a system object the manifest manages: one
 * rule per server version. Before PostgreSQL 15 it is owned by the bootstrap
 * superuser and PUBLIC holds CREATE; the command hands it to the migrator once,
 * when it initialises the database, and revokes PUBLIC's CREATE. From 15 it is
 * owned by `pg_database_owner`, the migrator while the migrator owns the
 * database, and PUBLIC holds USAGE alone.
 */
export function publicSchema(major: number): ManifestObject {
  return {
    kind: 'schema',
    identity: 'public',
    since: INIT,
    ownedBy: major >= 15 ? 'pg_database_owner' : 'migrator',
    grants: [
      { grantee: 'PUBLIC', privileges: ['USAGE'] },
      // The policies call public.bound_*() as the invoking role.
      { grantee: 'tenantRole', privileges: ['USAGE'] },
    ],
  };
}

/** The register columns the owner role may set for the controller's plan (0023). */
const REGISTER_FACT_COLUMNS = [
  'app_host_port',
  'app_host_uid',
  'state_folder',
  'media_folder',
  'media_bucket',
  'image_digest',
  'mail_enabled',
  'backups_enabled',
  'media_mode',
] as const;

/** The register columns the controller role may read: its plan's inputs, and nothing else. */
const CONTROLLER_REGISTER_COLUMNS = [
  'tenant_id',
  'kind',
  'tier',
  'limit_storage_mb',
  'limit_monthly_mail',
  'limit_memory_mb',
  'mail_domain',
  'mail_dkim_selector',
  'ring',
  'host',
  'slot',
  // The tenant's slug: the name it signed up under, which the controller renders from.
  'tenant_name',
  ...REGISTER_FACT_COLUMNS,
] as const;

/** Every object the manifest manages on a database whose server is `major`. */
export function manifest(major: number, database: string): readonly ManifestObject[] {
  return [
    {
      kind: 'database',
      identity: database,
      since: INIT,
      grants: [
        { grantee: 'tenantLogin', privileges: ['CONNECT'] },
        { grantee: 'ownerLogin', privileges: ['CONNECT'] },
        { grantee: 'provisionerLogin', privileges: ['CONNECT'] },
        { grantee: 'prospectLogin', privileges: ['CONNECT'] },
        { grantee: 'controllerLogin', privileges: ['CONNECT'] },
        { grantee: 'documentsReaderLogin', privileges: ['CONNECT'] },
        { grantee: 'provisioningApiLogin', privileges: ['CONNECT'] },
      ],
    },
    publicSchema(major),
    // The migration history, the migrator only.
    { kind: 'schema', identity: 'drizzle', since: FIRST, grants: [] },
    { kind: 'table', identity: 'drizzle.__drizzle_migrations', since: FIRST, grants: [] },
    {
      kind: 'sequence',
      identity: 'drizzle.__drizzle_migrations_id_seq',
      since: FIRST,
      grants: [],
    },
    // The policy expressions call these; PUBLIC's default EXECUTE is revoked
    // when they are created.
    {
      kind: 'function',
      identity: 'portal.controller_fact_approval_live()',
      since: CONTROLLER_FACT_FIRST,
      until: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.controller_fact_insert_guard()',
      since: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.controller_fact_frozen()',
      since: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.move_approval_guard()',
      since: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.move_approval_stop_guard()',
      since: DEMO_STOP_APPROVAL,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.tenant_register_promotion_guard()',
      since: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.tenant_register_demo_link()',
      since: CONTROLLER_FACT,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_upgrade_hold_guard()',
      since: DEMO_HOLD,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_upgrade_hold_frozen()',
      since: DEMO_HOLD,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_upgrade_hold_release_on_promotion()',
      since: DEMO_HOLD,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_end_request_held_guard()',
      since: DEMO_HOLD,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'public.bound_tenant()',
      since: FIRST,
      grants: [{ grantee: 'tenantRole', privileges: ['EXECUTE'] }],
    },
    {
      kind: 'function',
      identity: 'public.bound_organisation()',
      since: FIRST,
      grants: [{ grantee: 'tenantRole', privileges: ['EXECUTE'] }],
    },
    // The register's organisation lookup calls this as the tenant role.
    {
      kind: 'function',
      identity: 'portal.organisation_account_id()',
      since: ORG_ON_ACCOUNT,
      grants: [{ grantee: 'tenantRole', privileges: ['EXECUTE'] }],
    },
    // The front door's own-row policy calls this as the invoking role.
    {
      kind: 'function',
      identity: 'public.bound_address()',
      since: STATUS_READ,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    // The register's history trigger runs this as its owner. Nobody may call it:
    // PUBLIC's default EXECUTE is revoked when it is created, and no role is given it.
    {
      kind: 'function',
      identity: 'portal.record_tenant_register_history()',
      since: HISTORY_TRIGGER,
      grants: [],
    },
    // The approvals' triggers call this; it only raises. Nobody may call it.
    {
      kind: 'function',
      identity: 'portal.refuse_approval_change()',
      since: FACTS_TRIGGERS,
      grants: [],
    },
    // The safety reports' triggers call this; it only raises. Nobody may call it.
    {
      kind: 'function',
      identity: 'portal.refuse_safety_report_change()',
      since: SAFETY_REPORT,
      grants: [],
    },
    // The register's one-active-demo trigger calls this; it reads every register row as its
    // definer, and PUBLIC's default EXECUTE is revoked when it is created.
    {
      kind: 'function',
      identity: 'portal.refuse_second_active_demo()',
      since: ONE_ACTIVE_DEMO,
      grants: [],
    },
    // The erasure step's one exception to the history's append-only rule. Only the
    // owner role may call it; PUBLIC's default EXECUTE is revoked when it is created.
    {
      kind: 'function',
      identity: 'portal.erase_tenant_history(pg_catalog.uuid)',
      since: ERASURE_HISTORY,
      grants: [{ grantee: 'ownerRole', privileges: ['EXECUTE'] }],
    },
    // The sign-up's look-alike key; only the function below calls it.
    {
      kind: 'function',
      identity: 'portal.name_skeleton(pg_catalog.text)',
      since: TENANT_SIGNUP,
      grants: [],
    },
    // The sign-up: makes the register row and its account for a visitor, which the
    // visitor-facing role holds no privilege to do. The front door's login (the
    // prospect role, and nothing else) may call it and nothing more. The grant is
    // part of the object's entry, so it is given when migration TENANT_SIGNUP creates
    // the function, and a principal created later is given it by catch-up only once
    // that migration is applied. Before it, the function does not exist and no
    // statement is made, so the principals step and the migration can run in either
    // order without a refusal.
    {
      kind: 'function',
      identity: 'portal.accept_signup(pg_catalog.text,pg_catalog.text)',
      since: TENANT_SIGNUP,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    // The same sign-up with the customer's words for their site; it calls the one above.
    {
      kind: 'function',
      identity: ACCEPT_SIGNUP_WITH_WORDS,
      since: SITE_WORDS,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    // The same again with the verified address; it calls the one above.
    {
      kind: 'function',
      identity: ACCEPT_SIGNUP_WITH_ADDRESS,
      since: SIGNUP_ADDRESS,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    // OwnerDb.signupAddressOf reads it. Only the function above writes it.
    {
      kind: 'table',
      identity: 'portal.signup_address',
      since: SIGNUP_ADDRESS,
      grants: [{ grantee: 'ownerRole', privileges: ['SELECT'] }],
    },
    // The same sign-up with the verified address (optional) and the customer's byline; it calls the one above.
    {
      kind: 'function',
      identity: ACCEPT_SIGNUP_WITH_BYLINE,
      since: SIGNUP_BYLINE,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    // Frees the sign-ups nobody approved or paid for in 30 days. Only the owner role's
    // console timer calls it; it takes no argument, so no caller can shorten the term.
    {
      kind: 'function',
      identity: 'portal.expire_signups()',
      since: SIGNUP_EXPIRY,
      until: ERASE_UNAPPROVED,
      grants: [{ grantee: 'ownerRole', privileges: ['EXECUTE'] }],
    },
    // Frees the sign-ups nobody approved or paid for in 30 days, or that asked to be erased, and
    // keeps every tenant the owner approved. Only the owner role's console timer calls it.
    {
      kind: 'function',
      identity: 'portal.expire_signups(pg_catalog.uuid[])',
      since: ERASE_UNAPPROVED,
      grants: [{ grantee: 'ownerRole', privileges: ['EXECUTE'] }],
    },
    // The slots of the held demos, for the owner's list of open holds: the owner's only read of slots.
    {
      kind: 'function',
      identity: 'portal.held_demo_slots(pg_catalog.uuid[])',
      since: DEMO_HOLD,
      grants: [{ grantee: 'ownerRole', privileges: ['EXECUTE'] }],
    },
    // The number of sign-ups waiting, read by the sign-up's cap and by the read-only login the
    // monitoring connects as. No principal of the portal is granted it; the login is given it
    // separately, and may not exist.
    {
      kind: 'function',
      identity: 'portal.signups_waiting()',
      since: SIGNUPS_WAITING,
      grants: [],
    },
    // The erasure's two trigger functions: nobody may call them, PUBLIC's default is revoked.
    {
      kind: 'function',
      identity: 'portal.erasure_owed_settled()',
      since: ERASE_UNAPPROVED,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_request_erasure_owed()',
      since: ERASE_UNAPPROVED,
      grants: [],
    },
    // Erases the records of trials that ended 30 days ago. Only the owner role's console timer
    // calls it; it takes no argument, so no caller can shorten the term.
    {
      kind: 'function',
      identity: 'portal.erase_ended_trials()',
      since: TRIAL_ERASURE,
      grants: [{ grantee: 'ownerRole', privileges: ['EXECUTE'] }],
    },
    // The coded mark of an erased address: a keyed hash, made and read only by the definer functions.
    {
      kind: 'function',
      identity: 'portal.trial_address_mark(pg_catalog.text)',
      since: TRIAL_ERASURE,
      grants: [],
    },
    {
      kind: 'function',
      identity: 'portal.demo_request_erased_mark()',
      since: TRIAL_ERASURE,
      grants: [],
    },
    // The request's own queue place and the five places' taken flags, for the signed-in address only:
    // the front door's one read of the queue (0057). Its row is the request's own.
    {
      kind: 'function',
      identity: 'portal.own_request_queue(pg_catalog.uuid)',
      since: OWN_REQUEST_QUEUE,
      grants: [{ grantee: 'prospectRole', privileges: ['EXECUTE'] }],
    },
    {
      kind: 'schema',
      identity: 'portal',
      since: REGISTER,
      grants: [
        { grantee: 'tenantRole', privileges: ['USAGE'] },
        { grantee: 'ownerRole', privileges: ['USAGE'] },
        { grantee: 'provisionerRole', privileges: ['USAGE'] },
        { grantee: 'prospectRole', privileges: ['USAGE'] },
        { grantee: 'controllerRole', privileges: ['USAGE'] },
        { grantee: 'documentsReaderRole', privileges: ['USAGE'] },
      ],
      added: [
        {
          since: CONTROLLER_FACT,
          grants: [{ grantee: 'provisioningApiRole', privileges: ['USAGE'] }],
        },
      ],
    },
    // TenantDb.ownRegistration, ownKind and scopeForOrganisation read; OwnerDb
    // registerTenant inserts, listTenants and listHealth read. Nothing
    // updates or deletes a registration, so a tenant cannot change its own
    // kind: the tenant role holds SELECT on the table and, from the federation
    // migration, UPDATE on the three federation columns alone (TenantDb.saveFederation).
    {
      kind: 'table',
      identity: 'portal.tenant_register',
      since: REGISTER,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT'] },
      ],
      added: [
        {
          since: CONTROLLER_FACT_FIRST,
          until: CONTROLLER_FACT,
          grants: [
            { grantee: 'provisionerRole', privileges: ['UPDATE'], columns: ['promotion_id'] },
            { grantee: 'controllerRole', privileges: ['SELECT'], columns: ['promotion_id'] },
          ],
        },
        {
          since: CONTROLLER_FACT,
          grants: [
            { grantee: 'ownerRole', privileges: ['UPDATE'], columns: ['promotion_id'] },
            {
              grantee: 'controllerRole',
              privileges: ['SELECT'],
              columns: ['promotion_id', 'demo_id'],
            },
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: ['promotion_id', 'demo_id'],
            },
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: [...CONTROLLER_REGISTER_COLUMNS],
            },
          ],
        },
        // The words the controller titles the site with; the provisioning API's role
        // reads what the controller reads.
        {
          since: SITE_WORDS,
          grants: [
            {
              grantee: 'controllerRole',
              privileges: ['SELECT'],
              columns: ['publication_name', 'tagline'],
            },
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: ['publication_name', 'tagline'],
            },
          ],
        },
        {
          since: FEDERATION,
          grants: [
            {
              grantee: 'tenantRole',
              privileges: ['UPDATE'],
              columns: ['federation_enabled', 'federation_updated_by', 'federation_updated_at'],
            },
          ],
        },
        // OwnerDb sets a tenant's tier, limits, mail identity and placement, and
        // only those columns. The tenant role holds none of them, so a tenant
        // cannot change its own tier, limits or placement.
        {
          since: SETTINGS_MIGRATION,
          grants: [
            {
              grantee: 'ownerRole',
              privileges: ['UPDATE'],
              columns: [
                'tier',
                'limit_storage_mb',
                'limit_monthly_mail',
                'limit_memory_mb',
                'mail_domain',
                'mail_dkim_selector',
                'ring',
                'host',
                'slot',
              ],
            },
          ],
        },
        // OwnerDb sets the facts the controller plans from, and only those
        // columns. The tenant role holds none of them. The controller reads
        // the columns of its plan, the tenant's slug (`tenant_name`) among them,
        // and nothing else: not the Zitadel organisation, the account or the
        // federation switch.
        {
          since: FACTS,
          grants: [
            { grantee: 'ownerRole', privileges: ['UPDATE'], columns: [...REGISTER_FACT_COLUMNS] },
            {
              grantee: 'controllerRole',
              privileges: ['SELECT'],
              columns: [...CONTROLLER_REGISTER_COLUMNS],
            },
          ],
        },
      ],
    },
    // The owner's approvals, append-only. OwnerDb.approveAndPlace inserts what the
    // provisioning API returned and reads it back; the controller reads. No role
    // holds UPDATE or DELETE, and the triggers refuse both to the table's owner too.
    {
      kind: 'table',
      identity: 'portal.approval',
      since: FACTS,
      grants: [
        // INSERT on the four data columns only: who recorded it and when come
        // from the column defaults, so no writer can set them.
        {
          grantee: 'ownerRole',
          privileges: ['INSERT'],
          columns: ['approval_id', 'tenant_id', 'approved_at', 'scopes'],
        },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
        { grantee: 'controllerRole', privileges: ['SELECT'] },
      ],
      added: [
        {
          since: CONTROLLER_FACT,
          grants: [{ grantee: 'provisioningApiRole', privileges: ['SELECT'] }],
        },
      ],
    },
    // The owner's safety reports, append-only. OwnerDb.recordSafetyReport inserts the
    // four data columns; the database sets the id, the time written and the login. No
    // role holds UPDATE or DELETE, and the triggers refuse both to the table's owner too.
    // The owner role reads five columns (0052), not the login or the id.
    {
      kind: 'table',
      identity: 'portal.safety_report',
      since: SAFETY_REPORT,
      grants: [
        {
          grantee: 'ownerRole',
          privileges: ['INSERT'],
          columns: ['site_label', 'item_number', 'outcome', 'report_made_at'],
        },
      ],
      added: [
        {
          since: SAFETY_REPORT_OWNER_READ,
          grants: [
            {
              grantee: 'ownerRole',
              privileges: ['SELECT'],
              columns: ['site_label', 'item_number', 'outcome', 'report_made_at', 'recorded_at'],
            },
          ],
        },
      ],
    },
    // The history of every settings and placement change. Written only by the
    // register's trigger, which runs as the table's owner: no role holds INSERT,
    // UPDATE or DELETE, and the tenant role holds nothing at all. OwnerDb.historyOf
    // reads one tenant's history.
    {
      kind: 'table',
      identity: 'portal.tenant_history',
      since: SETTINGS_MIGRATION,
      grants: [{ grantee: 'ownerRole', privileges: ['SELECT'] }],
    },
    // TenantDb reads its own account through its register row; OwnerDb
    // registerTenant inserts the account a new tenant belongs to, and
    // listAccounts reads. Nothing updates or deletes an account, and a tenant
    // holds SELECT alone.
    {
      kind: 'table',
      identity: 'portal.account',
      since: ACCOUNT,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT'] },
      ],
    },
    // TenantDb.ownHealth reads; OwnerDb.recordReading inserts and, through
    // FOR UPDATE and ON CONFLICT DO UPDATE, updates. Nothing deletes.
    {
      kind: 'table',
      identity: 'portal.health_reading',
      since: HEALTH,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT', 'UPDATE'] },
      ],
    },
    // The controller's marks. Append-only: the controller inserts by column (never the
    // id or the time), the owner login reads to say why a move failed, the lifecycle
    // worker reads what it acts on, nothing updates or deletes, and no tenant role holds it.
    {
      kind: 'table',
      identity: 'portal.controller_fact',
      since: CONTROLLER_FACT_FIRST,
      earlier: {
        until: CONTROLLER_FACT,
        grants: [
          { grantee: 'controllerRole', privileges: ['INSERT'] },
          {
            grantee: 'provisionerRole',
            privileges: ['SELECT'],
            columns: ['fact_id', 'kind', 'request_id', 'hostname', 'recorded_at'],
          },
        ],
      },
      grants: [
        {
          grantee: 'controllerRole',
          privileges: ['INSERT'],
          columns: ['kind', 'request_id', 'approval_id', 'step', 'reason', 'hostname'],
        },
        {
          grantee: 'controllerRole',
          privileges: ['SELECT'],
          columns: ['kind', 'request_id', 'approval_id'],
        },
        {
          grantee: 'provisioningApiRole',
          privileges: ['SELECT'],
          columns: ['kind', 'request_id', 'approval_id'],
        },
        {
          grantee: 'ownerRole',
          privileges: ['SELECT'],
          columns: ['kind', 'request_id', 'approval_id', 'step', 'reason'],
        },
        {
          grantee: 'provisionerRole',
          privileges: ['SELECT'],
          columns: ['fact_id', 'kind', 'request_id', 'hostname', 'recorded_at'],
        },
      ],
    },
    // The customer's hold on a trial with an upgrade request open. Append-only: the customer's login
    // writes a hold and its release, and reads its own holds to find an open one; the sweep's login
    // reads which demos are held. Nothing updates or deletes, and the owner login holds nothing.
    {
      kind: 'table',
      identity: 'portal.demo_upgrade_hold',
      since: DEMO_HOLD,
      grants: [
        {
          grantee: 'tenantRole',
          privileges: ['INSERT'],
          columns: ['hold_event_id', 'hold_id', 'demo_id', 'tenant_id', 'kind', 'reason'],
        },
        {
          grantee: 'tenantRole',
          privileges: ['SELECT'],
          columns: ['hold_event_id', 'hold_id', 'demo_id', 'tenant_id', 'kind'],
        },
        {
          grantee: 'provisionerRole',
          privileges: ['SELECT'],
          columns: ['hold_id', 'demo_id', 'kind'],
        },
        {
          grantee: 'ownerRole',
          privileges: ['SELECT'],
          columns: ['hold_id', 'demo_id', 'tenant_id', 'kind', 'recorded_at'],
        },
      ],
    },
    // The approvals of a move. The portal service (the owner role) writes a row and ends
    // it; the controller reads what was approved; the worker reads which demo a request names.
    {
      kind: 'table',
      identity: 'portal.move_approval',
      since: CONTROLLER_FACT_FIRST,
      earlier: {
        until: CONTROLLER_FACT,
        grants: [
          {
            grantee: 'controllerRole',
            privileges: ['SELECT'],
            columns: [
              'approval_id',
              'request_id',
              'tenant_id',
              'demo_name',
              'state',
              'consent_recorded_at',
              'approved_at',
              'signature',
            ],
          },
          {
            grantee: 'provisionerRole',
            privileges: ['SELECT'],
            columns: ['request_id', 'demo_name', 'state'],
          },
          { grantee: 'ownerRole', privileges: ['INSERT'] },
          {
            grantee: 'ownerRole',
            privileges: ['SELECT'],
            columns: ['approval_id', 'request_id', 'state', 'consent_recorded_at'],
          },
          {
            grantee: 'ownerRole',
            privileges: ['UPDATE'],
            columns: ['state', 'consent_recorded_at'],
          },
        ],
      },
      grants: [
        {
          grantee: 'controllerRole',
          privileges: ['SELECT'],
          columns: [
            'approval_id',
            'request_id',
            'demo_id',
            'consent_id',
            'consent_recorded_at',
            'consent_wording_version',
            'approved_at',
            'expires_at',
            'signature',
            'state',
          ],
        },
        {
          grantee: 'provisioningApiRole',
          privileges: ['SELECT'],
          columns: [
            'approval_id',
            'request_id',
            'demo_id',
            'consent_id',
            'consent_recorded_at',
            'consent_wording_version',
            'approved_at',
            'expires_at',
            'signature',
            'state',
          ],
        },
        { grantee: 'provisionerRole', privileges: ['SELECT'], columns: ['request_id', 'demo_id'] },
        {
          grantee: 'ownerRole',
          privileges: ['INSERT'],
          columns: [
            'approval_id',
            'request_id',
            'tenant_id',
            'demo_id',
            'consent_id',
            'consent_recorded_at',
            'consent_wording_version',
            'approved_at',
            'expires_at',
            'signature',
            'state',
          ],
        },
        {
          grantee: 'ownerRole',
          privileges: ['SELECT'],
          columns: ['approval_id', 'request_id', 'tenant_id', 'state'],
        },
        { grantee: 'ownerRole', privileges: ['UPDATE'], columns: ['state'] },
      ],
      added: [
        {
          since: DEMO_REMINDER,
          grants: [{ grantee: 'provisionerRole', privileges: ['SELECT'], columns: ['state'] }],
        },
      ],
    },
    // TenantDb.ownSupportAccess reads; OwnerDb.recordSupportAccess inserts and,
    // through ON CONFLICT DO UPDATE, updates. The tenant role holds SELECT
    // alone, so nothing a tenant does can write what the page shows. Nothing
    // deletes a reading.
    {
      kind: 'table',
      identity: 'portal.support_access_reading',
      since: SUPPORT_ACCESS,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT', 'UPDATE'] },
      ],
    },
    // TenantDb.requestSupportAccess inserts the tenant's own open row (one open
    // per tenant, by a partial unique index) and ownSupportRequest reads the
    // latest; OwnerDb.listSupportRequests reads and
    // markSupportRequestDealtWith updates the status. The tenant role holds no
    // UPDATE, so it cannot change its own status. Nothing deletes a request,
    // and the table has no column that holds text.
    {
      kind: 'table',
      identity: 'portal.support_access_request',
      since: SUPPORT_ACCESS,
      grants: [
        { grantee: 'tenantRole', privileges: ['INSERT', 'SELECT'] },
        { grantee: 'ownerRole', privileges: ['SELECT', 'UPDATE'] },
      ],
    },
    // TenantDb.ownBilling reads; OwnerDb.setPaymentState and
    // setBillingReference insert and, through ON CONFLICT DO UPDATE, update,
    // and billingOf, listBilling and listOverdue read. The tenant role holds
    // SELECT alone, so a tenant cannot mark itself paid. Nothing deletes a
    // record, and the table has no column that holds free text or card data.
    {
      kind: 'table',
      identity: 'portal.tenant_billing',
      since: TENANT_BILLING,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT', 'UPDATE'] },
      ],
    },
    // TenantDb.requestOwnErasure inserts the tenant's one row (its primary key
    // is the tenant, so a second request records nothing) and ownErasure reads
    // it; OwnerDb.listErasureRequests reads and recordKeyDestroyed updates the
    // status. The tenant role holds no UPDATE, so it cannot mark its own key
    // destroyed. Nothing deletes a request, and the table has no column that
    // holds text.
    {
      kind: 'table',
      identity: 'portal.tenant_erasure_request',
      since: TENANT_ERASURE,
      grants: [
        { grantee: 'tenantRole', privileges: ['INSERT', 'SELECT'] },
        { grantee: 'ownerRole', privileges: ['SELECT', 'UPDATE'] },
      ],
    },
    // TenantDb.recordProfessionalEnquiry inserts one row per enquiry the portal
    // sent, for the bound tenant; OwnerDb.countProfessionalEnquiries counts them.
    // Nothing updates or deletes a row, and the table holds no text.
    {
      kind: 'table',
      identity: 'portal.professional_enquiry',
      since: PROFESSIONAL_ENQUIRY,
      grants: [
        { grantee: 'tenantRole', privileges: ['INSERT'] },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
    },
    // TenantDb reads the published versions; OwnerDb.publishDocument inserts
    // and reads. Nothing updates or deletes a version, so what a tenant
    // accepted cannot change under it.
    {
      kind: 'table',
      identity: 'portal.document_version',
      since: DOCUMENTS,
      grants: [
        { grantee: 'tenantRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['INSERT', 'SELECT'] },
      ],
      // The documents gate reads the versions in force. They hold no tenant's data.
      added: [
        {
          since: DOCUMENTS_READER,
          grants: [{ grantee: 'documentsReaderRole', privileges: ['SELECT'] }],
        },
      ],
    },
    // TenantDb.acceptDocument inserts and reads the tenant's own acceptances;
    // the owner reads. Nothing updates or deletes an acceptance.
    {
      kind: 'table',
      identity: 'portal.document_acceptance',
      since: DOCUMENTS,
      grants: [
        { grantee: 'tenantRole', privileges: ['INSERT', 'SELECT'] },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
      // The documents gate reads which version of which document each tenant accepted, and
      // not who accepted it or when: three columns, and no more.
      added: [
        {
          since: DOCUMENTS_READER,
          grants: [
            {
              grantee: 'documentsReaderRole',
              privileges: ['SELECT'],
              columns: ['tenant_id', 'kind', 'version'],
            },
          ],
        },
      ],
    },
    // TenantDb.moderationSettings reads and saveModerationSettings inserts
    // and, through ON CONFLICT DO UPDATE, updates the tenant's own rows. The
    // owner role reads nothing here yet; nothing deletes a setting.
    {
      kind: 'table',
      identity: 'portal.moderation_setting',
      since: MODERATION,
      grants: [{ grantee: 'tenantRole', privileges: ['INSERT', 'SELECT', 'UPDATE'] }],
    },
    // TenantDb.holdItem inserts, and holdItem, moderationItems and
    // moderationItem read, the tenant's own queue items. Nothing updates or
    // deletes an item yet, and the owner role reads nothing here.
    {
      kind: 'table',
      identity: 'portal.moderation_item',
      since: QUEUE,
      grants: [{ grantee: 'tenantRole', privileges: ['INSERT', 'SELECT'] }],
    },
    // TenantDb.requestCustomDomain inserts and reads the tenant's own requests,
    // connectCustomDomain deletes the request it turns into a connection and
    // removeCustomDomain deletes one. Nothing updates a request. The owner role
    // reads nothing here yet.
    {
      kind: 'table',
      identity: 'portal.custom_domain_request',
      since: CUSTOM_DOMAIN,
      grants: [{ grantee: 'tenantRole', privileges: ['DELETE', 'INSERT', 'SELECT'] }],
    },
    // TenantDb.connectCustomDomain inserts and customDomains reads the tenant's
    // own connections; removeCustomDomain deletes one. Nothing updates a
    // connection. The owner role reads nothing here yet.
    {
      kind: 'table',
      identity: 'portal.connected_domain',
      since: CUSTOM_DOMAIN,
      grants: [{ grantee: 'tenantRole', privileges: ['DELETE', 'INSERT', 'SELECT'] }],
      // The controller reads which names serve which tenant, and not when they were connected.
      added: [
        {
          since: FACTS,
          grants: [
            { grantee: 'controllerRole', privileges: ['SELECT'], columns: ['fqdn', 'tenant_id'] },
          ],
        },
        {
          since: CONTROLLER_FACT,
          grants: [
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: ['fqdn', 'tenant_id'],
            },
          ],
        },
      ],
    },
    // ProvisionerDb appends events and reads the latest to decide the next;
    // OwnerDb.listDemos and demoHistory read. No role updates or deletes an
    // event: the history is the record, and the tenant role holds nothing.
    // The provisioner's INSERT is by column and leaves out recorded_at, so the
    // database's clock stamps every event and a raw-SQL writer cannot backdate
    // one (the term_set check ties the term it issues to that stamp).
    {
      kind: 'table',
      identity: 'portal.demo_state_event',
      since: DEMO_LIFECYCLE,
      grants: [
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
        {
          grantee: 'provisionerRole',
          privileges: ['INSERT'],
          columns: [
            'demo_id',
            'sequence',
            'previous_sequence',
            'from_state',
            'to_state',
            'lease_issued_at',
            'lease_ends_at',
            'extension_days',
          ],
        },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
      added: [
        {
          since: CUSTOMER_READ,
          grants: [
            {
              grantee: 'prospectRole',
              privileges: ['SELECT'],
              columns: ['demo_id', 'sequence', 'to_state', 'lease_ends_at'],
            },
          ],
        },
      ],
    },
    // ProvisionerDb.allocateHostname inserts; OwnerDb.listHostnames reads. The
    // register is append-only by grant: no role may update or delete a row.
    // INSERT is by column and leaves out allocated_at, which the database sets.
    {
      kind: 'table',
      identity: 'portal.hostname_register',
      since: DEMO_LIFECYCLE,
      grants: [
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
        { grantee: 'provisionerRole', privileges: ['INSERT'], columns: ['demo_id', 'label'] },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
      added: [
        {
          since: CONTROLLER_FACT,
          grants: [
            { grantee: 'controllerRole', privileges: ['SELECT'], columns: ['demo_id', 'label'] },
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: ['demo_id', 'label'],
            },
          ],
        },
        {
          since: CUSTOMER_READ,
          grants: [
            { grantee: 'prospectRole', privileges: ['SELECT'], columns: ['demo_id', 'label'] },
          ],
        },
      ],
    },
    // ProvisionerDb.retireHostname inserts; a retirement is a row, never an
    // edit of the register. OwnerDb.listHostnames reads. INSERT is by column and
    // leaves out retired_at, which the database sets.
    {
      kind: 'table',
      identity: 'portal.hostname_retirement',
      since: DEMO_LIFECYCLE,
      grants: [
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
        { grantee: 'provisionerRole', privileges: ['INSERT'], columns: ['label'] },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
    },
    // ProvisionerDb.bindSlot inserts the slot a reconciled demo holds, once, by
    // column (bound_at is the database's). The reaper reads it, through the same
    // role, and deletes a row only after its demo is PURGED. Nothing else may
    // update or delete it.
    {
      kind: 'table',
      identity: 'portal.demo_slot_binding',
      since: DEMO_SLOT,
      grants: [
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
        { grantee: 'provisionerRole', privileges: ['INSERT'], columns: ['demo_id', 'slot'] },
        { grantee: 'provisionerRole', privileges: ['DELETE'] },
      ],
      added: [
        {
          since: CONTROLLER_FACT_FIRST,
          grants: [
            { grantee: 'controllerRole', privileges: ['SELECT'], columns: ['demo_id', 'slot'] },
          ],
        },
        {
          since: CONTROLLER_FACT,
          grants: [
            {
              grantee: 'provisioningApiRole',
              privileges: ['SELECT'],
              columns: ['demo_id', 'slot'],
            },
          ],
        },
      ],
    },
    // ProspectDb.submit inserts. ProspectDb.ownRequest reads once the status
    // migration has given the front door SELECT on the three columns a status
    // page shows, and the table's row policy shows it only the row whose
    // address the transaction bound; it cannot change a request or remove one.
    // The grant is by column because a session on the front door's connection
    // can set the address the policy reads: a compromised front door could
    // then read any row it can name an address for, and the columns it holds
    // are all it could read from it. The address, the subject, the wording and
    // the answers are not among them. ProvisionerDb.request and
    // OwnerDb.listRequests read. No role updates or deletes a request.
    {
      kind: 'table',
      identity: 'portal.demo_request',
      since: DEMO_REQUEST,
      grants: [
        { grantee: 'prospectRole', privileges: ['INSERT'] },
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
        { grantee: 'ownerRole', privileges: ['SELECT'] },
      ],
      added: [
        { since: STATUS_READ, grants: [{ grantee: 'prospectRole', ...STATUS_COLUMNS }] },
        // The customer's own read of the address its demo's request holds (0049), used by the
        // policies on the state and the label, which read it through a subquery.
        {
          since: CUSTOMER_READ,
          grants: [
            { grantee: 'prospectRole', privileges: ['SELECT'], columns: ['verified_address'] },
          ],
        },
        // The lifecycle worker clears claim_open, and only that: the column grant
        // and the row policy's WITH CHECK (claim_open = false) allow nothing else.
        {
          since: OPEN_CLAIM,
          grants: [{ grantee: 'provisionerRole', privileges: ['UPDATE'], columns: ['claim_open'] }],
        },
      ],
    },
    // ProspectDb.requestExtension inserts, and the table's row policy admits
    // the insert only for the demo whose request holds the address the
    // transaction bound. ProvisionerDb.extensionRequest and grantExtension
    // read. No role updates or deletes a request, so the consent recorded
    // with it cannot be altered.
    {
      kind: 'table',
      identity: 'portal.demo_extension_request',
      since: DEMO_EXTENSION,
      grants: [
        { grantee: 'prospectRole', privileges: ['INSERT'] },
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
      ],
    },
    // ProspectDb.requestEnd inserts, and the table's row policy admits the
    // insert only for the demo whose request holds the address the transaction
    // bound. ProvisionerDb.endRequested and endAtRequest read. No role updates
    // or deletes a request, so a recorded end cannot be taken back or altered.
    {
      kind: 'table',
      identity: 'portal.demo_end_request',
      since: DEMO_END,
      grants: [
        { grantee: 'prospectRole', privileges: ['INSERT'] },
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
      ],
    },
    // The owner's login records a stop from the admin screen, and only the
    // stop worker reads it; the provisioner reads it too. No role updates or
    // deletes a stop, so a recorded stop cannot be taken back or altered.
    {
      kind: 'table',
      identity: 'portal.demo_stop_request',
      since: DEMO_STOP,
      grants: [
        { grantee: 'ownerRole', privileges: ['INSERT'] },
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
      ],
    },
    // The owner's login gives a trial no end date from the admin screen and reads which have
    // one; the reaper's role reads it. No role updates or deletes a row.
    {
      kind: 'table',
      identity: 'portal.demo_open_term',
      since: DEMO_OPEN_TERM,
      grants: [
        { grantee: 'ownerRole', privileges: ['SELECT', 'INSERT'] },
        { grantee: 'provisionerRole', privileges: ['SELECT'] },
      ],
      added: [
        {
          since: OPEN_TERM_FRONT_DOOR,
          grants: [{ grantee: 'prospectRole', privileges: ['SELECT'], columns: ['demo_id'] }],
        },
      ],
    },
    // The trial reminder sweep's claim: the worker inserts a row before it sends, and deletes it
    // when the send fails. Only the worker's role touches it.
    {
      kind: 'table',
      identity: 'portal.demo_reminder',
      since: DEMO_REMINDER,
      grants: [{ grantee: 'provisionerRole', privileges: ['SELECT', 'INSERT', 'DELETE'] }],
    },
    // The ended-trial sweep's claim: the worker inserts a row before it sends, and deletes it
    // when the send fails. Only the worker's role touches it.
    {
      kind: 'table',
      identity: 'portal.demo_ended_mail',
      since: DEMO_ENDED_MAIL,
      grants: [{ grantee: 'provisionerRole', privileges: ['SELECT', 'INSERT', 'DELETE'] }],
    },
    // ProspectDb.requestAccount inserts and can read nothing back, so the front
    // door cannot be made to say who has asked. No other role holds anything on it.
    {
      kind: 'table',
      identity: 'portal.account_request',
      since: ACCOUNT_REQUEST,
      grants: [{ grantee: 'prospectRole', privileges: ['INSERT'] }],
    },
    // What is still owed to a customer who asked to erase their records. No visitor-facing
    // role holds anything on it; the owner role reads it, and only the definer functions write.
    {
      kind: 'table',
      identity: 'portal.erasure_owed',
      since: ERASE_UNAPPROVED,
      grants: [{ grantee: 'ownerRole', privileges: ['SELECT'] }],
    },
    // OwnerDb.trialErasures reads the counts. Only the function above writes them.
    {
      kind: 'table',
      identity: 'portal.trial_erasure_day',
      since: TRIAL_ERASURE,
      grants: [{ grantee: 'ownerRole', privileges: ['SELECT'] }],
    },
    // The key of the coded marks and the marks themselves: no role is granted anything on them.
    {
      kind: 'table',
      identity: 'portal.trial_mark_key',
      since: TRIAL_ERASURE,
      grants: [],
    },
    {
      kind: 'table',
      identity: 'portal.trial_erasure_mark',
      since: TRIAL_ERASURE,
      grants: [],
    },
  ];
}

/** Whether row security is on, and forced on the owner. `enabledFrom` is the migration that turns it on. */
export interface RowSecurity {
  enabled: boolean;
  forced: boolean;
  enabledFrom?: string;
}

/** Whether the manifest expects row security on once the migrations in `applied` are in. */
export function rowSecurityEnabled(want: RowSecurity, applied: readonly string[]): boolean {
  return want.enabled && (want.enabledFrom === undefined || applied.includes(want.enabledFrom));
}

/** Row security on each manifest table, exactly (M08). */
export const ROW_SECURITY: Record<string, RowSecurity> = {
  'portal.tenant_register': { enabled: true, forced: false },
  'portal.account': { enabled: true, forced: false },
  'portal.tenant_history': { enabled: true, forced: false },
  'portal.approval': { enabled: true, forced: false },
  'portal.safety_report': { enabled: true, forced: false },
  'portal.health_reading': { enabled: true, forced: false },
  'portal.support_access_reading': { enabled: true, forced: false },
  'portal.support_access_request': { enabled: true, forced: false },
  'portal.professional_enquiry': { enabled: true, forced: false },
  'portal.tenant_billing': { enabled: true, forced: false },
  'portal.tenant_erasure_request': { enabled: true, forced: false },
  'portal.document_version': { enabled: false, forced: false },
  'portal.document_acceptance': { enabled: true, forced: false },
  'portal.moderation_setting': { enabled: true, forced: false },
  'portal.moderation_item': { enabled: true, forced: false },
  'portal.custom_domain_request': { enabled: true, forced: false },
  'portal.connected_domain': { enabled: true, forced: false },
  // Row security is switched on by the customer read's migration (0049), which also gives each
  // existing reader of these tables a policy that admits what it read before: the provisioner,
  // the controller and the provisioning API. The owner role bypasses row security by attribute.
  'portal.demo_state_event': { enabled: true, forced: false, enabledFrom: CUSTOMER_READ },
  'portal.hostname_register': { enabled: true, forced: false, enabledFrom: CUSTOMER_READ },
  'portal.hostname_retirement': { enabled: false, forced: false },
  // Off until the status migration turns it on: a server held back verifies.
  'portal.demo_request': { enabled: true, forced: false, enabledFrom: STATUS_READ },
  'portal.demo_extension_request': { enabled: true, forced: false },
  'portal.demo_slot_binding': { enabled: false, forced: false },
  'portal.controller_fact': { enabled: false, forced: false },
  'portal.move_approval': { enabled: true, forced: false },
  'portal.demo_end_request': { enabled: true, forced: false },
  'portal.demo_stop_request': { enabled: true, forced: false },
  'portal.demo_open_term': { enabled: true, forced: false },
  'portal.demo_reminder': { enabled: true, forced: false },
  'portal.demo_ended_mail': { enabled: true, forced: false },
  // One role may insert and none may read: there is no row to keep from anyone.
  'portal.account_request': { enabled: false, forced: false },
  'portal.erasure_owed': { enabled: false, forced: false },
  'portal.signup_address': { enabled: true, forced: false },
  'portal.demo_upgrade_hold': { enabled: true, forced: false },
  // Counts by day: no row is anybody's.
  'portal.trial_erasure_day': { enabled: false, forced: false },
  'portal.trial_mark_key': { enabled: false, forced: false },
  'portal.trial_erasure_mark': { enabled: false, forced: false },
  'drizzle.__drizzle_migrations': { enabled: false, forced: false },
};

/**
 * The definition of each manifest function (M09): a SHA-256 of `prosrc` and
 * the attributes that decide how it runs. `definer` marks the only functions
 * that may run with their owner's rights (M10): the history trigger, which
 * writes a table no portal role may write. Any other such function is an extra.
 */
export const FUNCTIONS: Record<
  string,
  {
    since: string;
    /** The migration that drops the function. */
    until?: string;
    fingerprint: string;
    definer?: true;
    /** A later migration that replaced the body: once applied, its fingerprint is the one expected. */
    revised?: readonly { since: string; fingerprint: string }[];
  }
> = {
  'portal.controller_fact_approval_live()': {
    since: CONTROLLER_FACT_FIRST,
    until: CONTROLLER_FACT,
    fingerprint:
      'src=7cf04994e634d4076f54d33dd2948d57161a75cd0e010b8a8d628b14fae96af4 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.controller_fact_insert_guard()': {
    since: CONTROLLER_FACT,
    fingerprint:
      'src=d37c4766fd929e0c4f7aaae4e3c9429f1e0a1f2355f1ee111711f4965f7a0fc8 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.controller_fact_frozen()': {
    since: CONTROLLER_FACT,
    fingerprint:
      'src=8ea44a84e15ec76bdd46b9d61099c7011917950513a428cb86a010f0997e3c0c lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.move_approval_guard()': {
    since: CONTROLLER_FACT,
    fingerprint:
      'src=248eb527da621f742982e0e194aeeba98796827538063c350b427edf9f37e5a3 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.move_approval_stop_guard()': {
    since: DEMO_STOP_APPROVAL,
    definer: true,
    fingerprint:
      'src=638610426ce20347c010aeca125061dbbfeaeadea11f7881f162d6d25b948597 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.tenant_register_promotion_guard()': {
    since: CONTROLLER_FACT,
    fingerprint:
      'src=c803d84cde6b56e2c1fc7912aa1ad8b77f4a4d46e2d5f1ff26f8e04b58fb5a75 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.tenant_register_demo_link()': {
    since: CONTROLLER_FACT,
    definer: true,
    fingerprint:
      'src=8d16e6b1f63ab70b03d117adc4cd02fd505c2b79fac6bf702b9f0601d86cd3d8 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: SIGNUP_RUNNING_TRIAL,
        fingerprint:
          'src=7ee5d4d6cdd9b7d25c0673adcf0a1a4b14a3c972d59c9d23f263d3a272ef25a5 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: PROMOTED_TRIAL_NAME,
        fingerprint:
          'src=096c2d8ecfee3d03c99fac8f3291b93cf0d72312216b3a7099e18d68540c7a9d lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.demo_upgrade_hold_guard()': {
    since: DEMO_HOLD,
    definer: true,
    fingerprint:
      'src=a34e2fd9463461bee5a4fb5c4dfc3267859f081e6f2dddb125317ce7c0f683d4 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: DEMO_HOLD_STOP,
        fingerprint:
          'src=236f24cfae958cd11789cfd66a2cc5356e73df107b4bf4034c8556dbd55bd934 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.demo_upgrade_hold_frozen()': {
    since: DEMO_HOLD,
    fingerprint:
      'src=3f5400230282682f633c8cbcd63c277d9a468ea6b81e3163577d253d8b083256 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=null',
  },
  'portal.demo_upgrade_hold_release_on_promotion()': {
    since: DEMO_HOLD,
    definer: true,
    fingerprint:
      'src=f2068fcc1f8abd08a3af22517d98c663d491636203cb6cbd19b9bddfff4dee0d lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.demo_end_request_held_guard()': {
    since: DEMO_HOLD,
    definer: true,
    fingerprint:
      'src=f8e6368a041c99b461cd5204fa8061fdf3c9f05d5b3d319205220ce451bf27cf lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'public.bound_tenant()': {
    since: FIRST,
    fingerprint:
      'src=7d82506fa89603930a12b58a28fd2d2441ee34e75cda70dfcb49be9fd19a4961 lang=plpgsql ' +
      'volatile=s secdef=false leakproof=false config=null',
  },
  'public.bound_organisation()': {
    since: FIRST,
    fingerprint:
      'src=9eab2b396e407b7655f4ee175b776f08baf64140c416fa6e04564a12a2ed560c lang=sql ' +
      'volatile=s secdef=false leakproof=false config=null',
  },
  'portal.record_tenant_register_history()': {
    since: HISTORY_TRIGGER,
    definer: true,
    fingerprint:
      'src=75bf7344a0f287df4d23fd66db54a478b107a845fdf9c412f621b0e1ae0188ca lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: FACTS_TRIGGERS,
        fingerprint:
          'src=66844ef3775f0fc222198df8cc91431dc8011e6f55016a3c7c644c8f244241f6 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.refuse_approval_change()': {
    since: FACTS_TRIGGERS,
    fingerprint:
      'src=9e8819991a111147654bad26c134757d1ae983dc41db0be1b3ccc7f165f8e7c4 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.refuse_safety_report_change()': {
    since: SAFETY_REPORT,
    fingerprint:
      'src=0b5cf011a720bc96e6624363e79835b03ba87c67d91a3d91f42addb8deb36c23 lang=plpgsql ' +
      'volatile=v secdef=false leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.refuse_second_active_demo()': {
    since: ONE_ACTIVE_DEMO,
    definer: true,
    fingerprint:
      'src=0f7fd5fffb95a1df77c916d73212f82fa674dcf706dcdb8daa95038e5d0c39ca lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.erase_tenant_history(pg_catalog.uuid)': {
    since: ERASURE_HISTORY,
    definer: true,
    fingerprint:
      'src=d73a1489b4134c8042fd2881fff68df788b7783d51dd563bc1fd931671f51179 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: TENANT_SIGNUP,
        fingerprint:
          'src=6c0278a1e473843a724357438e7f1d7762d3626603ea82c9e622df0fe358d139 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: SITE_WORDS,
        fingerprint:
          'src=1461f1f2886a1d6f51ac75a5e495559558a6e37c51eb4219204d7bcf94d37be6 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: SIGNUP_ADDRESS,
        fingerprint:
          'src=6b914730d6e0219e7356762556adcc77b274c32f5fdad3c7dceefabb6a1e0d77 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: SIGNUP_BYLINE,
        fingerprint:
          'src=b56dc5a92c4ba98545cb71558901bb9d44c1d02e587c10f7d2b5be08151a81f9 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.name_skeleton(pg_catalog.text)': {
    since: TENANT_SIGNUP,
    fingerprint:
      'src=200bd0508f7678edbc47dd10797bdae8b58ee1320cde7514c4a0ffd7b3349ce9 lang=sql ' +
      'volatile=i secdef=false leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  [ACCEPT_SIGNUP_WITH_ADDRESS]: {
    since: SIGNUP_ADDRESS,
    definer: true,
    fingerprint:
      'src=183e9cb5c8b50c41bc442640e27b418eb7ccdb3812b9a1476126b71e87fcb21c lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.accept_signup(pg_catalog.text,pg_catalog.text)': {
    since: TENANT_SIGNUP,
    definer: true,
    fingerprint:
      'src=f2a930953026a2a360bd86d071640e87f996b5a23da9d54d0586615d0edb3eec lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: SIGNUP_RESERVED,
        fingerprint:
          'src=ebb1b865251e547860062821a023d52d885366ab7a6df28cab532932c650df16 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: ERASE_UNAPPROVED,
        fingerprint:
          'src=89dafffde88fd4bafc6f2ce47d43914097b5641dd25805953cc4aa9dcb4a1b6f lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
      {
        since: SIGNUPS_WAITING,
        fingerprint:
          'src=12db0b8e87723e2eff0b68b946209a41e6eb1edb165ea8a75fce3ba0ccd7b00a lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.organisation_account_id()': {
    since: ORG_ON_ACCOUNT,
    definer: true,
    fingerprint:
      'src=49ed8d0ab6b4ba8c2aadf78fe247c83092930375802d271265b212253306d49a lang=sql ' +
      'volatile=s secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.signups_waiting()': {
    since: SIGNUPS_WAITING,
    definer: true,
    fingerprint:
      'src=630d37e3b6bcdd835897e7ec7516c833fb60b0be9375ded1a05c274d8d134de3 lang=sql ' +
      'volatile=s secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  [ACCEPT_SIGNUP_WITH_WORDS]: {
    since: SITE_WORDS,
    definer: true,
    fingerprint:
      'src=3f79a23ed62b70e4935116c93bdf800daae9027bdb07d1cfba55714cb99a838b lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: PROMOTED_TRIAL_NAME,
        fingerprint:
          'src=26ae017254abe51329800fe1526e049c7cfb731ee9eff8b87d718bec26df9cbb lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  [ACCEPT_SIGNUP_WITH_BYLINE]: {
    since: SIGNUP_BYLINE,
    definer: true,
    fingerprint:
      'src=febff4db5a33e5fd8608fae487a646136dba671ce7d4d475bf9e95b2ed72305d lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.held_demo_slots(pg_catalog.uuid[])': {
    since: DEMO_HOLD,
    definer: true,
    fingerprint:
      'src=3d7887d1b958c63bf5263c9a4b02d212346c2e9b4bcb4b7281dbec8e256e7ea9 lang=sql ' +
      'volatile=s secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.expire_signups(pg_catalog.uuid[])': {
    since: ERASE_UNAPPROVED,
    definer: true,
    fingerprint:
      'src=7aad67764553de2501fdecb37cfe36498336018ed2fc64511149147c3ddbabc1 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    // 0040 lets a sign-up with a hold be let go: its hold rows are deleted by the sweep.
    revised: [
      {
        since: DEMO_HOLD,
        fingerprint:
          'src=42045505ba7ba416c754b3f3c265f3cce7f1e11aef529271d69c4b4184046623 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.erasure_owed_settled()': {
    since: ERASE_UNAPPROVED,
    definer: true,
    fingerprint:
      'src=7680c510341cf6dd6721dbdf0eb47f8d46490fb33e6713dc2c14fbaafe6700d2 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.demo_request_erasure_owed()': {
    since: ERASE_UNAPPROVED,
    definer: true,
    fingerprint:
      'src=72dce724de594c30165f1613490a1134056a1b31762cb12c77da908347ba5d1e lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.expire_signups()': {
    since: SIGNUP_EXPIRY,
    until: ERASE_UNAPPROVED,
    definer: true,
    fingerprint:
      'src=48d2cfdf4903b5ae26296fe812f4f9705655888b49d1c78b80b3f73d21fb5bb1 lang=plpgsql volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
    revised: [
      {
        since: SIGNUP_EXPIRY_OWN_RECORDS,
        fingerprint:
          'src=eb4847c055acf2b2f68405b068cd96c4d163100c4a7829217072f192bffb58f7 lang=plpgsql ' +
          'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
      },
    ],
  },
  'portal.erase_ended_trials()': {
    since: TRIAL_ERASURE,
    definer: true,
    fingerprint:
      'src=58374b868bc085544cf6154c805dca1d37459225da8943959bb8fe7fe83d57f3 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.trial_address_mark(pg_catalog.text)': {
    since: TRIAL_ERASURE,
    definer: true,
    fingerprint:
      'src=8e5eab45828a6d28214c56ca04be426ab3679b262387cb20abe54e2326e075fb lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.demo_request_erased_mark()': {
    since: TRIAL_ERASURE,
    definer: true,
    fingerprint:
      'src=c006fda608ea6b6d1341bb229c6dc25645d3b83ca6918a3423c5612a5b67a886 lang=plpgsql ' +
      'volatile=v secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'portal.own_request_queue(pg_catalog.uuid)': {
    since: OWN_REQUEST_QUEUE,
    definer: true,
    fingerprint:
      'src=10aa162c39120fe35472da5392b2801eadc5013ef3f674c27dc7c923bb6a7f96 lang=sql ' +
      'volatile=s secdef=true leakproof=false config=search_path=pg_catalog, pg_temp',
  },
  'public.bound_address()': {
    since: STATUS_READ,
    fingerprint:
      'src=f5c5ee9694e97ebc88efc6da944e52f3fb2ff7a66ea2dc62526e88ed93e82bf6 lang=sql ' +
      'volatile=s secdef=false leakproof=false config=null',
  },
};

/**
 * The indexes the manifest names that no constraint backs. Every other index
 * on a manifest table is an extra (M25); an index named here is accepted as
 * the catch-all's own, and its definition is still pinned line by line in
 * `TABLE_SHAPES` (M21).
 */
export interface NamedIndex {
  identity: string;
  since: string;
  until?: string;
}

export const NAMED_INDEXES: readonly NamedIndex[] = [
  // One open support-access request per tenant; any number dealt with.
  { identity: 'portal.support_access_request_one_open', since: SUPPORT_ACCESS },
  // One open request per verified address; any number of FAILED ones.
  { identity: 'portal.demo_request_one_open_claim_per_address', since: OPEN_CLAIM },
  // One tenant's history, in time order.
  { identity: 'portal.tenant_history_tenant_time', since: SETTINGS_MIGRATION },
  // One tenant's approvals, in time order.
  { identity: 'portal.approval_tenant_time', since: FACTS },
  // One site's safety reports, by item.
  { identity: 'portal.safety_report_site_item', since: SAFETY_REPORT },
  // The latest fact about one host name, in time order.
  { identity: 'portal.controller_fact_hostname_recorded', since: CONTROLLER_FACT_FIRST },
  // At most one live approval per request; one final mark per approval; one PROMOTED per request.
  { identity: 'portal.move_approval_one_live', since: CONTROLLER_FACT_FIRST },
  {
    identity: 'portal.controller_fact_one_terminal',
    since: CONTROLLER_FACT_FIRST,
    until: CONTROLLER_FACT,
  },
  { identity: 'portal.controller_fact_one_final_per_approval', since: CONTROLLER_FACT },
  { identity: 'portal.controller_fact_one_promoted', since: CONTROLLER_FACT },
  // One open hold per demo and per request; the holds are never more than one open.
  { identity: 'portal.demo_upgrade_hold_one_held', since: DEMO_HOLD },
  { identity: 'portal.demo_upgrade_hold_one_release', since: DEMO_HOLD },
  { identity: 'portal.demo_upgrade_hold_by_demo', since: DEMO_HOLD },
];

/**
 * The triggers the manifest names, as `table:trigger`. Every other trigger on a
 * manifest table is an extra (M25, and M21 pins its definition line by line).
 */
export const NAMED_TRIGGERS: readonly NamedIndex[] = [
  { identity: 'portal.erasure_owed:erasure_owed_settled', since: ERASE_UNAPPROVED },
  { identity: 'portal.demo_request:demo_request_erasure_owed', since: ERASE_UNAPPROVED },
  { identity: 'portal.demo_request:demo_request_erased_mark', since: TRIAL_ERASURE },
  // Writes every settings and placement change to the history, in the same transaction.
  { identity: 'portal.tenant_register:tenant_register_history', since: HISTORY_TRIGGER },
  // Refuses a second active demo on one account, read from the register's own rows (0053).
  {
    identity: 'portal.tenant_register:tenant_register_one_active_demo_per_account',
    since: ONE_ACTIVE_DEMO,
  },
  // Refuse every UPDATE, DELETE and TRUNCATE of a recorded approval, to the table's owner too.
  { identity: 'portal.approval:approval_append_only', since: FACTS_TRIGGERS },
  { identity: 'portal.approval:approval_no_truncate', since: FACTS_TRIGGERS },
  // Refuse every UPDATE, DELETE and TRUNCATE of a recorded safety report, to the table's owner too.
  { identity: 'portal.safety_report:safety_report_append_only', since: SAFETY_REPORT },
  { identity: 'portal.safety_report:safety_report_no_truncate', since: SAFETY_REPORT },
  {
    identity: 'portal.controller_fact:controller_fact_approval_live',
    since: CONTROLLER_FACT_FIRST,
    until: CONTROLLER_FACT,
  },
  // A mark names an approval of its request and none follows PROMOTED; no fact or approval is changed.
  { identity: 'portal.controller_fact:controller_fact_insert_guard', since: CONTROLLER_FACT },
  { identity: 'portal.controller_fact:controller_fact_frozen', since: CONTROLLER_FACT },
  { identity: 'portal.controller_fact:controller_fact_no_truncate', since: CONTROLLER_FACT },
  { identity: 'portal.move_approval:move_approval_guard', since: CONTROLLER_FACT },
  { identity: 'portal.move_approval:move_approval_no_truncate', since: CONTROLLER_FACT },
  { identity: 'portal.move_approval:move_approval_stop_guard', since: DEMO_STOP_APPROVAL },
  // The register names a promotion once, for an approved request of the tenant.
  { identity: 'portal.tenant_register:tenant_register_promotion_guard', since: CONTROLLER_FACT },
  // The sign-up's register row names the demo its subject asked for, once.
  { identity: 'portal.tenant_register:tenant_register_demo_link', since: CONTROLLER_FACT },
  // A hold is written only for the tenant's own trial, and ends only by a named reason.
  { identity: 'portal.demo_upgrade_hold:demo_upgrade_hold_guard', since: DEMO_HOLD },
  { identity: 'portal.demo_upgrade_hold:demo_upgrade_hold_frozen', since: DEMO_HOLD },
  { identity: 'portal.demo_upgrade_hold:demo_upgrade_hold_no_truncate', since: DEMO_HOLD },
  { identity: 'portal.controller_fact:controller_fact_release_hold', since: DEMO_HOLD },
  // An end request is refused while a hold is open on its demo.
  { identity: 'portal.demo_end_request:demo_end_request_held_guard', since: DEMO_HOLD },
];

/**
 * The policies the server holds once `applied` is in. A later migration may rewrite a
 * policy: the newest applied entry for its table and name is the one expected.
 */
export function policiesAt(applied: readonly string[]): readonly PolicyEntry[] {
  const held = new Map<string, PolicyEntry>();
  for (const entry of POLICIES) {
    if (!applied.includes(entry.since)) continue;
    const key = `${entry.table} ${entry.name}`;
    const kept = held.get(key);
    if (kept === undefined || entry.since > kept.since) held.set(key, entry);
  }
  return [...held.values()];
}

/** The row-security policies, exactly (M20), as the server deparses them. */
export interface PolicyEntry {
  table: string;
  name: string;
  since: string;
  /** The principal the policy is written `TO`; the tenant role unless stated. */
  role:
    | 'tenantRole'
    | 'ownerRole'
    | 'prospectRole'
    | 'provisionerRole'
    | 'controllerRole'
    | 'provisioningApiRole'
    | 'documentsReaderRole';
  text: string;
}

const BOUND = 'tenant_id = public.bound_tenant()';

const POLICY_ROLE_NAMES: Record<PolicyEntry['role'], string> = {
  tenantRole: TENANT_ROLE,
  ownerRole: OWNER_ROLE,
  prospectRole: PROSPECT_ROLE,
  provisionerRole: PROVISIONER_ROLE,
  controllerRole: CONTROLLER_ROLE,
  provisioningApiRole: PROVISIONING_API_ROLE,
  documentsReaderRole: DOCUMENTS_READER_ROLE,
};

function policy(
  table: string,
  name: string,
  since: string,
  cmd: string,
  using: string,
  check: string,
  role: PolicyEntry['role'] = 'tenantRole',
  permissive = true
): PolicyEntry {
  return {
    table,
    name,
    since,
    role,
    text: `policy ${name} on ${table}: cmd=${cmd} permissive=${permissive} roles=${POLICY_ROLE_NAMES[role]} using=${using} check=${check}`,
  };
}

export const POLICIES: readonly PolicyEntry[] = [
  policy('portal.tenant_register', 'tenant_isolation', REGISTER, '*', `(${BOUND})`, `(${BOUND})`),
  policy(
    'portal.tenant_register',
    'organisation_lookup',
    REGISTER,
    'r',
    '(zitadel_org_id = public.bound_organisation())',
    'null'
  ),
  policy(
    'portal.tenant_register',
    'organisation_lookup',
    ORG_ON_ACCOUNT,
    'r',
    '(account_id = portal.organisation_account_id())',
    'null'
  ),
  policy(
    'portal.account',
    'tenant_account',
    ACCOUNT,
    'r',
    // As PostgreSQL deparses it: a sub-select prints over three lines.
    '(account_id = ( SELECT tenant_register.account_id\n   FROM portal.tenant_register\n' +
      '  WHERE (tenant_register.tenant_id = public.bound_tenant())))',
    'null'
  ),
  policy(
    'portal.tenant_history',
    'tenant_isolation',
    SETTINGS_MIGRATION,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The owner inserts a safety report; no other role may read, write or name the table's rows.
  policy('portal.safety_report', 'owner_insert', SAFETY_REPORT, 'a', 'null', 'true', 'ownerRole'),
  // The controller reads every row of the three tables it has grants on, and writes none.
  policy('portal.tenant_register', 'controller_read', FACTS, 'r', 'true', 'null', 'controllerRole'),
  policy(
    'portal.connected_domain',
    'controller_read',
    FACTS,
    'r',
    'true',
    'null',
    'controllerRole'
  ),
  policy('portal.tenant_register', 'tenant_isolation', REGISTER, '*', `(${BOUND})`, `(${BOUND})`),
  policy(
    'portal.tenant_register',
    'organisation_lookup',
    REGISTER,
    'r',
    '(zitadel_org_id = public.bound_organisation())',
    'null'
  ),
  policy(
    'portal.tenant_register',
    'organisation_lookup',
    ORG_ON_ACCOUNT,
    'r',
    '(account_id = portal.organisation_account_id())',
    'null'
  ),
  policy(
    'portal.account',
    'tenant_account',
    ACCOUNT,
    'r',
    // As PostgreSQL deparses it: a sub-select prints over three lines.
    '(account_id = ( SELECT tenant_register.account_id\n   FROM portal.tenant_register\n' +
      '  WHERE (tenant_register.tenant_id = public.bound_tenant())))',
    'null'
  ),
  policy(
    'portal.tenant_history',
    'tenant_isolation',
    SETTINGS_MIGRATION,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The controller reads every row of the three tables it has grants on, and writes none.
  policy(
    'portal.tenant_register',
    'provisioning_api_read',
    CONTROLLER_FACT,
    'r',
    'true',
    'null',
    'provisioningApiRole'
  ),
  policy(
    'portal.connected_domain',
    'provisioning_api_read',
    CONTROLLER_FACT,
    'r',
    'true',
    'null',
    'provisioningApiRole'
  ),
  policy('portal.approval', 'tenant_isolation', FACTS, '*', `(${BOUND})`, `(${BOUND})`),
  policy('portal.approval', 'controller_read', FACTS, 'r', 'true', 'null', 'controllerRole'),
  policy('portal.health_reading', 'tenant_isolation', HEALTH, '*', `(${BOUND})`, `(${BOUND})`),
  policy(
    'portal.move_approval',
    'tenant_isolation',
    CONTROLLER_FACT_FIRST,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.move_approval',
    'controller_read',
    CONTROLLER_FACT_FIRST,
    'r',
    'true',
    'null',
    'controllerRole'
  ),
  policy(
    'portal.approval',
    'provisioning_api_read',
    CONTROLLER_FACT,
    'r',
    'true',
    'null',
    'provisioningApiRole'
  ),
  policy(
    'portal.move_approval',
    'provisioning_api_read',
    CONTROLLER_FACT,
    'r',
    'true',
    'null',
    'provisioningApiRole'
  ),
  policy(
    'portal.move_approval',
    'provisioner_read',
    CONTROLLER_FACT_FIRST,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_upgrade_hold',
    'tenant_isolation',
    DEMO_HOLD,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.demo_upgrade_hold',
    'provisioner_read',
    DEMO_HOLD,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy('portal.demo_upgrade_hold', 'owner_read', DEMO_HOLD, 'r', 'true', 'null', 'ownerRole'),
  // The tenant role holds no grant on it; the policy is the one every tenant table carries.
  policy(
    'portal.signup_address',
    'tenant_isolation',
    SIGNUP_ADDRESS,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy('portal.signup_address', 'owner_read', SIGNUP_ADDRESS, 'r', 'true', 'null', 'ownerRole'),
  policy(
    'portal.support_access_reading',
    'tenant_isolation',
    SUPPORT_ACCESS,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.tenant_billing',
    'tenant_isolation',
    TENANT_BILLING,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.tenant_erasure_request',
    'tenant_isolation',
    TENANT_ERASURE,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The restrictive half: whatever else lets a tenant insert, the row it files
  // is a plain request. Only the owner role's UPDATE records a destroyed key.
  policy(
    'portal.tenant_erasure_request',
    'tenant_insert_requested',
    TENANT_ERASURE,
    'a',
    'null',
    "((status = 'requested'::text) AND (key_destroyed_at IS NULL))",
    'tenantRole',
    false
  ),
  policy(
    'portal.support_access_request',
    'tenant_isolation',
    SUPPORT_ACCESS,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The restrictive half: whatever else lets a tenant insert, the row it files
  // is open. Only the owner role's UPDATE moves a request to dealt_with.
  policy(
    'portal.support_access_request',
    'tenant_insert_open',
    SUPPORT_ACCESS,
    'a',
    'null',
    "(status = 'open'::text)",
    'tenantRole',
    false
  ),
  policy(
    'portal.professional_enquiry',
    'tenant_isolation',
    PROFESSIONAL_ENQUIRY,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.document_acceptance',
    'tenant_isolation',
    DOCUMENTS,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The documents gate reads every tenant's acceptances, through three columns, and writes none.
  policy(
    'portal.document_acceptance',
    'documents_reader_read',
    DOCUMENTS_READER,
    'r',
    'true',
    'null',
    'documentsReaderRole'
  ),
  policy(
    'portal.moderation_setting',
    'tenant_isolation',
    MODERATION,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy('portal.moderation_item', 'tenant_isolation', QUEUE, '*', `(${BOUND})`, `(${BOUND})`),
  policy(
    'portal.custom_domain_request',
    'tenant_isolation',
    CUSTOM_DOMAIN,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  policy(
    'portal.connected_domain',
    'tenant_isolation',
    CUSTOM_DOMAIN,
    '*',
    `(${BOUND})`,
    `(${BOUND})`
  ),
  // The front door appends a request and reads the one whose address its
  // transaction bound: an own-row policy, which compares the table's address
  // column to `public.bound_address()` and nothing else. The lifecycle worker
  // reads every request. The owner role bypasses row security by attribute.
  policy('portal.demo_request', 'request_insert', STATUS_READ, 'a', 'null', 'true', 'prospectRole'),
  // The front door may insert only a request whose claim is open: its insert is
  // not granted by column, so the policy pins claim_open to the default.
  policy(
    'portal.demo_request',
    'request_insert',
    OPEN_CLAIM,
    'a',
    'null',
    'claim_open',
    'prospectRole'
  ),
  policy(
    'portal.demo_request',
    'own_request',
    STATUS_READ,
    'r',
    '(verified_address = public.bound_address())',
    'null',
    'prospectRole'
  ),
  policy(
    'portal.demo_request',
    'provisioner_read',
    STATUS_READ,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  // The lifecycle worker clears claim_open when a demo records FAILED, and may
  // set nothing else: the check admits only the value false.
  policy(
    'portal.demo_request',
    'provisioner_close_claim',
    OPEN_CLAIM,
    'w',
    'true',
    '(claim_open = false)',
    'provisionerRole'
  ),
  // The front door files an extension request only for the demo whose request
  // holds the address its transaction bound; the lifecycle worker reads.
  policy(
    'portal.demo_extension_request',
    'extension_insert',
    DEMO_EXTENSION,
    'a',
    'null',
    '(EXISTS ( SELECT 1\n   FROM portal.demo_request\n  WHERE (demo_request.demo_id = demo_extension_request.demo_id)))',
    'prospectRole'
  ),
  policy(
    'portal.demo_extension_request',
    'provisioner_read',
    DEMO_EXTENSION,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  // The front door files an end request only for the demo whose request holds
  // the address its transaction bound; the lifecycle worker reads.
  policy(
    'portal.demo_end_request',
    'end_insert',
    DEMO_END,
    'a',
    'null',
    '(EXISTS ( SELECT 1\n   FROM portal.demo_request\n  WHERE (demo_request.demo_id = demo_end_request.demo_id)))',
    'prospectRole'
  ),
  policy(
    'portal.demo_end_request',
    'provisioner_read',
    DEMO_END,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  // The owner's login alone records a stop, and only for a demo that has a request;
  // the stop worker reads and carries each one out. A row is never edited.
  policy(
    'portal.demo_stop_request',
    'stop_insert',
    DEMO_STOP,
    'a',
    'null',
    '(EXISTS ( SELECT 1\n   FROM portal.demo_request\n  WHERE (demo_request.demo_id = demo_stop_request.demo_id)))',
    'ownerRole'
  ),
  policy(
    'portal.demo_stop_request',
    'provisioner_read',
    DEMO_STOP,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  // The owner's login alone gives a trial no end date; the reaper's role reads it.
  policy(
    'portal.demo_open_term',
    'open_term_insert',
    DEMO_OPEN_TERM,
    'a',
    'null',
    '(EXISTS ( SELECT 1\n   FROM portal.demo_request\n  WHERE (demo_request.demo_id = demo_open_term.demo_id)))',
    'ownerRole'
  ),
  policy(
    'portal.demo_open_term',
    'provisioner_read',
    DEMO_OPEN_TERM,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_open_term',
    'own_open_term',
    OPEN_TERM_FRONT_DOOR,
    'r',
    OWN_DEMO_REQUEST_SUBQUERY,
    'null',
    'prospectRole'
  ),
  policy(
    'portal.demo_reminder',
    'provisioner_read',
    DEMO_REMINDER,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_reminder',
    'provisioner_insert',
    DEMO_REMINDER,
    'a',
    'null',
    'true',
    'provisionerRole'
  ),
  policy(
    'portal.demo_reminder',
    'provisioner_delete',
    DEMO_REMINDER,
    'd',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_ended_mail',
    'provisioner_read',
    DEMO_ENDED_MAIL,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_ended_mail',
    'provisioner_insert',
    DEMO_ENDED_MAIL,
    'a',
    'null',
    'true',
    'provisionerRole'
  ),
  policy(
    'portal.demo_ended_mail',
    'provisioner_delete',
    DEMO_ENDED_MAIL,
    'd',
    'true',
    'null',
    'provisionerRole'
  ),
  // The provisioner (no bypass) keeps the reads and inserts it had, admitted by policy (0049).
  policy(
    'portal.demo_state_event',
    'provisioner_read',
    CUSTOMER_READ,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.demo_state_event',
    'provisioner_insert',
    CUSTOMER_READ,
    'a',
    'null',
    'true',
    'provisionerRole'
  ),
  policy(
    'portal.hostname_register',
    'provisioner_read',
    CUSTOMER_READ,
    'r',
    'true',
    'null',
    'provisionerRole'
  ),
  policy(
    'portal.hostname_register',
    'provisioner_insert',
    CUSTOMER_READ,
    'a',
    'null',
    'true',
    'provisionerRole'
  ),
  // The front door reads a state event or a label only for a demo whose request holds the
  // address its transaction bound: the same condition as own_request, through a subquery.
  policy(
    'portal.demo_state_event',
    'own_demo_state',
    CUSTOMER_READ,
    'r',
    OWN_DEMO_REQUEST_SUBQUERY,
    'null',
    'prospectRole'
  ),
  policy(
    'portal.hostname_register',
    'own_demo_label',
    CUSTOMER_READ,
    'r',
    OWN_DEMO_REQUEST_SUBQUERY,
    'null',
    'prospectRole'
  ),
  // The controller and the provisioning API keep the label read they had (0032), through a
  // policy that admits every row once row security is on for the label (0049).
  policy(
    'portal.hostname_register',
    'controller_read',
    CUSTOMER_READ,
    'r',
    'true',
    'null',
    'controllerRole'
  ),
  policy(
    'portal.hostname_register',
    'provisioning_api_read',
    CUSTOMER_READ,
    'r',
    'true',
    'null',
    'provisioningApiRole'
  ),
];

/**
 * The shape of each manifest table (M21 with the design check's A4): columns,
 * defaults, constraints and indexes as the server deparses them. Anything
 * else on these tables (a trigger, a rule, an extra column or index, a child
 * table, statistics) is an extra.
 */
export interface TableShape {
  since: string;
  lines: readonly string[];
  /**
   * What a later migration added to the table: expected once that migration
   * is applied, and an extra before it, like any other line.
   */
  added?: readonly { since: string; lines: readonly string[] }[];
  /**
   * A line a later migration rewrote: once that migration is applied, the line
   * starting with `replaces` is no longer expected and `lines` are. Before it,
   * the old text stays expected, so a server held back still verifies.
   */
  revised?: readonly { since: string; replaces: string; lines: readonly string[] }[];
}

const PLAIN = 'generated=- identity=-';

/** The domain-name check as the server deparses it; written out so the manifest pins the text, not an import. */
const FQDN_REGEX = '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$';

export const TABLE_SHAPES: Record<string, TableShape> = {
  'drizzle.__drizzle_migrations': {
    since: FIRST,
    lines: [
      `column id integer notnull=true ${PLAIN}`,
      `column hash text notnull=true ${PLAIN}`,
      `column created_at bigint notnull=false ${PLAIN}`,
      "default id nextval('drizzle.__drizzle_migrations_id_seq'::regclass)",
      'constraint __drizzle_migrations_pkey PRIMARY KEY (id)',
      'index drizzle.__drizzle_migrations_pkey CREATE UNIQUE INDEX __drizzle_migrations_pkey ' +
        'ON drizzle.__drizzle_migrations USING btree (id)',
    ],
  },
  'portal.tenant_register': {
    since: REGISTER,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column zitadel_org_id text notnull=true ${PLAIN}`,
      `column created_at timestamp with time zone notnull=true ${PLAIN}`,
      'default created_at now()',
      'constraint tenant_register_pkey PRIMARY KEY (tenant_id)',
      'constraint tenant_register_zitadel_org_id_unique UNIQUE (zitadel_org_id)',
      'index portal.tenant_register_pkey CREATE UNIQUE INDEX tenant_register_pkey ' +
        'ON portal.tenant_register USING btree (tenant_id)',
      'index portal.tenant_register_zitadel_org_id_unique CREATE UNIQUE INDEX ' +
        'tenant_register_zitadel_org_id_unique ON portal.tenant_register USING btree (zitadel_org_id)',
    ],
    // The kind has no default: a row that names none is refused by NOT NULL.
    added: [
      {
        since: KIND,
        lines: [
          `column kind text notnull=true ${PLAIN}`,
          "constraint tenant_register_kind_known CHECK ((kind = ANY (ARRAY['REAL'::text, " +
            "'DEMO'::text])))",
        ],
      },
      // The customer's sign-up name: nullable (a demo has none), unique, and a slug.
      {
        since: TENANT_NAME,
        lines: [
          `column tenant_name text notnull=false ${PLAIN}`,
          'constraint tenant_register_tenant_name_unique UNIQUE (tenant_name)',
          'constraint tenant_register_tenant_name_shape CHECK ((tenant_name ~ ' +
            "'^[a-z][a-z0-9-]{1,24}[a-z0-9]$'::text))",
          'index portal.tenant_register_tenant_name_unique CREATE UNIQUE INDEX ' +
            'tenant_register_tenant_name_unique ON portal.tenant_register USING btree (tenant_name)',
        ],
      },
      // The promotion a tenant came from: null for every tenant not made by a promotion.
      {
        since: CONTROLLER_FACT_FIRST,
        lines: [`column promotion_id uuid notnull=false ${PLAIN}`],
      },
      // The demo the tenant came from, and the two triggers that write and guard the link.
      {
        since: CONTROLLER_FACT,
        lines: [
          `column demo_id uuid notnull=false ${PLAIN}`,
          'constraint tenant_register_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) REFERENCES portal.demo_request(demo_id)',
          'trigger tenant_register_demo_link CREATE TRIGGER tenant_register_demo_link BEFORE INSERT ON portal.tenant_register FOR EACH ROW EXECUTE FUNCTION portal.tenant_register_demo_link()',
          'trigger tenant_register_promotion_guard CREATE TRIGGER tenant_register_promotion_guard BEFORE UPDATE OF promotion_id ON portal.tenant_register FOR EACH ROW EXECUTE FUNCTION portal.tenant_register_promotion_guard()',
        ],
      },
      // The customer's own words for their site: null for a tenant made without them.
      {
        since: SITE_WORDS,
        lines: [
          `column publication_name text notnull=false ${PLAIN}`,
          `column tagline text notnull=false ${PLAIN}`,
          'constraint tenant_register_publication_name_shape CHECK (((char_length(publication_name) ' +
            `<= ${String(PUBLICATION_NAME_MAX)}) AND (publication_name ~ '${SITE_WORDS_PATTERN}'::text)))`,
          'constraint tenant_register_tagline_shape CHECK (((char_length(tagline) ' +
            `<= ${String(TAGLINE_MAX)}) AND (tagline ~ '${SITE_WORDS_PATTERN}'::text)))`,
        ],
      },
      // The customer's byline: null for a tenant made without one; the words' one-line rule.
      {
        since: SIGNUP_BYLINE,
        lines: [
          `column byline text notnull=false ${PLAIN}`,
          'constraint tenant_register_byline_shape CHECK (((char_length(byline) ' +
            `<= ${String(BYLINE_MAX)}) AND (byline ~ '${SITE_WORDS_PATTERN}'::text)))`,
        ],
      },
      // The federation switch: off by default, and never on for a demo slot.
      {
        since: FEDERATION,
        lines: [
          `column federation_enabled boolean notnull=true ${PLAIN}`,
          'default federation_enabled false',
          `column federation_updated_by text notnull=false ${PLAIN}`,
          `column federation_updated_at timestamp with time zone notnull=false ${PLAIN}`,
          "constraint tenant_register_federation_demo_off CHECK ((NOT (federation_enabled AND (kind = 'DEMO'::text))))",
        ],
      },
      // Every tenant belongs to an account, backfilled by the account migration.
      {
        since: ACCOUNT,
        lines: [
          `column account_id uuid notnull=true ${PLAIN}`,
          'constraint tenant_register_account_id_account_account_id_fk FOREIGN KEY ' +
            '(account_id) REFERENCES portal.account(account_id)',
        ],
      },
      // Settings and placement: all unset until the owner sets them, each shape pinned.
      {
        since: SETTINGS_MIGRATION,
        lines: [
          `column tier text notnull=false ${PLAIN}`,
          `column limit_storage_mb integer notnull=false ${PLAIN}`,
          `column limit_monthly_mail integer notnull=false ${PLAIN}`,
          `column limit_memory_mb integer notnull=false ${PLAIN}`,
          `column mail_domain text notnull=false ${PLAIN}`,
          `column mail_dkim_selector text notnull=false ${PLAIN}`,
          `column ring text notnull=false ${PLAIN}`,
          `column host text notnull=false ${PLAIN}`,
          `column slot integer notnull=false ${PLAIN}`,
          "constraint tenant_register_tier_known CHECK ((tier = ANY (ARRAY['ESSENTIAL'::text, " +
            "'PROFESSIONAL'::text])))",
          "constraint tenant_register_tier_not_demo CHECK ((NOT ((tier IS NOT NULL) AND (kind = 'DEMO'::text))))",
          'constraint tenant_register_limit_storage_positive CHECK ((limit_storage_mb > 0))',
          'constraint tenant_register_limit_mail_not_negative CHECK ((limit_monthly_mail >= 0))',
          'constraint tenant_register_limit_memory_positive CHECK ((limit_memory_mb > 0))',
          'constraint tenant_register_mail_identity_shape CHECK ((((mail_domain IS NULL) = ' +
            '(mail_dkim_selector IS NULL)) AND (mail_domain ~ ' +
            `'${FQDN_REGEX}'::text) AND (mail_dkim_selector ~ ` +
            "'^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'::text)))",
          "constraint tenant_register_ring_known CHECK ((ring = ANY (ARRAY['slot-0'::text, " +
            "'demos'::text, 'entry'::text, 'professional'::text])))",
          'constraint tenant_register_placement_shape CHECK ((((host IS NULL) = (slot IS NULL)) ' +
            "AND (host ~ '^[a-z][a-z0-9-]{0,61}[a-z0-9]$'::text) AND (slot >= 0)))",
          'constraint tenant_register_host_slot_unique UNIQUE (host, slot)',
          'index portal.tenant_register_host_slot_unique CREATE UNIQUE INDEX ' +
            'tenant_register_host_slot_unique ON portal.tenant_register USING btree (host, slot)',
        ],
      },
      // The trigger that writes every settings and placement change to the history.
      {
        since: HISTORY_TRIGGER,
        lines: [
          'trigger tenant_register_history CREATE TRIGGER tenant_register_history AFTER INSERT ' +
            'OR UPDATE ON portal.tenant_register FOR EACH ROW EXECUTE FUNCTION ' +
            'portal.record_tenant_register_history()',
        ],
      },
      // One active demo per account: the BEFORE trigger that refuses a second (0053).
      {
        since: ONE_ACTIVE_DEMO,
        lines: [
          'trigger tenant_register_one_active_demo_per_account CREATE TRIGGER ' +
            'tenant_register_one_active_demo_per_account BEFORE INSERT OR UPDATE OF kind, account_id, ' +
            'demo_id ON portal.tenant_register FOR EACH ROW EXECUTE FUNCTION ' +
            'portal.refuse_second_active_demo()',
        ],
      },
      // The controller's plan inputs: unset until the owner sets them, and each shape pinned.
      {
        since: FACTS,
        lines: [
          `column app_host_port integer notnull=false ${PLAIN}`,
          `column app_host_uid integer notnull=false ${PLAIN}`,
          `column state_folder text notnull=false ${PLAIN}`,
          `column media_folder text notnull=false ${PLAIN}`,
          `column media_bucket text notnull=false ${PLAIN}`,
          `column image_digest text notnull=false ${PLAIN}`,
          `column mail_enabled boolean notnull=true ${PLAIN}`,
          `column backups_enabled boolean notnull=true ${PLAIN}`,
          `column media_mode text notnull=true ${PLAIN}`,
          'default mail_enabled true',
          'default backups_enabled true',
          "default media_mode 'gateway'::text",
          'constraint tenant_register_app_host_port_range CHECK (((app_host_port >= 1024) AND (app_host_port <= 65535)))',
          'constraint tenant_register_app_host_uid_range CHECK (((app_host_uid >= 1000) AND (app_host_uid <= 2147483647)))',
          "constraint tenant_register_state_folder_shape CHECK ((state_folder ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'::text))",
          "constraint tenant_register_media_folder_shape CHECK ((media_folder ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'::text))",
          "constraint tenant_register_media_bucket_shape CHECK ((media_bucket ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'::text))",
          "constraint tenant_register_image_digest_shape CHECK ((image_digest ~ '^sha256:[0-9a-f]{64}$'::text))",
          "constraint tenant_register_media_mode_known CHECK ((media_mode = ANY (ARRAY['gateway'::text, 's3'::text])))",
          'constraint tenant_register_state_folder_not_derived CHECK (((lower(state_folder) <> lower((tenant_id)::text)) AND (lower(state_folder) <> lower(media_folder))))',
          'constraint tenant_register_state_folder_unique UNIQUE (state_folder)',
          'constraint tenant_register_media_folder_unique UNIQUE (media_folder)',
          'constraint tenant_register_host_port_unique UNIQUE (host, app_host_port)',
          'constraint tenant_register_host_uid_unique UNIQUE (host, app_host_uid)',
          'index portal.tenant_register_state_folder_unique CREATE UNIQUE INDEX tenant_register_state_folder_unique ON portal.tenant_register USING btree (state_folder)',
          'index portal.tenant_register_media_folder_unique CREATE UNIQUE INDEX tenant_register_media_folder_unique ON portal.tenant_register USING btree (media_folder)',
          'index portal.tenant_register_host_port_unique CREATE UNIQUE INDEX tenant_register_host_port_unique ON portal.tenant_register USING btree (host, app_host_port)',
          'index portal.tenant_register_host_uid_unique CREATE UNIQUE INDEX tenant_register_host_uid_unique ON portal.tenant_register USING btree (host, app_host_uid)',
        ],
      },
    ],
    // The identity organisation is unique on the account, not on each tenant row (0050).
    revised: [
      {
        since: ORG_ON_ACCOUNT,
        replaces: 'constraint tenant_register_zitadel_org_id_unique',
        lines: [],
      },
      {
        since: ORG_ON_ACCOUNT,
        replaces: 'index portal.tenant_register_zitadel_org_id_unique',
        lines: [],
      },
    ],
  },
  'portal.safety_report': {
    since: SAFETY_REPORT,
    lines: [
      `column safety_report_id uuid notnull=true ${PLAIN}`,
      `column site_label text notnull=true ${PLAIN}`,
      `column item_number integer notnull=true ${PLAIN}`,
      `column outcome text notnull=true ${PLAIN}`,
      `column report_made_at timestamp with time zone notnull=true ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      `column recorded_by_login text notnull=true ${PLAIN}`,
      'default safety_report_id gen_random_uuid()',
      'default recorded_at clock_timestamp()',
      'default recorded_by_login SESSION_USER',
      'constraint safety_report_pkey PRIMARY KEY (safety_report_id)',
      'constraint safety_report_site_label_known CHECK ((length(site_label) > 0))',
      'constraint safety_report_item_number_positive CHECK ((item_number > 0))',
      "constraint safety_report_outcome_known CHECK ((outcome = ANY (ARRAY['reported'::text, 'test'::text])))",
      'constraint safety_report_made_not_future CHECK ((report_made_at <= recorded_at))',
      'index portal.safety_report_pkey CREATE UNIQUE INDEX safety_report_pkey ON portal.safety_report USING btree (safety_report_id)',
      'index portal.safety_report_site_item CREATE INDEX safety_report_site_item ON portal.safety_report USING btree (site_label, item_number)',
    ],
    added: [
      {
        since: SAFETY_REPORT,
        lines: [
          'trigger safety_report_append_only CREATE TRIGGER safety_report_append_only BEFORE DELETE OR UPDATE ON portal.safety_report FOR EACH ROW EXECUTE FUNCTION portal.refuse_safety_report_change()',
          'trigger safety_report_no_truncate CREATE TRIGGER safety_report_no_truncate BEFORE TRUNCATE ON portal.safety_report FOR EACH STATEMENT EXECUTE FUNCTION portal.refuse_safety_report_change()',
        ],
      },
    ],
  },
  'portal.approval': {
    since: FACTS,
    lines: [
      `column approval_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column approved_at timestamp with time zone notnull=true ${PLAIN}`,
      `column scopes text[] notnull=true ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      `column recorded_by_login text notnull=true ${PLAIN}`,
      'default recorded_at clock_timestamp()',
      'default recorded_by_login SESSION_USER',
      'constraint approval_pkey PRIMARY KEY (approval_id)',
      "constraint approval_scopes_shape CHECK ((((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 3)) AND (scopes <@ ARRAY['setup'::text, 'web-address'::text, 'first-deploy'::text, 'departure'::text]) AND (NOT ((scopes @> ARRAY['departure'::text]) AND (cardinality(scopes) > 1)))))",
      'constraint approval_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.approval_pkey CREATE UNIQUE INDEX approval_pkey ON portal.approval USING btree (approval_id)',
      'index portal.approval_tenant_time CREATE INDEX approval_tenant_time ON portal.approval USING btree (tenant_id, approved_at)',
    ],
    added: [
      {
        since: FACTS_TRIGGERS,
        lines: [
          'trigger approval_append_only CREATE TRIGGER approval_append_only BEFORE DELETE OR UPDATE ON portal.approval FOR EACH ROW EXECUTE FUNCTION portal.refuse_approval_change()',
          'trigger approval_no_truncate CREATE TRIGGER approval_no_truncate BEFORE TRUNCATE ON portal.approval FOR EACH STATEMENT EXECUTE FUNCTION portal.refuse_approval_change()',
        ],
      },
    ],
  },
  'portal.tenant_history': {
    since: SETTINGS_MIGRATION,
    lines: [
      `column history_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column field text notnull=true ${PLAIN}`,
      `column old_value text notnull=false ${PLAIN}`,
      `column new_value text notnull=false ${PLAIN}`,
      `column changed_at timestamp with time zone notnull=true ${PLAIN}`,
      `column changed_by text notnull=false ${PLAIN}`,
      `column changed_by_login text notnull=true ${PLAIN}`,
      'default history_id gen_random_uuid()',
      'default changed_at clock_timestamp()',
      'constraint tenant_history_pkey PRIMARY KEY (history_id)',
      'constraint tenant_history_field_known CHECK ((field = ANY (ARRAY[' +
        "'tier'::text, 'limit_storage_mb'::text, 'limit_monthly_mail'::text, 'limit_memory_mb'::text, " +
        "'mail_domain'::text, 'mail_dkim_selector'::text, 'federation_enabled'::text, 'ring'::text, " +
        "'host'::text, 'slot'::text])))",
      'constraint tenant_history_changed_by_length CHECK (((length(changed_by) >= 1) AND ' +
        '(length(changed_by) <= 200)))',
      'constraint tenant_history_value_changed CHECK ((old_value IS DISTINCT FROM new_value))',
      'constraint tenant_history_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) ' +
        'REFERENCES portal.tenant_register(tenant_id)',
      'index portal.tenant_history_pkey CREATE UNIQUE INDEX tenant_history_pkey ' +
        'ON portal.tenant_history USING btree (history_id)',
      'index portal.tenant_history_tenant_time CREATE INDEX tenant_history_tenant_time ' +
        'ON portal.tenant_history USING btree (tenant_id, changed_at)',
    ],
    // Migration 0025: the erasure flag, and a value check that also admits an erased row.
    added: [
      {
        since: ERASURE_HISTORY,
        lines: [
          `column values_erased boolean notnull=true ${PLAIN}`,
          'default values_erased false',
        ],
      },
    ],
    // The field list grew with the register's facts (0023); the value check admits an erased row (0025).
    revised: [
      {
        since: FACTS,
        replaces: 'constraint tenant_history_field_known CHECK',
        lines: [
          'constraint tenant_history_field_known CHECK ((field = ANY (ARRAY[' +
            "'tier'::text, 'limit_storage_mb'::text, 'limit_monthly_mail'::text, 'limit_memory_mb'::text, " +
            "'mail_domain'::text, 'mail_dkim_selector'::text, 'federation_enabled'::text, 'ring'::text, " +
            "'host'::text, 'slot'::text, 'app_host_port'::text, 'app_host_uid'::text, 'state_folder'::text, " +
            "'media_folder'::text, 'media_bucket'::text, 'image_digest'::text, 'mail_enabled'::text, " +
            "'backups_enabled'::text, 'media_mode'::text])))",
        ],
      },
      {
        since: ERASURE_HISTORY,
        replaces: 'constraint tenant_history_value_changed CHECK',
        lines: [
          'constraint tenant_history_value_changed CHECK (((old_value IS DISTINCT FROM ' +
            'new_value) OR values_erased))',
        ],
      },
    ],
  },
  'portal.account': {
    since: ACCOUNT,
    lines: [
      `column account_id uuid notnull=true ${PLAIN}`,
      `column identity_org_id text notnull=true ${PLAIN}`,
      `column created_at timestamp with time zone notnull=true ${PLAIN}`,
      'default account_id gen_random_uuid()',
      'default created_at now()',
      'constraint account_pkey PRIMARY KEY (account_id)',
      'constraint account_identity_org_id_unique UNIQUE (identity_org_id)',
      'index portal.account_pkey CREATE UNIQUE INDEX account_pkey ' +
        'ON portal.account USING btree (account_id)',
      'index portal.account_identity_org_id_unique CREATE UNIQUE INDEX ' +
        'account_identity_org_id_unique ON portal.account USING btree (identity_org_id)',
    ],
    added: [
      {
        since: TENANT_SIGNUP,
        lines: [
          `column signup_key text notnull=false ${PLAIN}`,
          "constraint account_signup_key_shape CHECK ((signup_key ~ '^[0-9a-f]{64}$'::text))",
          'constraint account_signup_key_unique UNIQUE (signup_key)',
          'index portal.account_signup_key_unique CREATE UNIQUE INDEX account_signup_key_unique ' +
            'ON portal.account USING btree (signup_key)',
        ],
      },
    ],
  },
  'portal.health_reading': {
    since: HEALTH,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column health text notnull=true ${PLAIN}`,
      `column reported_version text notnull=false ${PLAIN}`,
      `column version_match boolean notnull=false ${PLAIN}`,
      `column mismatch_since timestamp with time zone notnull=false ${PLAIN}`,
      `column observed_at timestamp with time zone notnull=true ${PLAIN}`,
      'constraint health_reading_health_known CHECK ((health = ANY ' +
        "(ARRAY['healthy'::text, 'unhealthy'::text, 'unknown'::text])))",
      'constraint health_reading_pkey PRIMARY KEY (tenant_id)',
      'constraint health_reading_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) ' +
        'REFERENCES portal.tenant_register(tenant_id)',
      'index portal.health_reading_pkey CREATE UNIQUE INDEX health_reading_pkey ' +
        'ON portal.health_reading USING btree (tenant_id)',
    ],
  },
  // The two tables below are dropped and remade: `replaces: ''` sets aside every first-design line.
  'portal.move_approval': {
    since: CONTROLLER_FACT_FIRST,
    lines: [
      `column approval_id uuid notnull=true ${PLAIN}`,
      `column request_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column demo_name text notnull=true ${PLAIN}`,
      `column state text notnull=true ${PLAIN}`,
      `column consent_recorded_at timestamp with time zone notnull=false ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      'default recorded_at clock_timestamp()',
      'constraint move_approval_demo_name_shape CHECK (((length(demo_name) >= 1) AND (length(demo_name) <= 100)))',
      "constraint move_approval_state_known CHECK ((state = ANY (ARRAY['live'::text, 'ended'::text])))",
      "constraint move_approval_approved_whole_seconds CHECK ((approved_at = date_trunc('second'::text, approved_at)))",
      'constraint move_approval_signature_shape CHECK (((signature IS NULL) OR ((length(signature) >= 1) AND (length(signature) <= 4096))))',
      'column approved_at timestamp with time zone notnull=true ' + PLAIN,
      'column signature text notnull=false ' + PLAIN,
      'constraint move_approval_pkey PRIMARY KEY (approval_id)',
      'constraint move_approval_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      "index portal.move_approval_one_live CREATE UNIQUE INDEX move_approval_one_live ON portal.move_approval USING btree (request_id) WHERE (state = 'live'::text)",
      'index portal.move_approval_pkey CREATE UNIQUE INDEX move_approval_pkey ON portal.move_approval USING btree (approval_id)',
    ],
    revised: [
      {
        since: CONTROLLER_FACT,
        replaces: '',
        lines: [
          `column approval_id uuid notnull=true ${PLAIN}`,
          `column request_id uuid notnull=true ${PLAIN}`,
          `column tenant_id uuid notnull=true ${PLAIN}`,
          `column demo_id uuid notnull=true ${PLAIN}`,
          `column consent_id uuid notnull=true ${PLAIN}`,
          `column consent_recorded_at timestamp with time zone notnull=true ${PLAIN}`,
          `column consent_wording_version text notnull=true ${PLAIN}`,
          `column approved_at timestamp with time zone notnull=true ${PLAIN}`,
          `column expires_at timestamp with time zone notnull=true ${PLAIN}`,
          `column signature text notnull=false ${PLAIN}`,
          `column state text notnull=true ${PLAIN}`,
          "constraint move_approval_state_known CHECK ((state = ANY (ARRAY['live'::text, 'ended'::text])))",
          "constraint move_approval_whole_seconds CHECK (((approved_at = date_trunc('second'::text, approved_at)) AND (expires_at = date_trunc('second'::text, expires_at)) AND (consent_recorded_at = date_trunc('second'::text, consent_recorded_at))))",
          "constraint move_approval_window CHECK (((expires_at > approved_at) AND (expires_at <= (approved_at + '24:00:00'::interval)) AND (consent_recorded_at <= approved_at)))",
          'constraint move_approval_wording_version_shape CHECK (((length(consent_wording_version) >= 1) AND (length(consent_wording_version) <= 64)))',
          'constraint move_approval_signature_shape CHECK (((signature IS NULL) OR ((length(signature) >= 1) AND (length(signature) <= 4096))))',
          'constraint move_approval_pkey PRIMARY KEY (approval_id)',
          'constraint move_approval_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) REFERENCES portal.tenant_register(tenant_id)',
          "index portal.move_approval_one_live CREATE UNIQUE INDEX move_approval_one_live ON portal.move_approval USING btree (request_id) WHERE (state = 'live'::text)",
          'index portal.move_approval_pkey CREATE UNIQUE INDEX move_approval_pkey ON portal.move_approval USING btree (approval_id)',
          'trigger move_approval_guard CREATE TRIGGER move_approval_guard BEFORE INSERT OR DELETE OR UPDATE ON portal.move_approval FOR EACH ROW EXECUTE FUNCTION portal.move_approval_guard()',
          'trigger move_approval_no_truncate CREATE TRIGGER move_approval_no_truncate BEFORE TRUNCATE ON portal.move_approval FOR EACH STATEMENT EXECUTE FUNCTION portal.move_approval_guard()',
        ],
      },
      {
        since: DEMO_STOP_APPROVAL,
        replaces: 'trigger move_approval_no_truncate',
        lines: [
          'trigger move_approval_no_truncate CREATE TRIGGER move_approval_no_truncate BEFORE TRUNCATE ON portal.move_approval FOR EACH STATEMENT EXECUTE FUNCTION portal.move_approval_guard()',
          'trigger move_approval_stop_guard CREATE TRIGGER move_approval_stop_guard BEFORE INSERT ON portal.move_approval FOR EACH ROW EXECUTE FUNCTION portal.move_approval_stop_guard()',
        ],
      },
    ],
  },
  'portal.controller_fact': {
    since: CONTROLLER_FACT_FIRST,
    lines: [
      `column fact_id uuid notnull=true ${PLAIN}`,
      `column kind text notnull=true ${PLAIN}`,
      `column request_id uuid notnull=false ${PLAIN}`,
      `column approval_id uuid notnull=false ${PLAIN}`,
      `column step text notnull=false ${PLAIN}`,
      `column reason text notnull=false ${PLAIN}`,
      `column hostname text notnull=false ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      'default fact_id gen_random_uuid()',
      'default recorded_at clock_timestamp()',
      "constraint controller_fact_failed_shape CHECK ((((kind = 'failed'::text) AND (step ~ '^[a-z]{1,24}$'::text) AND (reason ~ '^[a-z]{1,32}(-[a-z]{1,32})?$'::text)) OR ((kind <> 'failed'::text) AND (step IS NULL) AND (reason IS NULL))))",
      "constraint controller_fact_hostname_shape CHECK ((((kind = ANY (ARRAY['name_published'::text, 'name_withdrawn'::text])) = (hostname IS NOT NULL)) AND ((hostname IS NULL) OR (hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'::text))))",
      "constraint controller_fact_kind_known CHECK ((kind = ANY (ARRAY['promoted'::text, 'failed'::text, 'name_published'::text, 'name_withdrawn'::text])))",
      "constraint controller_fact_terminal_shape CHECK (((kind = ANY (ARRAY['promoted'::text, 'failed'::text])) = ((request_id IS NOT NULL) AND (approval_id IS NOT NULL))))",
      'constraint controller_fact_pkey PRIMARY KEY (fact_id)',
      'index portal.controller_fact_pkey CREATE UNIQUE INDEX controller_fact_pkey ON portal.controller_fact USING btree (fact_id)',
      'index portal.controller_fact_hostname_recorded CREATE INDEX controller_fact_hostname_recorded ON portal.controller_fact USING btree (hostname, recorded_at)',
      "index portal.controller_fact_one_terminal CREATE UNIQUE INDEX controller_fact_one_terminal ON portal.controller_fact USING btree (request_id) WHERE (kind = ANY (ARRAY['promoted'::text, 'failed'::text]))",
      'trigger controller_fact_approval_live CREATE TRIGGER controller_fact_approval_live BEFORE INSERT ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.controller_fact_approval_live()',
    ],
    revised: [
      {
        since: CONTROLLER_FACT,
        replaces: '',
        lines: [
          `column fact_id uuid notnull=true ${PLAIN}`,
          `column kind text notnull=true ${PLAIN}`,
          `column request_id uuid notnull=false ${PLAIN}`,
          `column approval_id uuid notnull=false ${PLAIN}`,
          `column step text notnull=false ${PLAIN}`,
          `column reason text notnull=false ${PLAIN}`,
          `column hostname text notnull=false ${PLAIN}`,
          `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
          'default fact_id gen_random_uuid()',
          'default recorded_at clock_timestamp()',
          "constraint controller_fact_failed_shape CHECK ((((kind = 'failed'::text) AND (step ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text) AND (reason ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text)) OR ((kind <> 'failed'::text) AND (step IS NULL) AND (reason IS NULL))))",
          "constraint controller_fact_hostname_shape CHECK ((((kind = ANY (ARRAY['name_published'::text, 'name_withdrawn'::text])) = (hostname IS NOT NULL)) AND ((hostname IS NULL) OR (hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'::text))))",
          "constraint controller_fact_kind_known CHECK ((kind = ANY (ARRAY['promoted'::text, 'failed'::text, 'name_published'::text, 'name_withdrawn'::text])))",
          "constraint controller_fact_terminal_shape CHECK (((kind = ANY (ARRAY['promoted'::text, 'failed'::text])) = ((request_id IS NOT NULL) AND (approval_id IS NOT NULL))))",
          'constraint controller_fact_pkey PRIMARY KEY (fact_id)',
          'index portal.controller_fact_pkey CREATE UNIQUE INDEX controller_fact_pkey ON portal.controller_fact USING btree (fact_id)',
          'index portal.controller_fact_hostname_recorded CREATE INDEX controller_fact_hostname_recorded ON portal.controller_fact USING btree (hostname, recorded_at)',
          "index portal.controller_fact_one_final_per_approval CREATE UNIQUE INDEX controller_fact_one_final_per_approval ON portal.controller_fact USING btree (approval_id) WHERE (kind = ANY (ARRAY['promoted'::text, 'failed'::text]))",
          "index portal.controller_fact_one_promoted CREATE UNIQUE INDEX controller_fact_one_promoted ON portal.controller_fact USING btree (request_id) WHERE (kind = 'promoted'::text)",
          'trigger controller_fact_insert_guard CREATE TRIGGER controller_fact_insert_guard BEFORE INSERT ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.controller_fact_insert_guard()',
          'trigger controller_fact_frozen CREATE TRIGGER controller_fact_frozen BEFORE DELETE OR UPDATE ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.controller_fact_frozen()',
          'trigger controller_fact_no_truncate CREATE TRIGGER controller_fact_no_truncate BEFORE TRUNCATE ON portal.controller_fact FOR EACH STATEMENT EXECUTE FUNCTION portal.controller_fact_frozen()',
        ],
      },
      {
        since: DEMO_HOLD,
        replaces: '',
        lines: [
          `column fact_id uuid notnull=true ${PLAIN}`,
          `column kind text notnull=true ${PLAIN}`,
          `column request_id uuid notnull=false ${PLAIN}`,
          `column approval_id uuid notnull=false ${PLAIN}`,
          `column step text notnull=false ${PLAIN}`,
          `column reason text notnull=false ${PLAIN}`,
          `column hostname text notnull=false ${PLAIN}`,
          `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
          'default fact_id gen_random_uuid()',
          'default recorded_at clock_timestamp()',
          "constraint controller_fact_failed_shape CHECK ((((kind = 'failed'::text) AND (step ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text) AND (reason ~ '^[a-z0-9][a-z0-9-]{0,63}$'::text)) OR ((kind <> 'failed'::text) AND (step IS NULL) AND (reason IS NULL))))",
          "constraint controller_fact_hostname_shape CHECK ((((kind = ANY (ARRAY['name_published'::text, 'name_withdrawn'::text])) = (hostname IS NOT NULL)) AND ((hostname IS NULL) OR (hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'::text))))",
          "constraint controller_fact_kind_known CHECK ((kind = ANY (ARRAY['promoted'::text, 'failed'::text, 'name_published'::text, 'name_withdrawn'::text])))",
          "constraint controller_fact_terminal_shape CHECK (((kind = ANY (ARRAY['promoted'::text, 'failed'::text])) = ((request_id IS NOT NULL) AND (approval_id IS NOT NULL))))",
          'constraint controller_fact_pkey PRIMARY KEY (fact_id)',
          'index portal.controller_fact_pkey CREATE UNIQUE INDEX controller_fact_pkey ON portal.controller_fact USING btree (fact_id)',
          'index portal.controller_fact_hostname_recorded CREATE INDEX controller_fact_hostname_recorded ON portal.controller_fact USING btree (hostname, recorded_at)',
          "index portal.controller_fact_one_final_per_approval CREATE UNIQUE INDEX controller_fact_one_final_per_approval ON portal.controller_fact USING btree (approval_id) WHERE (kind = ANY (ARRAY['promoted'::text, 'failed'::text]))",
          "index portal.controller_fact_one_promoted CREATE UNIQUE INDEX controller_fact_one_promoted ON portal.controller_fact USING btree (request_id) WHERE (kind = 'promoted'::text)",
          'trigger controller_fact_insert_guard CREATE TRIGGER controller_fact_insert_guard BEFORE INSERT ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.controller_fact_insert_guard()',
          'trigger controller_fact_frozen CREATE TRIGGER controller_fact_frozen BEFORE DELETE OR UPDATE ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.controller_fact_frozen()',
          'trigger controller_fact_no_truncate CREATE TRIGGER controller_fact_no_truncate BEFORE TRUNCATE ON portal.controller_fact FOR EACH STATEMENT EXECUTE FUNCTION portal.controller_fact_frozen()',
          'trigger controller_fact_release_hold CREATE TRIGGER controller_fact_release_hold AFTER INSERT ON portal.controller_fact FOR EACH ROW EXECUTE FUNCTION portal.demo_upgrade_hold_release_on_promotion()',
        ],
      },
    ],
  },
  'portal.support_access_reading': {
    since: SUPPORT_ACCESS,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column state text notnull=true ${PLAIN}`,
      `column lane text notnull=false ${PLAIN}`,
      `column granted_at timestamp with time zone notnull=false ${PLAIN}`,
      `column deadline_at timestamp with time zone notnull=false ${PLAIN}`,
      `column observed_at timestamp with time zone notnull=true ${PLAIN}`,
      "constraint support_access_reading_lane_known CHECK ((lane = ANY (ARRAY['consented'::text, " +
        "'incident'::text])))",
      'constraint support_access_reading_pkey PRIMARY KEY (tenant_id)',
      "constraint support_access_reading_state_known CHECK ((state = ANY (ARRAY['open'::text, " +
        "'closed'::text, 'unknown'::text])))",
      'constraint support_access_reading_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.support_access_reading_pkey CREATE UNIQUE INDEX support_access_reading_pkey ' +
        'ON portal.support_access_reading USING btree (tenant_id)',
    ],
  },
  'portal.tenant_billing': {
    since: TENANT_BILLING,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column billing_reference text notnull=false ${PLAIN}`,
      `column payment_state text notnull=true ${PLAIN}`,
      `column state_changed_at timestamp with time zone notnull=true ${PLAIN}`,
      'default state_changed_at now()',
      "constraint tenant_billing_payment_state_known CHECK ((payment_state = ANY (ARRAY['unpaid'::text, " +
        "'paid'::text, 'overdue'::text])))",
      'constraint tenant_billing_pkey PRIMARY KEY (tenant_id)',
      "constraint tenant_billing_reference_not_card_like CHECK ((billing_reference !~ '^([_.:-]?[0-9]){12,}$'::text))",
      "constraint tenant_billing_reference_shape CHECK ((billing_reference ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{2,63}$'::text))",
      'constraint tenant_billing_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.tenant_billing_pkey CREATE UNIQUE INDEX tenant_billing_pkey ' +
        'ON portal.tenant_billing USING btree (tenant_id)',
    ],
  },
  'portal.support_access_request': {
    since: SUPPORT_ACCESS,
    lines: [
      `column request_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      `column status text notnull=true ${PLAIN}`,
      'default request_id gen_random_uuid()',
      'default requested_at now()',
      "default status 'open'::text",
      'constraint support_access_request_pkey PRIMARY KEY (request_id)',
      "constraint support_access_request_status_known CHECK ((status = ANY (ARRAY['open'::text, " +
        "'dealt_with'::text])))",
      'constraint support_access_request_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.support_access_request_one_open CREATE UNIQUE INDEX ' +
        'support_access_request_one_open ON portal.support_access_request USING btree ' +
        "(tenant_id) WHERE (status = 'open'::text)",
      'index portal.support_access_request_pkey CREATE UNIQUE INDEX support_access_request_pkey ' +
        'ON portal.support_access_request USING btree (request_id)',
    ],
  },
  'portal.professional_enquiry': {
    since: PROFESSIONAL_ENQUIRY,
    lines: [
      `column enquiry_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      'default enquiry_id gen_random_uuid()',
      'default recorded_at now()',
      'constraint professional_enquiry_pkey PRIMARY KEY (enquiry_id)',
      'constraint professional_enquiry_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.professional_enquiry_pkey CREATE UNIQUE INDEX professional_enquiry_pkey ' +
        'ON portal.professional_enquiry USING btree (enquiry_id)',
    ],
  },
  'portal.tenant_erasure_request': {
    since: TENANT_ERASURE,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      `column status text notnull=true ${PLAIN}`,
      `column key_destroyed_at timestamp with time zone notnull=false ${PLAIN}`,
      'default requested_at now()',
      "default status 'requested'::text",
      "constraint tenant_erasure_request_destroyed_moment CHECK ((((status = 'requested'::text) AND " +
        "(key_destroyed_at IS NULL)) OR ((status = 'key_destroyed'::text) AND (key_destroyed_at IS NOT NULL))))",
      'constraint tenant_erasure_request_pkey PRIMARY KEY (tenant_id)',
      "constraint tenant_erasure_request_status_known CHECK ((status = ANY (ARRAY['requested'::text, " +
        "'key_destroyed'::text])))",
      'constraint tenant_erasure_request_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.tenant_erasure_request_pkey CREATE UNIQUE INDEX tenant_erasure_request_pkey ' +
        'ON portal.tenant_erasure_request USING btree (tenant_id)',
    ],
  },
  'portal.document_version': {
    since: DOCUMENTS,
    lines: [
      `column kind text notnull=true ${PLAIN}`,
      `column version integer notnull=true ${PLAIN}`,
      `column title text notnull=true ${PLAIN}`,
      `column body text notnull=true ${PLAIN}`,
      `column entries jsonb notnull=true ${PLAIN}`,
      `column published_at timestamp with time zone notnull=true ${PLAIN}`,
      `column effective_at timestamp with time zone notnull=true ${PLAIN}`,
      `column notice_days integer notnull=true ${PLAIN}`,
      "default entries '[]'::jsonb",
      'default published_at now()',
      'default notice_days 0',
      "constraint document_version_kind_known CHECK ((kind = ANY (ARRAY['terms'::text, " +
        "'usage'::text, 'subprocessors'::text])))",
      'constraint document_version_kind_version_pk PRIMARY KEY (kind, version)',
      "constraint document_version_notice_elapsed CHECK (((kind <> 'subprocessors'::text) OR " +
        '(effective_at >= (published_at + make_interval(hours => (notice_days * 24))))))',
      'constraint document_version_notice_not_negative CHECK ((notice_days >= 0))',
      "constraint document_version_subprocessors_noticed CHECK (((kind <> 'subprocessors'::text) " +
        'OR (notice_days >= 30)))',
      'constraint document_version_version_positive CHECK ((version >= 1))',
      'index portal.document_version_kind_version_pk CREATE UNIQUE INDEX ' +
        'document_version_kind_version_pk ON portal.document_version USING btree (kind, version)',
    ],
  },
  'portal.document_acceptance': {
    since: DOCUMENTS,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column kind text notnull=true ${PLAIN}`,
      `column version integer notnull=true ${PLAIN}`,
      `column accepted_by text notnull=true ${PLAIN}`,
      `column accepted_at timestamp with time zone notnull=true ${PLAIN}`,
      "constraint document_acceptance_kind_acceptable CHECK ((kind = ANY (ARRAY['terms'::text, " +
        "'usage'::text])))",
      'constraint document_acceptance_kind_version_document_version_kind_version_ FOREIGN KEY ' +
        '(kind, version) REFERENCES portal.document_version(kind, version)',
      'constraint document_acceptance_tenant_id_kind_version_pk PRIMARY KEY ' +
        '(tenant_id, kind, version)',
      'constraint document_acceptance_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.document_acceptance_tenant_id_kind_version_pk CREATE UNIQUE INDEX ' +
        'document_acceptance_tenant_id_kind_version_pk ON portal.document_acceptance ' +
        'USING btree (tenant_id, kind, version)',
    ],
    // The name and the address the sign-in gave, added by the identity migration. The check
    // text is as PostgreSQL 14 prints it; the run step in the run file compares it with a server.
    added: [
      {
        since: DOCUMENT_ACCEPTANCE_IDENTITY,
        lines: [
          `column accepted_name text notnull=false ${PLAIN}`,
          `column accepted_address text notnull=false ${PLAIN}`,
          'constraint document_acceptance_accepted_address_shape CHECK (((accepted_address IS NULL) OR ' +
            '(((char_length(accepted_address) >= 1) AND (char_length(accepted_address) <= 200)) AND ' +
            "(accepted_address !~ '[[:cntrl:]]'::text))))",
          'constraint document_acceptance_accepted_name_shape CHECK (((accepted_name IS NULL) OR ' +
            '(((char_length(accepted_name) >= 1) AND (char_length(accepted_name) <= 200)) AND ' +
            "(accepted_name !~ '[[:cntrl:]]'::text))))",
        ],
      },
    ],
  },
  'portal.moderation_setting': {
    since: MODERATION,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column check_id text notnull=true ${PLAIN}`,
      `column enabled boolean notnull=true ${PLAIN}`,
      `column sensitivity text notnull=true ${PLAIN}`,
      `column updated_by text notnull=true ${PLAIN}`,
      `column updated_at timestamp with time zone notnull=true ${PLAIN}`,
      "constraint moderation_setting_check_configurable CHECK ((check_id = ANY (ARRAY['harassment'::text, " +
        "'spam'::text, 'sexual_content'::text, 'self_harm'::text, 'off_topic'::text])))",
      "constraint moderation_setting_sensitivity_known CHECK ((sensitivity = ANY (ARRAY['low'::text, " +
        "'medium'::text, 'high'::text])))",
      'constraint moderation_setting_tenant_id_check_id_pk PRIMARY KEY (tenant_id, check_id)',
      'constraint moderation_setting_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.moderation_setting_tenant_id_check_id_pk CREATE UNIQUE INDEX ' +
        'moderation_setting_tenant_id_check_id_pk ON portal.moderation_setting ' +
        'USING btree (tenant_id, check_id)',
    ],
  },
  'portal.moderation_item': {
    since: QUEUE,
    lines: [
      `column id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column subject_kind text notnull=true ${PLAIN}`,
      `column subject_id text notnull=true ${PLAIN}`,
      `column member_id text notnull=true ${PLAIN}`,
      `column classifiers jsonb notnull=true ${PLAIN}`,
      `column status text notnull=true ${PLAIN}`,
      `column decided_by text notnull=true ${PLAIN}`,
      `column decided_at timestamp with time zone notnull=true ${PLAIN}`,
      'default id gen_random_uuid()',
      "constraint moderation_item_classifiers_array CHECK ((jsonb_typeof(classifiers) = 'array'::text))",
      'constraint moderation_item_pkey PRIMARY KEY (id)',
      "constraint moderation_item_references_bounded CHECK (((subject_id ~ '^[A-Za-z0-9_.:-]{1,64}$'::text) " +
        "AND (member_id ~ '^[A-Za-z0-9_.:-]{1,64}$'::text) AND (decided_by ~ '^[A-Za-z0-9_.:-]{1,64}$'::text)))",
      "constraint moderation_item_status_known CHECK ((status = ANY (ARRAY['held'::text, " +
        "'released'::text, 'removed'::text, 'expired'::text])))",
      "constraint moderation_item_subject_kind_known CHECK ((subject_kind = ANY (ARRAY['comment'::text, " +
        "'post'::text])))",
      'constraint moderation_item_subject_unique UNIQUE (tenant_id, subject_kind, subject_id)',
      'constraint moderation_item_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.moderation_item_pkey CREATE UNIQUE INDEX moderation_item_pkey ' +
        'ON portal.moderation_item USING btree (id)',
      'index portal.moderation_item_subject_unique CREATE UNIQUE INDEX moderation_item_subject_unique ' +
        'ON portal.moderation_item USING btree (tenant_id, subject_kind, subject_id)',
    ],
  },
  'portal.custom_domain_request': {
    since: CUSTOM_DOMAIN,
    lines: [
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column fqdn text notnull=true ${PLAIN}`,
      `column verification_token text notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      `constraint custom_domain_request_fqdn_shape CHECK (((fqdn ~ '${FQDN_REGEX}'::text) AND (length(fqdn) <= 253)))`,
      'constraint custom_domain_request_tenant_id_fqdn_pk PRIMARY KEY (tenant_id, fqdn)',
      'constraint custom_domain_request_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      "constraint custom_domain_request_token_shape CHECK ((verification_token ~ '^[a-z2-7]{32}$'::text))",
      'index portal.custom_domain_request_tenant_id_fqdn_pk CREATE UNIQUE INDEX ' +
        'custom_domain_request_tenant_id_fqdn_pk ON portal.custom_domain_request ' +
        'USING btree (tenant_id, fqdn)',
    ],
  },
  'portal.connected_domain': {
    since: CUSTOM_DOMAIN,
    lines: [
      `column fqdn text notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column connected_at timestamp with time zone notnull=true ${PLAIN}`,
      `constraint connected_domain_fqdn_shape CHECK (((fqdn ~ '${FQDN_REGEX}'::text) AND (length(fqdn) <= 253)))`,
      'constraint connected_domain_pkey PRIMARY KEY (fqdn)',
      'constraint connected_domain_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY ' +
        '(tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      'index portal.connected_domain_pkey CREATE UNIQUE INDEX connected_domain_pkey ON ' +
        'portal.connected_domain USING btree (fqdn)',
    ],
  },
  'portal.demo_state_event': {
    since: DEMO_LIFECYCLE,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column extension_days integer notnull=true ${PLAIN}`,
      `column from_state text notnull=false ${PLAIN}`,
      `column lease_ends_at timestamp with time zone notnull=false ${PLAIN}`,
      `column lease_issued_at timestamp with time zone notnull=false ${PLAIN}`,
      `column previous_sequence integer notnull=false ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      `column sequence integer notnull=true ${PLAIN}`,
      `column to_state text notnull=true ${PLAIN}`,
      'default extension_days 0',
      'default recorded_at now()',
      'constraint demo_state_event_continues_previous_fk FOREIGN KEY (demo_id, ' +
        'previous_sequence, from_state) REFERENCES portal.demo_state_event(demo_id, sequence, to_state)',
      'constraint demo_state_event_demo_id_sequence_pk PRIMARY KEY (demo_id, sequence)',
      'constraint demo_state_event_demo_sequence_state_unique UNIQUE (demo_id, sequence, ' +
        'to_state)',
      'constraint demo_state_event_extension_only_extended CHECK (((extension_days >= 0) AND ' +
        "((extension_days = 0) OR (to_state = 'EXTENDED'::text))))",
      'constraint demo_state_event_lease_by_state CHECK ((((to_state = ANY ' +
        "(ARRAY['VERIFIED'::text, 'WAITING'::text, 'CLAIMED'::text])) AND (lease_ends_at IS NULL)) OR ((to_state = ANY (ARRAY['PROVISIONING'::text, 'LIVE'::text, 'EXTENDED'::text, 'EXPIRING'::text, 'REBUILDING'::text, 'PROMOTING'::text, 'PROMOTED'::text, 'PURGED'::text])) AND (lease_ends_at IS NOT NULL)) OR (to_state = ANY (ARRAY['FAILED'::text, 'KILLED'::text, 'FROZEN'::text]))))",
      'constraint demo_state_event_lease_complete CHECK (((lease_issued_at IS NULL) = ' +
        '(lease_ends_at IS NULL)))',
      'constraint demo_state_event_lease_finite CHECK ((lease_ends_at > lease_issued_at))',
      'constraint demo_state_event_sequence_chain CHECK (((sequence >= 1) AND ((sequence = ' +
        '1) = (previous_sequence IS NULL)) AND ((previous_sequence IS NULL) = (from_state IS NULL)) AND ((previous_sequence IS NULL) OR (previous_sequence = (sequence - 1)))))',
      "constraint demo_state_event_term_set CHECK (((to_state <> 'PROVISIONING'::text) OR " +
        '((lease_issued_at = recorded_at) AND (lease_ends_at = (lease_issued_at + make_interval(hours => 168))))))',
      "constraint demo_state_event_transition_allowed CHECK ((((from_state IS NULL) AND (sequence = 1) AND (to_state = 'VERIFIED'::text)) OR ((from_state IS NOT NULL) AND (((from_state = 'VERIFIED'::text) AND (to_state = ANY (ARRAY['CLAIMED'::text, 'WAITING'::text])))" +
        " OR ((from_state = 'WAITING'::text) AND (to_state = 'CLAIMED'::text))" +
        " OR ((from_state = 'CLAIMED'::text) AND (to_state = ANY (ARRAY['PROVISIONING'::text, 'WAITING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'PROVISIONING'::text) AND (to_state = ANY (ARRAY['LIVE'::text, 'FAILED'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'LIVE'::text) AND (to_state = ANY (ARRAY['EXPIRING'::text, 'EXTENDED'::text, 'PROMOTING'::text, 'REBUILDING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'EXTENDED'::text) AND (to_state = ANY (ARRAY['EXPIRING'::text, 'PROMOTING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'EXPIRING'::text) AND (to_state = ANY (ARRAY['PURGED'::text, 'EXTENDED'::text, 'PROMOTING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'REBUILDING'::text) AND (to_state = ANY (ARRAY['LIVE'::text, 'FAILED'::text, 'KILLED'::text, 'FROZEN'::text])))" +
        " OR ((from_state = 'PROMOTING'::text) AND (to_state = ANY (ARRAY['PROMOTED'::text, 'LIVE'::text, 'EXTENDED'::text, 'EXPIRING'::text, 'KILLED'::text, 'FROZEN'::text])))))))",
      'index portal.demo_state_event_demo_id_sequence_pk CREATE UNIQUE INDEX ' +
        'demo_state_event_demo_id_sequence_pk ON portal.demo_state_event USING btree (demo_id, sequence)',
      'index portal.demo_state_event_demo_sequence_state_unique CREATE UNIQUE INDEX ' +
        'demo_state_event_demo_sequence_state_unique ON portal.demo_state_event USING btree (demo_id, sequence, to_state)',
    ],
    revised: [
      {
        since: DEMO_REBUILD,
        replaces: 'constraint demo_state_event_transition_allowed CHECK',
        lines: [
          "constraint demo_state_event_transition_allowed CHECK ((((from_state IS NULL) AND (sequence = 1) AND (to_state = 'VERIFIED'::text)) OR ((from_state IS NOT NULL) AND (((from_state = 'VERIFIED'::text) AND (to_state = ANY (ARRAY['CLAIMED'::text, 'WAITING'::text])))" +
            " OR ((from_state = 'WAITING'::text) AND (to_state = 'CLAIMED'::text))" +
            " OR ((from_state = 'CLAIMED'::text) AND (to_state = ANY (ARRAY['PROVISIONING'::text, 'WAITING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'PROVISIONING'::text) AND (to_state = ANY (ARRAY['LIVE'::text, 'FAILED'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'LIVE'::text) AND (to_state = ANY (ARRAY['EXPIRING'::text, 'EXTENDED'::text, 'PROMOTING'::text, 'REBUILDING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'EXTENDED'::text) AND (to_state = ANY (ARRAY['EXPIRING'::text, 'PROMOTING'::text, 'REBUILDING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'EXPIRING'::text) AND (to_state = ANY (ARRAY['PURGED'::text, 'EXTENDED'::text, 'PROMOTING'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'REBUILDING'::text) AND (to_state = ANY (ARRAY['LIVE'::text, 'EXTENDED'::text, 'FAILED'::text, 'KILLED'::text, 'FROZEN'::text])))" +
            " OR ((from_state = 'PROMOTING'::text) AND (to_state = ANY (ARRAY['PROMOTED'::text, 'LIVE'::text, 'EXTENDED'::text, 'EXPIRING'::text, 'KILLED'::text, 'FROZEN'::text])))))))",
        ],
      },
    ],
  },
  'portal.hostname_register': {
    since: DEMO_LIFECYCLE,
    lines: [
      `column allocated_at timestamp with time zone notnull=true ${PLAIN}`,
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column label text notnull=true ${PLAIN}`,
      'default allocated_at now()',
      'constraint hostname_register_demo_id_unique UNIQUE (demo_id)',
      "constraint hostname_register_label_shape CHECK ((label ~ '^[a-z2-7]{20}$'::text))",
      'constraint hostname_register_pkey PRIMARY KEY (label)',
      'index portal.hostname_register_demo_id_unique CREATE UNIQUE INDEX ' +
        'hostname_register_demo_id_unique ON portal.hostname_register USING btree (demo_id)',
      'index portal.hostname_register_pkey CREATE UNIQUE INDEX hostname_register_pkey ON ' +
        'portal.hostname_register USING btree (label)',
    ],
  },
  'portal.hostname_retirement': {
    since: DEMO_LIFECYCLE,
    lines: [
      `column label text notnull=true ${PLAIN}`,
      `column retired_at timestamp with time zone notnull=true ${PLAIN}`,
      'default retired_at now()',
      'constraint hostname_retirement_label_hostname_register_label_fk FOREIGN KEY (label) ' +
        'REFERENCES portal.hostname_register(label)',
      'constraint hostname_retirement_pkey PRIMARY KEY (label)',
      'index portal.hostname_retirement_pkey CREATE UNIQUE INDEX hostname_retirement_pkey ON ' +
        'portal.hostname_retirement USING btree (label)',
    ],
  },
  'portal.demo_request': {
    since: DEMO_REQUEST,
    lines: [
      `column accent_colour text notnull=false ${PLAIN}`,
      `column consent_wording text notnull=true ${PLAIN}`,
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column description text notnull=false ${PLAIN}`,
      `column explainer_wording text notnull=true ${PLAIN}`,
      `column font text notnull=false ${PLAIN}`,
      `column import_source text notnull=false ${PLAIN}`,
      `column logo_hash text notnull=false ${PLAIN}`,
      `column new_to_ghost boolean notnull=true ${PLAIN}`,
      `column outlet_type text notnull=true ${PLAIN}`,
      `column publication_name text notnull=true ${PLAIN}`,
      `column submitted_at timestamp with time zone notnull=true ${PLAIN}`,
      `column theme text notnull=false ${PLAIN}`,
      `column verified_address text notnull=true ${PLAIN}`,
      `column verified_subject text notnull=true ${PLAIN}`,
      'default submitted_at now()',
      'constraint demo_request_address_shape CHECK (((verified_address = lower(verified_address)) AND ' +
        "(char_length(verified_address) <= 254) AND (verified_address ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'::text)))",
      'constraint demo_request_choices_shape CHECK ((((theme IS NULL) OR ' +
        "(theme ~ '^[a-z0-9-]{1,40}$'::text)) AND ((font IS NULL) OR " +
        "(font ~ '^[a-z0-9-]{1,40}$'::text)) AND (outlet_type ~ '^[a-z0-9-]{1,40}$'::text)))",
      "constraint demo_request_colour_shape CHECK (((accent_colour IS NULL) OR (accent_colour ~ '^#[0-9a-f]{6}$'::text)))",
      'constraint demo_request_description_length CHECK (((description IS NULL) OR ' +
        '((char_length(description) >= 1) AND (char_length(description) <= 500))))',
      'constraint demo_request_import_source_length CHECK (((import_source IS NULL) OR ' +
        '((char_length(import_source) >= 1) AND (char_length(import_source) <= 100))))',
      "constraint demo_request_logo_hash_shape CHECK (((logo_hash IS NULL) OR (logo_hash ~ '^[0-9a-f]{64}$'::text)))",
      'constraint demo_request_name_length CHECK (((char_length(publication_name) >= 1) AND ' +
        '(char_length(publication_name) <= 100)))',
      'constraint demo_request_pkey PRIMARY KEY (demo_id)',
      'constraint demo_request_subject_length CHECK (((char_length(verified_subject) >= 1) AND ' +
        '(char_length(verified_subject) <= 255)))',
      'constraint demo_request_verified_address_unique UNIQUE (verified_address)',
      'constraint demo_request_wording_length CHECK ((((char_length(consent_wording) >= 1) AND ' +
        '(char_length(consent_wording) <= 2000)) AND ((char_length(explainer_wording) >= 1) AND ' +
        '(char_length(explainer_wording) <= 2000))))',
      'index portal.demo_request_pkey CREATE UNIQUE INDEX demo_request_pkey ON ' +
        'portal.demo_request USING btree (demo_id)',
      'index portal.demo_request_verified_address_unique CREATE UNIQUE INDEX ' +
        'demo_request_verified_address_unique ON portal.demo_request USING btree (verified_address)',
    ],
    // One open request per verified address, replacing the all-time constraint.
    revised: [
      { since: OPEN_CLAIM, replaces: 'constraint demo_request_verified_address_unique', lines: [] },
      {
        since: OPEN_CLAIM,
        replaces: 'index portal.demo_request_verified_address_unique',
        lines: [],
      },
      {
        since: FORM_ANSWERS,
        replaces: 'column consent_wording text',
        lines: [`column consent_wording text notnull=false ${PLAIN}`],
      },
    ],
    added: [
      {
        since: OPEN_CLAIM,
        lines: [
          `column claim_open boolean notnull=true ${PLAIN}`,
          'default claim_open true',
          'index portal.demo_request_one_open_claim_per_address CREATE UNIQUE INDEX ' +
            'demo_request_one_open_claim_per_address ON portal.demo_request USING btree ' +
            '(verified_address) WHERE claim_open',
        ],
      },
      {
        since: FORM_ANSWERS,
        lines: [
          `column outlet_type_other text notnull=false ${PLAIN}`,
          'constraint demo_request_outlet_type_other_length CHECK (((outlet_type_other IS NULL) OR ' +
            '((char_length(outlet_type_other) >= 1) AND (char_length(outlet_type_other) <= 100))))',
        ],
      },
      {
        since: ERASE_UNAPPROVED,
        lines: [
          'trigger demo_request_erasure_owed CREATE TRIGGER demo_request_erasure_owed BEFORE INSERT ON ' +
            'portal.demo_request FOR EACH ROW EXECUTE FUNCTION portal.demo_request_erasure_owed()',
        ],
      },
      {
        since: TRIAL_ERASURE,
        lines: [
          'trigger demo_request_erased_mark CREATE TRIGGER demo_request_erased_mark BEFORE INSERT ON ' +
            'portal.demo_request FOR EACH ROW EXECUTE FUNCTION portal.demo_request_erased_mark()',
        ],
      },
    ],
  },
  'portal.demo_extension_request': {
    since: DEMO_EXTENSION,
    lines: [
      `column audience_size text notnull=true ${PLAIN}`,
      `column charges_readers boolean notnull=true ${PLAIN}`,
      `column consent_wording text notnull=true ${PLAIN}`,
      `column consented_at timestamp with time zone notnull=true ${PLAIN}`,
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column move_when text notnull=true ${PLAIN}`,
      `column still_evaluating text notnull=true ${PLAIN}`,
      `column what_is_missing text notnull=false ${PLAIN}`,
      'default consented_at now()',
      "constraint demo_extension_request_choices_shape CHECK (((audience_size ~ '^[a-z0-9-]{1,40}$'::text) AND " +
        "(move_when ~ '^[a-z0-9-]{1,40}$'::text)))",
      'constraint demo_extension_request_consent_wording_length CHECK (((char_length(consent_wording) >= 1) AND ' +
        '(char_length(consent_wording) <= 2000)))',
      'constraint demo_extension_request_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id)',
      'constraint demo_extension_request_evaluating_length CHECK (((char_length(still_evaluating) >= 1) AND ' +
        '(char_length(still_evaluating) <= 500)))',
      'constraint demo_extension_request_missing_length CHECK (((what_is_missing IS NULL) OR ' +
        '((char_length(what_is_missing) >= 1) AND (char_length(what_is_missing) <= 500))))',
      'constraint demo_extension_request_pkey PRIMARY KEY (demo_id)',
      'index portal.demo_extension_request_pkey CREATE UNIQUE INDEX demo_extension_request_pkey ON ' +
        'portal.demo_extension_request USING btree (demo_id)',
    ],
  },
  'portal.demo_slot_binding': {
    since: DEMO_SLOT,
    lines: [
      `column bound_at timestamp with time zone notnull=true ${PLAIN}`,
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column slot integer notnull=true ${PLAIN}`,
      'default bound_at now()',
      'constraint demo_slot_binding_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id)',
      'constraint demo_slot_binding_pkey PRIMARY KEY (demo_id)',
      'constraint demo_slot_binding_slot_range CHECK (((slot >= 0) AND (slot <= 5)))',
      'index portal.demo_slot_binding_pkey CREATE UNIQUE INDEX demo_slot_binding_pkey ON ' +
        'portal.demo_slot_binding USING btree (demo_id)',
    ],
  },
  'portal.demo_end_request': {
    since: DEMO_END,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      'default requested_at now()',
      'constraint demo_end_request_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id)',
      'constraint demo_end_request_pkey PRIMARY KEY (demo_id)',
      'index portal.demo_end_request_pkey CREATE UNIQUE INDEX demo_end_request_pkey ON ' +
        'portal.demo_end_request USING btree (demo_id)',
    ],
    // The hold's pre-check (0040) is an extra before that migration, so a server at 0039 verifies.
    added: [
      {
        since: DEMO_HOLD,
        lines: [
          'trigger demo_end_request_held_guard CREATE TRIGGER demo_end_request_held_guard BEFORE INSERT ON portal.demo_end_request FOR EACH ROW EXECUTE FUNCTION portal.demo_end_request_held_guard()',
        ],
      },
    ],
  },
  'portal.demo_upgrade_hold': {
    since: DEMO_HOLD,
    lines: [
      `column hold_event_id uuid notnull=true ${PLAIN}`,
      `column hold_id uuid notnull=true ${PLAIN}`,
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      `column kind text notnull=true ${PLAIN}`,
      `column reason text notnull=false ${PLAIN}`,
      `column recorded_at timestamp with time zone notnull=true ${PLAIN}`,
      'default hold_event_id gen_random_uuid()',
      'default recorded_at now()',
      'constraint demo_upgrade_hold_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) REFERENCES portal.demo_request(demo_id)',
      'constraint demo_upgrade_hold_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) REFERENCES portal.tenant_register(tenant_id)',
      "constraint demo_upgrade_hold_kind_known CHECK ((kind = ANY (ARRAY['held'::text, 'released'::text])))",
      "constraint demo_upgrade_hold_shape CHECK ((((kind = 'held'::text) AND (reason IS NULL) AND (hold_event_id = hold_id)) OR ((kind = 'released'::text) AND (reason = ANY (ARRAY['controller-not-recorded'::text, 'promotion-recorded'::text, 'erasure-requested'::text])) AND (hold_event_id <> hold_id))))",
      'constraint demo_upgrade_hold_pkey PRIMARY KEY (hold_event_id)',
      'index portal.demo_upgrade_hold_pkey CREATE UNIQUE INDEX demo_upgrade_hold_pkey ON portal.demo_upgrade_hold USING btree (hold_event_id)',
      "index portal.demo_upgrade_hold_one_held CREATE UNIQUE INDEX demo_upgrade_hold_one_held ON portal.demo_upgrade_hold USING btree (hold_id) WHERE (kind = 'held'::text)",
      "index portal.demo_upgrade_hold_one_release CREATE UNIQUE INDEX demo_upgrade_hold_one_release ON portal.demo_upgrade_hold USING btree (hold_id) WHERE (kind = 'released'::text)",
      'index portal.demo_upgrade_hold_by_demo CREATE INDEX demo_upgrade_hold_by_demo ON portal.demo_upgrade_hold USING btree (demo_id)',
      'trigger demo_upgrade_hold_guard CREATE TRIGGER demo_upgrade_hold_guard BEFORE INSERT ON portal.demo_upgrade_hold FOR EACH ROW EXECUTE FUNCTION portal.demo_upgrade_hold_guard()',
      'trigger demo_upgrade_hold_frozen CREATE TRIGGER demo_upgrade_hold_frozen BEFORE DELETE OR UPDATE ON portal.demo_upgrade_hold FOR EACH ROW EXECUTE FUNCTION portal.demo_upgrade_hold_frozen()',
      'trigger demo_upgrade_hold_no_truncate CREATE TRIGGER demo_upgrade_hold_no_truncate BEFORE TRUNCATE ON portal.demo_upgrade_hold FOR EACH STATEMENT EXECUTE FUNCTION portal.demo_upgrade_hold_frozen()',
    ],
  },
  'portal.demo_open_term': {
    since: DEMO_OPEN_TERM,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column set_at timestamp with time zone notnull=true ${PLAIN}`,
      'default set_at now()',
      'constraint demo_open_term_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id) ON DELETE CASCADE',
      'constraint demo_open_term_pkey PRIMARY KEY (demo_id)',
      'index portal.demo_open_term_pkey CREATE UNIQUE INDEX demo_open_term_pkey ON ' +
        'portal.demo_open_term USING btree (demo_id)',
    ],
  },
  'portal.demo_reminder': {
    since: DEMO_REMINDER,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column ends_at timestamp with time zone notnull=true ${PLAIN}`,
      `column claimed_at timestamp with time zone notnull=true ${PLAIN}`,
      'default claimed_at now()',
      'constraint demo_reminder_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id) ON DELETE CASCADE',
      'constraint demo_reminder_demo_id_ends_at_pk PRIMARY KEY (demo_id, ends_at)',
      'index portal.demo_reminder_demo_id_ends_at_pk CREATE UNIQUE INDEX demo_reminder_demo_id_ends_at_pk ON ' +
        'portal.demo_reminder USING btree (demo_id, ends_at)',
    ],
  },
  'portal.demo_ended_mail': {
    since: DEMO_ENDED_MAIL,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column ends_at timestamp with time zone notnull=true ${PLAIN}`,
      `column claimed_at timestamp with time zone notnull=true ${PLAIN}`,
      'default claimed_at now()',
      'constraint demo_ended_mail_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id) ON DELETE CASCADE',
      'constraint demo_ended_mail_demo_id_ends_at_pk PRIMARY KEY (demo_id, ends_at)',
      'index portal.demo_ended_mail_demo_id_ends_at_pk CREATE UNIQUE INDEX demo_ended_mail_demo_id_ends_at_pk ON ' +
        'portal.demo_ended_mail USING btree (demo_id, ends_at)',
    ],
  },
  'portal.demo_stop_request': {
    since: DEMO_STOP,
    lines: [
      `column demo_id uuid notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      'default requested_at now()',
      'constraint demo_stop_request_demo_id_demo_request_demo_id_fk FOREIGN KEY (demo_id) ' +
        'REFERENCES portal.demo_request(demo_id)',
      'constraint demo_stop_request_pkey PRIMARY KEY (demo_id)',
      'index portal.demo_stop_request_pkey CREATE UNIQUE INDEX demo_stop_request_pkey ON ' +
        'portal.demo_stop_request USING btree (demo_id)',
    ],
  },
  'portal.erasure_owed': {
    since: ERASE_UNAPPROVED,
    lines: [
      `column account_removed_at timestamp with time zone notnull=false ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      `column signup_key text notnull=true ${PLAIN}`,
      `column trials_erased_at timestamp with time zone notnull=false ${PLAIN}`,
      'constraint erasure_owed_pkey PRIMARY KEY (signup_key)',
      "constraint erasure_owed_signup_key_shape CHECK ((signup_key ~ '^[0-9a-f]{64}$'::text))",
      'index portal.erasure_owed_pkey CREATE UNIQUE INDEX erasure_owed_pkey ON ' +
        'portal.erasure_owed USING btree (signup_key)',
      'trigger erasure_owed_settled CREATE TRIGGER erasure_owed_settled AFTER INSERT OR UPDATE ON ' +
        'portal.erasure_owed FOR EACH ROW EXECUTE FUNCTION portal.erasure_owed_settled()',
    ],
  },
  'portal.signup_address': {
    since: SIGNUP_ADDRESS,
    lines: [
      `column address text notnull=true ${PLAIN}`,
      `column tenant_id uuid notnull=true ${PLAIN}`,
      'constraint signup_address_pkey PRIMARY KEY (tenant_id)',
      'constraint signup_address_shape CHECK (((address = lower(address)) AND ' +
        "(char_length(address) <= 254) AND (address ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'::text)))",
      'constraint signup_address_tenant_id_tenant_register_tenant_id_fk FOREIGN KEY (tenant_id) ' +
        'REFERENCES portal.tenant_register(tenant_id) ON DELETE CASCADE',
      'index portal.signup_address_pkey CREATE UNIQUE INDEX signup_address_pkey ON ' +
        'portal.signup_address USING btree (tenant_id)',
    ],
  },
  'portal.account_request': {
    since: ACCOUNT_REQUEST,
    lines: [
      `column address text notnull=true ${PLAIN}`,
      `column family_name text notnull=true ${PLAIN}`,
      `column given_name text notnull=true ${PLAIN}`,
      `column requested_at timestamp with time zone notnull=true ${PLAIN}`,
      'default requested_at now()',
      'constraint account_request_address_shape CHECK (((address = lower(address)) AND ' +
        "(char_length(address) <= 254) AND (address ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'::text)))",
      'constraint account_request_family_name_length CHECK (((char_length(family_name) >= 1) AND ' +
        '(char_length(family_name) <= 100)))',
      'constraint account_request_given_name_length CHECK (((char_length(given_name) >= 1) AND ' +
        '(char_length(given_name) <= 100)))',
      'constraint account_request_pkey PRIMARY KEY (address)',
      'index portal.account_request_pkey CREATE UNIQUE INDEX account_request_pkey ON ' +
        'portal.account_request USING btree (address)',
    ],
  },
  'portal.trial_erasure_day': {
    since: TRIAL_ERASURE,
    lines: [
      `column day date notnull=true ${PLAIN}`,
      `column erased integer notnull=true ${PLAIN}`,
      `column held_back integer notnull=true ${PLAIN}`,
      `column ran_at timestamp with time zone notnull=true ${PLAIN}`,
      'constraint trial_erasure_day_counts CHECK (((erased >= 0) AND (held_back >= 0)))',
      'constraint trial_erasure_day_pkey PRIMARY KEY (day)',
      'index portal.trial_erasure_day_pkey CREATE UNIQUE INDEX trial_erasure_day_pkey ON ' +
        'portal.trial_erasure_day USING btree (day)',
    ],
  },
  'portal.trial_mark_key': {
    since: TRIAL_ERASURE,
    lines: [
      `column id boolean notnull=true ${PLAIN}`,
      `column key text notnull=true ${PLAIN}`,
      'default id true',
      'constraint trial_mark_key_one_row CHECK (id)',
      "constraint trial_mark_key_shape CHECK ((key ~ '^[0-9a-f]{64}$'::text))",
      'constraint trial_mark_key_pkey PRIMARY KEY (id)',
      'index portal.trial_mark_key_pkey CREATE UNIQUE INDEX trial_mark_key_pkey ON ' +
        'portal.trial_mark_key USING btree (id)',
    ],
  },
  'portal.trial_erasure_mark': {
    since: TRIAL_ERASURE,
    lines: [
      `column mark text notnull=true ${PLAIN}`,
      `column erased_at timestamp with time zone notnull=true ${PLAIN}`,
      "constraint trial_erasure_mark_shape CHECK ((mark ~ '^[0-9a-f]{64}$'::text))",
      'constraint trial_erasure_mark_pkey PRIMARY KEY (mark)',
      'index portal.trial_erasure_mark_pkey CREATE UNIQUE INDEX trial_erasure_mark_pkey ON ' +
        'portal.trial_erasure_mark USING btree (mark)',
    ],
  },
};

export interface Mechanism {
  id: string;
  name: string;
  /** Lowest server major version the mechanism exists on. */
  since?: number;
  /** Checked outside the command's in-database enumeration. */
  external?: boolean;
}

/** The design note's closed list, M01 to M29. */
export const MECHANISMS: readonly Mechanism[] = [
  { id: 'M01', name: 'role attributes' },
  { id: 'M02', name: 'membership and reach' },
  { id: 'M03', name: 'role and database settings' },
  { id: 'M04', name: 'database ACLs' },
  { id: 'M05', name: 'schema ACLs' },
  { id: 'M06', name: 'relation ACLs' },
  { id: 'M07', name: 'column ACLs' },
  { id: 'M08', name: 'row-security switch' },
  { id: 'M09', name: 'function ACLs and definitions' },
  { id: 'M10', name: 'SECURITY DEFINER' },
  { id: 'M11', name: 'type ACLs' },
  { id: 'M12', name: 'language ACLs' },
  { id: 'M13', name: 'large objects' },
  { id: 'M14', name: 'tablespace ACLs' },
  { id: 'M15', name: 'foreign data wrappers, servers, user mappings' },
  { id: 'M16', name: 'parameter grants', since: 15 },
  { id: 'M17', name: 'default ACLs' },
  { id: 'M18', name: 'ownership' },
  { id: 'M19', name: 'explicit mentions, cluster-wide' },
  { id: 'M20', name: 'row-level security policies' },
  { id: 'M21', name: 'code and shape on manifest tables' },
  { id: 'M22', name: 'event triggers' },
  { id: 'M23', name: 'publications and subscriptions' },
  { id: 'M24', name: 'extensions' },
  { id: 'M25', name: 'catch-all over every catalog with an oid' },
  { id: 'M26', name: 'predefined roles (through M02 reach)', external: true },
  { id: 'M27', name: 'server settings that change checks' },
  { id: 'M28', name: 'pg_hba: loaded rules and cross-database login' },
  { id: 'M29', name: 'system-object ACL drift' },
];

/** Server settings that switch a check off, and the value each must hold (M27). */
export const SETTINGS: Record<string, string> = {
  lo_compat_privileges: 'off',
  shared_preload_libraries: '',
  session_preload_libraries: '',
  local_preload_libraries: '',
};

/** The one extension a database starts with (M24). */
export const EXTENSIONS: readonly string[] = ['plpgsql'];
