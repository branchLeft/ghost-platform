import {
  CONTROLLER,
  DOCUMENTS_READER,
  IDENTITY_ATTACHER,
  MIGRATOR,
  OTHER_DB,
  OWNER,
  PROSPECT,
  PROV_DB,
  PROVISIONER,
  TENANT,
} from './provisionSetup.js';

// One "extra" per mechanism on the design note's closed list, each applied to
// a correctly provisioned database, and one "missing" per ACL family. Each
// names the line the refusal must print and the SQL that undoes it.

export interface Tamper {
  /** The mechanism the refusal must name. */
  id: string;
  title: string;
  /** Statements run as the administrator, in order, each in its database. */
  apply: readonly (readonly [string, string])[];
  undo: readonly (readonly [string, string])[];
  /** A pattern the refusal must print. */
  expect: RegExp;
  /** Lowest server major version the tamper can be made on. */
  since?: number;
  /** Rewrites pg_hba.conf instead of running SQL. */
  hba?: (original: string) => string;
}

const P = PROV_DB;
const O = OTHER_DB;
const PG = 'postgres';

export const EXTRAS: readonly Tamper[] = [
  {
    id: 'M01',
    title: 'a login given CREATEDB',
    apply: [[PG, `ALTER ROLE ${TENANT} CREATEDB`]],
    undo: [[PG, `ALTER ROLE ${TENANT} NOCREATEDB`]],
    expect: new RegExp(`extra M01: role ${TENANT}: .*createdb=true`),
  },
  {
    id: 'M02',
    title: 'a predefined role granted to a portal role',
    apply: [[PG, 'GRANT pg_read_all_data TO portal_tenant']],
    undo: [[PG, 'REVOKE pg_read_all_data FROM portal_tenant']],
    expect: /extra M02: portal_tenant is a member of pg_read_all_data/,
  },
  {
    id: 'M03',
    title: 'a setting on every role in every database (ALTER ROLE ALL SET)',
    apply: [[PG, 'ALTER ROLE ALL SET row_security = off']],
    undo: [[PG, 'ALTER ROLE ALL RESET row_security']],
    expect: /extra M03: setting for every role in every database: row_security=off/,
  },
  {
    id: 'M04',
    title: 'TEMPORARY on the portal database for a login',
    apply: [[PG, `GRANT TEMPORARY ON DATABASE ${P} TO ${TENANT}`]],
    undo: [[PG, `REVOKE TEMPORARY ON DATABASE ${P} FROM ${TENANT}`]],
    expect: new RegExp(`extra M04: TEMPORARY on database ${P} to ${TENANT}`),
  },
  {
    id: 'M05',
    title: 'CREATE on schema portal',
    apply: [[P, 'GRANT CREATE ON SCHEMA portal TO portal_tenant']],
    undo: [[P, 'REVOKE CREATE ON SCHEMA portal FROM portal_tenant']],
    expect: /extra M05: CREATE on schema portal to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'TRUNCATE on the register',
    apply: [[P, 'GRANT TRUNCATE ON portal.tenant_register TO portal_tenant']],
    undo: [[P, 'REVOKE TRUNCATE ON portal.tenant_register FROM portal_tenant']],
    expect: /extra M06: TRUNCATE on table portal.tenant_register to portal_tenant/,
  },
  {
    id: 'M07',
    title: 'a column grant',
    apply: [[P, 'GRANT UPDATE (zitadel_org_id) ON portal.tenant_register TO portal_owner']],
    undo: [[P, 'REVOKE UPDATE (zitadel_org_id) ON portal.tenant_register FROM portal_owner']],
    expect: /extra M07: UPDATE on column portal.tenant_register.zitadel_org_id to portal_owner/,
  },
  {
    id: 'M07',
    title: "the provisioner's INSERT on a register timestamp (a column the manifest leaves out)",
    apply: [[P, 'GRANT INSERT (allocated_at) ON portal.hostname_register TO portal_provisioner']],
    undo: [[P, 'REVOKE INSERT (allocated_at) ON portal.hostname_register FROM portal_provisioner']],
    expect:
      /extra M07: INSERT on column portal.hostname_register.allocated_at to portal_provisioner/,
  },
  {
    id: 'M06',
    title: "the provisioner's INSERT on the whole register, which would cover its timestamp",
    apply: [[P, 'GRANT INSERT ON portal.hostname_register TO portal_provisioner']],
    // Revoking the table-wide privilege takes the column ones with it: put them back.
    undo: [
      [P, 'REVOKE INSERT ON portal.hostname_register FROM portal_provisioner'],
      [P, 'GRANT INSERT (label, demo_id) ON portal.hostname_register TO portal_provisioner'],
    ],
    expect: /extra M06: INSERT on table portal.hostname_register to portal_provisioner/,
  },
  {
    id: 'M08',
    title: 'row-level policies switched off on the register',
    apply: [[P, 'ALTER TABLE portal.tenant_register DISABLE ROW LEVEL SECURITY']],
    undo: [[P, 'ALTER TABLE portal.tenant_register ENABLE ROW LEVEL SECURITY']],
    expect: /extra M08: row \S+ on portal.tenant_register: enabled=false/,
  },
  {
    id: 'M09',
    title: 'a binding function marked LEAKPROOF',
    apply: [[P, 'ALTER FUNCTION public.bound_tenant() LEAKPROOF']],
    undo: [[P, 'ALTER FUNCTION public.bound_tenant() NOT LEAKPROOF']],
    expect: /extra M09: definition of public.bound_tenant\(\): .*leakproof=true/,
  },
  {
    id: 'M10',
    title: 'a SECURITY DEFINER function',
    apply: [
      [
        P,
        'CREATE FUNCTION public.definer() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$SELECT 1$$',
      ],
    ],
    undo: [[P, 'DROP FUNCTION public.definer()']],
    expect: /extra M10: SECURITY DEFINER function public.definer\(\)/,
  },
  {
    id: 'M11',
    title: "an ACL on a manifest table's row type (a catalog edit)",
    apply: [
      [
        P,
        "UPDATE pg_type SET typacl = '{portal_tenant=U/postgres}' WHERE oid = 'portal.tenant_register'::regtype",
      ],
    ],
    undo: [[P, "UPDATE pg_type SET typacl = NULL WHERE oid = 'portal.tenant_register'::regtype"]],
    expect: /extra M11: type portal.tenant_register has an ACL/,
  },
  {
    id: 'M12',
    title: 'USAGE on plpgsql for a portal role',
    apply: [[P, 'GRANT USAGE ON LANGUAGE plpgsql TO portal_tenant']],
    undo: [[P, 'REVOKE USAGE ON LANGUAGE plpgsql FROM portal_tenant']],
    expect: /extra M12: added USAGE on language plpgsql to portal_tenant/,
  },
  {
    id: 'M13',
    title: 'a large object with an OID below 16384',
    apply: [[P, 'SELECT lo_create(1000)']],
    undo: [[P, 'SELECT lo_unlink(1000)']],
    expect: /extra M13: large object 1000 owned by/,
  },
  {
    id: 'M14',
    title: 'CREATE on a tablespace',
    apply: [[PG, 'GRANT CREATE ON TABLESPACE pg_default TO portal_tenant']],
    undo: [[PG, 'REVOKE CREATE ON TABLESPACE pg_default FROM portal_tenant']],
    expect: /extra M14: CREATE on tablespace pg_default to portal_tenant/,
  },
  {
    id: 'M15',
    title: 'a foreign-data wrapper',
    apply: [[P, 'CREATE FOREIGN DATA WRAPPER prov_fdw']],
    undo: [[P, 'DROP FOREIGN DATA WRAPPER prov_fdw']],
    expect: /extra M15: foreign-data wrapper prov_fdw/,
  },
  {
    id: 'M16',
    title: 'a parameter grant',
    since: 15,
    apply: [[PG, 'GRANT SET ON PARAMETER work_mem TO portal_tenant']],
    undo: [[PG, 'REVOKE SET ON PARAMETER work_mem FROM portal_tenant']],
    expect: /extra M16: SET on parameter work_mem to portal_tenant/,
  },
  {
    id: 'M17',
    title: 'default privileges in schema portal',
    apply: [
      [P, 'ALTER DEFAULT PRIVILEGES IN SCHEMA portal GRANT SELECT ON TABLES TO portal_tenant'],
    ],
    undo: [
      [P, 'ALTER DEFAULT PRIVILEGES IN SCHEMA portal REVOKE SELECT ON TABLES FROM portal_tenant'],
    ],
    expect: /extra M17: default privileges of \S+ in portal for r/,
  },
  {
    id: 'M18',
    title: 'a schema owned by a portal role in another database',
    apply: [[O, 'CREATE SCHEMA owned_elsewhere AUTHORIZATION portal_tenant']],
    undo: [[O, 'DROP SCHEMA owned_elsewhere']],
    expect: new RegExp(`extra M18: portal_tenant owns pg_namespace \\d+ in database ${O}`),
  },
  {
    id: 'M19',
    title: 'a grant to a portal role in another database',
    apply: [
      [O, 'CREATE TABLE public.elsewhere (i integer)'],
      [O, 'GRANT SELECT ON public.elsewhere TO portal_tenant'],
    ],
    undo: [[O, 'DROP TABLE public.elsewhere']],
    expect: new RegExp(`extra M19: a pg_class \\d+ in database ${O} -> portal_tenant`),
  },
  {
    id: 'M20',
    title: 'an extra policy on the register',
    apply: [
      [
        P,
        'CREATE POLICY open_all ON portal.tenant_register FOR SELECT TO portal_tenant USING (true)',
      ],
    ],
    undo: [[P, 'DROP POLICY open_all ON portal.tenant_register']],
    expect: /extra M20: policy open_all on portal.tenant_register: cmd=r/,
  },
  {
    id: 'M21',
    title: 'a column added to the register',
    apply: [[P, 'ALTER TABLE portal.tenant_register ADD COLUMN extra text']],
    undo: [[P, 'ALTER TABLE portal.tenant_register DROP COLUMN extra']],
    expect: /extra M21: portal.tenant_register column extra text/,
  },
  {
    id: 'M22',
    title: 'an event trigger',
    apply: [
      [
        P,
        'CREATE FUNCTION public.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$BEGIN END$$',
      ],
      [P, 'CREATE EVENT TRIGGER prov_evt ON ddl_command_start EXECUTE FUNCTION public.on_ddl()'],
    ],
    undo: [
      [P, 'DROP EVENT TRIGGER prov_evt'],
      [P, 'DROP FUNCTION public.on_ddl()'],
    ],
    expect: /extra M22: event trigger prov_evt/,
  },
  {
    id: 'M23',
    title: 'a publication of the register',
    apply: [[P, 'CREATE PUBLICATION prov_pub FOR TABLE portal.tenant_register']],
    undo: [[P, 'DROP PUBLICATION prov_pub']],
    expect: /extra M23: publication prov_pub/,
  },
  {
    id: 'M24',
    title: 'an extension',
    apply: [[P, 'CREATE EXTENSION citext']],
    undo: [[P, 'DROP EXTENSION citext']],
    expect: /extra M24: extension citext/,
  },
  {
    id: 'M25',
    title: 'a table no rule classifies',
    apply: [[P, 'CREATE TABLE public.stray (i integer)']],
    undo: [[P, 'DROP TABLE public.stray']],
    expect: /extra M25: unclassified pg_class table public.stray/,
  },
  {
    id: 'M27',
    title: 'ALTER SYSTEM turning large-object checks off, not yet reloaded',
    apply: [[PG, 'ALTER SYSTEM SET lo_compat_privileges = on']],
    undo: [[PG, 'ALTER SYSTEM RESET lo_compat_privileges']],
    expect: /extra M27: file setting lo_compat_privileges = on/,
  },
  {
    id: 'M28',
    // The stock image's rule, from an address nothing connects from, so the
    // test's own administrator keeps its access: the static rule ignores
    // addresses.
    title: "a pg_hba rule letting a portal login reach every database (the stock image's rule)",
    apply: [],
    undo: [],
    hba: (original) => `host all all 192.0.2.0/24 scram-sha-256\n${original}`,
    expect: new RegExp(
      `extra M28: pg_hba rule at .*:1 lets ${TENANT} \\(as all\\) reach database all`
    ),
  },
  {
    id: 'M29',
    title: 'EXECUTE on a system function for PUBLIC',
    apply: [[P, 'GRANT EXECUTE ON FUNCTION pg_ls_dir(text) TO PUBLIC']],
    undo: [[P, 'REVOKE EXECUTE ON FUNCTION pg_ls_dir(text) FROM PUBLIC']],
    expect:
      /extra M29: added EXECUTE on function pg_catalog.pg_ls_dir\(pg_catalog.text\) to PUBLIC/,
  },
];

/** Further extras the design check named, beyond one per mechanism. */
export const MORE_EXTRAS: readonly Tamper[] = [
  {
    id: 'M29',
    title: 'SELECT for PUBLIC on an information_schema relation initdb left ungranted',
    apply: [[P, 'GRANT SELECT ON information_schema._pg_user_mappings TO PUBLIC']],
    undo: [[P, 'REVOKE SELECT ON information_schema._pg_user_mappings FROM PUBLIC']],
    expect: /extra M29: added SELECT on view information_schema._pg_user_mappings to PUBLIC/,
  },
  {
    id: 'M03',
    title: 'a setting on the portal database (row_security off)',
    apply: [[PG, `ALTER DATABASE ${P} SET row_security = off`]],
    undo: [[PG, `ALTER DATABASE ${P} RESET row_security`]],
    expect: new RegExp(`extra M03: setting for every role in ${P}: row_security=off`),
  },
  {
    id: 'M04',
    title: 'an explicit CONNECT for a login on another database',
    apply: [[PG, `GRANT CONNECT ON DATABASE ${O} TO ${TENANT}`]],
    undo: [[PG, `REVOKE CONNECT ON DATABASE ${O} FROM ${TENANT}`]],
    expect: new RegExp(`extra M04: CONNECT on database ${O} to ${TENANT}`),
  },
  {
    id: 'M21',
    title: 'an index backing no constraint on the register',
    apply: [[P, 'CREATE INDEX extra_idx ON portal.tenant_register (lower(zitadel_org_id))']],
    undo: [[P, 'DROP INDEX portal.extra_idx']],
    expect: /extra M21: portal.tenant_register index portal.extra_idx/,
  },
  {
    id: 'M25',
    title: 'the same index, unclassified by the catch-all',
    apply: [[P, 'CREATE INDEX extra_idx ON portal.tenant_register (lower(zitadel_org_id))']],
    undo: [[P, 'DROP INDEX portal.extra_idx']],
    expect: /extra M25: unclassified pg_class index portal.extra_idx/,
  },
  {
    id: 'M18',
    title: 'a manifest table handed to a portal role',
    apply: [[P, 'ALTER TABLE portal.health_reading OWNER TO portal_owner']],
    // The new owner's grants merge into its owner entry, so they are re-made.
    undo: [
      [P, `ALTER TABLE portal.health_reading OWNER TO ${MIGRATOR}`],
      [P, 'GRANT INSERT, SELECT, UPDATE ON portal.health_reading TO portal_owner'],
    ],
    expect: /extra M18: portal_owner owns table portal.health_reading/,
  },
  {
    id: 'M28',
    title: 'a pg_hba rule letting the provisioner login reach another database',
    apply: [],
    undo: [],
    hba: (original) => `host postgres ${PROVISIONER} 192.0.2.0/24 scram-sha-256\n${original}`,
    expect: new RegExp(
      `extra M28: pg_hba rule at .*:1 lets ${PROVISIONER} \\(as ${PROVISIONER}\\) reach database postgres`
    ),
  },
  {
    id: 'M06',
    title: 'UPDATE on the hostname register given to the provisioner role',
    apply: [[P, 'GRANT UPDATE ON portal.hostname_register TO portal_provisioner']],
    undo: [[P, 'REVOKE UPDATE ON portal.hostname_register FROM portal_provisioner']],
    expect: /extra M06: UPDATE on table portal.hostname_register to portal_provisioner/,
  },
  {
    id: 'M06',
    title: 'DELETE on the demo state events given to the provisioner role',
    apply: [[P, 'GRANT DELETE ON portal.demo_state_event TO portal_provisioner']],
    undo: [[P, 'REVOKE DELETE ON portal.demo_state_event FROM portal_provisioner']],
    expect: /extra M06: DELETE on table portal.demo_state_event to portal_provisioner/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the retirements given to the owner role',
    apply: [[P, 'GRANT UPDATE ON portal.hostname_retirement TO portal_owner']],
    undo: [[P, 'REVOKE UPDATE ON portal.hostname_retirement FROM portal_owner']],
    expect: /extra M06: UPDATE on table portal.hostname_retirement to portal_owner/,
  },
  {
    id: 'M06',
    title: 'a grant on the hostname register to the tenant role',
    apply: [[P, 'GRANT SELECT ON portal.hostname_register TO portal_tenant']],
    undo: [[P, 'REVOKE SELECT ON portal.hostname_register FROM portal_tenant']],
    expect: /extra M06: SELECT on table portal.hostname_register to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the support-access reading given to the tenant role',
    apply: [[P, 'GRANT UPDATE ON portal.support_access_reading TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE ON portal.support_access_reading FROM portal_tenant']],
    expect: /extra M06: UPDATE on table portal.support_access_reading to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'DELETE on the support-access requests given to the tenant role',
    apply: [[P, 'GRANT DELETE ON portal.support_access_request TO portal_tenant']],
    undo: [[P, 'REVOKE DELETE ON portal.support_access_request FROM portal_tenant']],
    expect: /extra M06: DELETE on table portal.support_access_request to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the support-access requests given to the tenant role',
    apply: [[P, 'GRANT UPDATE ON portal.support_access_request TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE ON portal.support_access_request FROM portal_tenant']],
    expect: /extra M06: UPDATE on table portal.support_access_request to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'UPDATE of the status column alone given to the tenant role',
    apply: [[P, 'GRANT UPDATE (status) ON portal.support_access_request TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE (status) ON portal.support_access_request FROM portal_tenant']],
    expect: /extra M07: UPDATE on column portal.support_access_request.status to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'DELETE on the support-access requests given to the owner role',
    apply: [[P, 'GRANT DELETE ON portal.support_access_request TO portal_owner']],
    undo: [[P, 'REVOKE DELETE ON portal.support_access_request FROM portal_owner']],
    expect: /extra M06: DELETE on table portal.support_access_request to portal_owner/,
  },
  {
    id: 'M20',
    title: 'the insert restriction on the support-access requests dropped',
    apply: [[P, 'DROP POLICY tenant_insert_open ON portal.support_access_request']],
    undo: [
      [
        P,
        "CREATE POLICY tenant_insert_open ON portal.support_access_request AS RESTRICTIVE FOR INSERT TO portal_tenant WITH CHECK (status = 'open')",
      ],
    ],
    expect: /missing M20: policy tenant_insert_open on portal.support_access_request/,
  },
  {
    id: 'M21',
    title: 'the one-open-request index dropped from the support-access requests',
    apply: [[P, 'DROP INDEX portal.support_access_request_one_open']],
    undo: [
      [
        P,
        "CREATE UNIQUE INDEX support_access_request_one_open ON portal.support_access_request (tenant_id) WHERE status = 'open'",
      ],
    ],
    expect:
      /missing M21: portal.support_access_request index portal.support_access_request_one_open/,
  },
  {
    id: 'M21',
    title: 'the one-open-request index made plain unique on the support-access requests',
    apply: [
      [P, 'DROP INDEX portal.support_access_request_one_open'],
      [
        P,
        'CREATE UNIQUE INDEX support_access_request_one_open ON portal.support_access_request (tenant_id)',
      ],
    ],
    undo: [
      [P, 'DROP INDEX portal.support_access_request_one_open'],
      [
        P,
        "CREATE UNIQUE INDEX support_access_request_one_open ON portal.support_access_request (tenant_id) WHERE status = 'open'",
      ],
    ],
    expect:
      /missing M21: portal.support_access_request index portal.support_access_request_one_open/,
  },
  {
    id: 'M21',
    title: 'an extra index on the support-access requests',
    apply: [[P, 'CREATE INDEX zz_extra ON portal.support_access_request (requested_at)']],
    undo: [[P, 'DROP INDEX portal.zz_extra']],
    expect: /extra M21: portal.support_access_request index portal.zz_extra/,
  },
  {
    id: 'M21',
    title: 'the status check dropped from the support-access requests',
    apply: [
      [
        P,
        'ALTER TABLE portal.support_access_request DROP CONSTRAINT support_access_request_status_known',
      ],
    ],
    undo: [
      [
        P,
        "ALTER TABLE portal.support_access_request ADD CONSTRAINT support_access_request_status_known CHECK (status IN ('open', 'dealt_with'))",
      ],
    ],
    expect:
      /missing M21: portal.support_access_request constraint support_access_request_status_known/,
  },
  {
    id: 'M20',
    title: 'an extra policy on the support-access reading',
    apply: [
      [
        P,
        'CREATE POLICY open_all ON portal.support_access_reading FOR SELECT TO portal_tenant USING (true)',
      ],
    ],
    undo: [[P, 'DROP POLICY open_all ON portal.support_access_reading']],
    expect: /extra M20: policy open_all on portal.support_access_reading: cmd=r/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the billing records given to the tenant role',
    apply: [[P, 'GRANT UPDATE ON portal.tenant_billing TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE ON portal.tenant_billing FROM portal_tenant']],
    expect: /extra M06: UPDATE on table portal.tenant_billing to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'INSERT on the billing records given to the tenant role',
    apply: [[P, 'GRANT INSERT ON portal.tenant_billing TO portal_tenant']],
    undo: [[P, 'REVOKE INSERT ON portal.tenant_billing FROM portal_tenant']],
    expect: /extra M06: INSERT on table portal.tenant_billing to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'DELETE on the billing records given to the owner role',
    apply: [[P, 'GRANT DELETE ON portal.tenant_billing TO portal_owner']],
    undo: [[P, 'REVOKE DELETE ON portal.tenant_billing FROM portal_owner']],
    expect: /extra M06: DELETE on table portal.tenant_billing to portal_owner/,
  },
  {
    id: 'M21',
    title: 'the card-number check dropped from the billing records',
    apply: [
      [
        P,
        'ALTER TABLE portal.tenant_billing DROP CONSTRAINT tenant_billing_reference_not_card_like',
      ],
    ],
    undo: [
      [
        P,
        "ALTER TABLE portal.tenant_billing ADD CONSTRAINT tenant_billing_reference_not_card_like CHECK (billing_reference !~ '^([_.:-]?[0-9]){12,}$')",
      ],
    ],
    expect: /missing M21: portal.tenant_billing constraint tenant_billing_reference_not_card_like/,
  },
  {
    id: 'M06',
    title: 'SELECT on the extension requests given to the front door role',
    apply: [[P, 'GRANT SELECT ON portal.demo_extension_request TO portal_prospect']],
    undo: [[P, 'REVOKE SELECT ON portal.demo_extension_request FROM portal_prospect']],
    expect: /extra M06: SELECT on table portal.demo_extension_request to portal_prospect/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the extension requests given to the lifecycle role',
    apply: [[P, 'GRANT UPDATE ON portal.demo_extension_request TO portal_provisioner']],
    undo: [[P, 'REVOKE UPDATE ON portal.demo_extension_request FROM portal_provisioner']],
    expect: /extra M06: UPDATE on table portal.demo_extension_request to portal_provisioner/,
  },
  {
    id: 'M20',
    title: 'the extension insert policy opened to every demo',
    apply: [
      [P, 'ALTER POLICY extension_insert ON portal.demo_extension_request WITH CHECK (true)'],
    ],
    undo: [
      [
        P,
        'ALTER POLICY extension_insert ON portal.demo_extension_request WITH CHECK (EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = demo_extension_request.demo_id))',
      ],
    ],
    expect: /extra M20: policy extension_insert on portal.demo_extension_request/,
  },
  {
    id: 'M06',
    title: 'SELECT on the end requests given to the front door role',
    apply: [[P, 'GRANT SELECT ON portal.demo_end_request TO portal_prospect']],
    undo: [[P, 'REVOKE SELECT ON portal.demo_end_request FROM portal_prospect']],
    expect: /extra M06: SELECT on table portal.demo_end_request to portal_prospect/,
  },
  {
    id: 'M06',
    title: 'DELETE on the end requests given to the lifecycle role',
    apply: [[P, 'GRANT DELETE ON portal.demo_end_request TO portal_provisioner']],
    undo: [[P, 'REVOKE DELETE ON portal.demo_end_request FROM portal_provisioner']],
    expect: /extra M06: DELETE on table portal.demo_end_request to portal_provisioner/,
  },
  {
    id: 'M20',
    title: 'the end insert policy opened to every demo',
    apply: [[P, 'ALTER POLICY end_insert ON portal.demo_end_request WITH CHECK (true)']],
    undo: [
      [
        P,
        'ALTER POLICY end_insert ON portal.demo_end_request WITH CHECK (EXISTS (SELECT 1 FROM portal.demo_request WHERE demo_request.demo_id = demo_end_request.demo_id))',
      ],
    ],
    expect: /extra M20: policy end_insert on portal.demo_end_request/,
  },
  {
    id: 'M21',
    title: 'the consent-wording check dropped from the extension requests',
    apply: [
      [
        P,
        'ALTER TABLE portal.demo_extension_request DROP CONSTRAINT demo_extension_request_consent_wording_length',
      ],
    ],
    undo: [
      [
        P,
        'ALTER TABLE portal.demo_extension_request ADD CONSTRAINT demo_extension_request_consent_wording_length CHECK (char_length(consent_wording) BETWEEN 1 AND 2000)',
      ],
    ],
    expect:
      /missing M21: portal.demo_extension_request constraint demo_extension_request_consent_wording_length/,
  },
  {
    id: 'M21',
    title: 'a free-text column added to the billing records',
    apply: [[P, 'ALTER TABLE portal.tenant_billing ADD COLUMN note text']],
    undo: [[P, 'ALTER TABLE portal.tenant_billing DROP COLUMN note']],
    expect: /extra M21: portal.tenant_billing column note/,
  },
  {
    id: 'M20',
    title: 'an extra policy on the billing records',
    apply: [
      [
        P,
        'CREATE POLICY open_all ON portal.tenant_billing FOR SELECT TO portal_tenant USING (true)',
      ],
    ],
    undo: [[P, 'DROP POLICY open_all ON portal.tenant_billing']],
    expect: /extra M20: policy open_all on portal.tenant_billing: cmd=r/,
  },
  {
    id: 'M01',
    title: 'the provisioner role allowed to bypass row security',
    apply: [[PG, 'ALTER ROLE portal_provisioner BYPASSRLS']],
    undo: [[PG, 'ALTER ROLE portal_provisioner NOBYPASSRLS']],
    expect: /extra M01: role portal_provisioner: .*bypassrls=true/,
  },
  {
    id: 'M02',
    title: 'the provisioner login also a member of the owner role',
    apply: [[PG, `GRANT portal_owner TO ${PROVISIONER}`]],
    undo: [[PG, `REVOKE portal_owner FROM ${PROVISIONER}`]],
    expect: new RegExp(`extra M02: ${PROVISIONER} is a member of portal_owner`),
  },
  // The migrator owns the database and applies the migrations, so it is held
  // to the manifest as tightly as the logins that only read and write.
  {
    id: 'M01',
    title: 'the migrator login made a superuser',
    apply: [[PG, `ALTER ROLE ${MIGRATOR} SUPERUSER`]],
    undo: [[PG, `ALTER ROLE ${MIGRATOR} NOSUPERUSER`]],
    expect: new RegExp(`extra M01: role ${MIGRATOR}: superuser=true`),
  },
  {
    id: 'M01',
    title: 'the migrator login allowed to bypass row security',
    apply: [[PG, `ALTER ROLE ${MIGRATOR} BYPASSRLS`]],
    undo: [[PG, `ALTER ROLE ${MIGRATOR} NOBYPASSRLS`]],
    expect: new RegExp(`extra M01: role ${MIGRATOR}: .*bypassrls=true`),
  },
  {
    id: 'M01',
    title: 'the migrator login given CREATEROLE',
    apply: [[PG, `ALTER ROLE ${MIGRATOR} CREATEROLE`]],
    undo: [[PG, `ALTER ROLE ${MIGRATOR} NOCREATEROLE`]],
    expect: new RegExp(`extra M01: role ${MIGRATOR}: .*createrole=true`),
  },
  {
    id: 'M02',
    title: 'the migrator login a member of a portal role',
    apply: [[PG, `GRANT portal_tenant TO ${MIGRATOR}`]],
    undo: [[PG, `REVOKE portal_tenant FROM ${MIGRATOR}`]],
    expect: new RegExp(`extra M02: ${MIGRATOR} is a member of portal_tenant`),
  },
  {
    id: 'M18',
    title: 'the portal database owned by the administrator again',
    apply: [[PG, `ALTER DATABASE ${P} OWNER TO postgres`]],
    // Changing the owner rewrites the ACL; handing it back restores it.
    undo: [[PG, `ALTER DATABASE ${P} OWNER TO ${MIGRATOR}`]],
    expect: new RegExp(`extra M18: database ${P} is owned by postgres`),
  },
  {
    id: 'M18',
    title: 'another database owned by the migrator login',
    apply: [[PG, `ALTER DATABASE ${O} OWNER TO ${MIGRATOR}`]],
    undo: [[PG, `ALTER DATABASE ${O} OWNER TO postgres`]],
    expect: new RegExp(`extra M18: ${MIGRATOR} owns database ${O}`),
  },
  {
    id: 'M18',
    title: 'an object the manifest does not name, owned by the migrator login',
    apply: [
      [P, 'CREATE TABLE public.stray (id integer)'],
      [P, `ALTER TABLE public.stray OWNER TO ${MIGRATOR}`],
    ],
    undo: [[P, 'DROP TABLE public.stray']],
    expect: new RegExp(`extra M18: ${MIGRATOR} owns table public.stray`),
  },
  {
    id: 'M28',
    title: 'a pg_hba rule letting the migrator login reach another database',
    apply: [],
    undo: [],
    hba: (original) => `host postgres ${MIGRATOR} 192.0.2.0/24 scram-sha-256\n${original}`,
    expect: new RegExp(
      `extra M28: pg_hba rule at .*:1 lets ${MIGRATOR} \\(as ${MIGRATOR}\\) reach database postgres`
    ),
  },
  {
    id: 'M21',
    title: 'the one hostname per demo constraint dropped from the register',
    apply: [
      [P, 'ALTER TABLE portal.hostname_register DROP CONSTRAINT hostname_register_demo_id_unique'],
    ],
    undo: [
      [
        P,
        'ALTER TABLE portal.hostname_register ADD CONSTRAINT hostname_register_demo_id_unique UNIQUE (demo_id)',
      ],
    ],
    expect: /missing M21: portal.hostname_register constraint hostname_register_demo_id_unique/,
  },
  {
    id: 'M21',
    title: 'the label shape check dropped from the register',
    apply: [
      [P, 'ALTER TABLE portal.hostname_register DROP CONSTRAINT hostname_register_label_shape'],
    ],
    undo: [
      [
        P,
        "ALTER TABLE portal.hostname_register ADD CONSTRAINT hostname_register_label_shape CHECK (label ~ '^[a-z2-7]{20}$')",
      ],
    ],
    expect: /missing M21: portal.hostname_register constraint hostname_register_label_shape/,
  },
  {
    id: 'M21',
    title: 'a trigger on the demo state events',
    apply: [
      [
        P,
        'CREATE FUNCTION public.zz_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
      ],
      [
        P,
        'CREATE TRIGGER zz_trigger BEFORE INSERT ON portal.demo_state_event FOR EACH ROW EXECUTE FUNCTION public.zz_noop()',
      ],
    ],
    undo: [
      [P, 'DROP TRIGGER zz_trigger ON portal.demo_state_event'],
      [P, 'DROP FUNCTION public.zz_noop()'],
    ],
    expect: /extra M21: portal.demo_state_event trigger zz_trigger/,
  },
  {
    id: 'M28',
    title: 'a pg_hba rule letting the prospect login reach another database',
    apply: [],
    undo: [],
    hba: (original) => `host postgres ${PROSPECT} 192.0.2.0/24 scram-sha-256\n${original}`,
    expect: new RegExp(
      `extra M28: pg_hba rule at .*:1 lets ${PROSPECT} \\(as ${PROSPECT}\\) reach database postgres`
    ),
  },
  {
    id: 'M06',
    title: 'SELECT on the requests given to the tenant role, a widened grant',
    apply: [[P, 'GRANT SELECT ON portal.demo_request TO portal_tenant']],
    undo: [[P, 'REVOKE SELECT ON portal.demo_request FROM portal_tenant']],
    expect: /extra M06: SELECT on table portal.demo_request to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'DELETE on the requests given to the prospect role, a widened grant',
    apply: [[P, 'GRANT DELETE ON portal.demo_request TO portal_prospect']],
    undo: [[P, 'REVOKE DELETE ON portal.demo_request FROM portal_prospect']],
    expect: /extra M06: DELETE on table portal.demo_request to portal_prospect/,
  },
  {
    id: 'M06',
    title: 'SELECT on the whole requests table given to the prospect role',
    apply: [[P, 'GRANT SELECT ON portal.demo_request TO portal_prospect']],
    // A table-level revoke takes the column grants with it, so they are given back.
    undo: [
      [P, 'REVOKE SELECT ON portal.demo_request FROM portal_prospect'],
      [
        P,
        'GRANT SELECT (demo_id, publication_name, submitted_at) ON portal.demo_request TO portal_prospect',
      ],
    ],
    expect: /extra M06: SELECT on table portal.demo_request to portal_prospect/,
  },
  {
    id: 'M07',
    title: "SELECT on the requests' address column given to the prospect role",
    apply: [[P, 'GRANT SELECT (verified_address) ON portal.demo_request TO portal_prospect']],
    undo: [[P, 'REVOKE SELECT (verified_address) ON portal.demo_request FROM portal_prospect']],
    expect: /extra M07: SELECT on column portal.demo_request.verified_address to portal_prospect/,
  },
  {
    id: 'M07',
    title: 'a column grant on the requests to the prospect role',
    apply: [[P, 'GRANT UPDATE (publication_name) ON portal.demo_request TO portal_prospect']],
    undo: [[P, 'REVOKE UPDATE (publication_name) ON portal.demo_request FROM portal_prospect']],
    expect: /extra M07: UPDATE on column portal.demo_request.publication_name to portal_prospect/,
  },
  {
    id: 'M20',
    title: 'the own-row policy rewritten to read another address (every address)',
    apply: [[P, 'ALTER POLICY own_request ON portal.demo_request USING (true)']],
    undo: [
      [
        P,
        'ALTER POLICY own_request ON portal.demo_request USING (verified_address = public.bound_address())',
      ],
    ],
    expect:
      /extra M20: policy own_request on portal.demo_request: cmd=r permissive=true roles=portal_prospect using=true check=null/,
  },
  {
    id: 'M20',
    title: 'the own-row policy rewritten to compare another column',
    apply: [
      [
        P,
        'ALTER POLICY own_request ON portal.demo_request USING (verified_subject = public.bound_address())',
      ],
    ],
    undo: [
      [
        P,
        'ALTER POLICY own_request ON portal.demo_request USING (verified_address = public.bound_address())',
      ],
    ],
    expect: /extra M20: policy own_request on portal.demo_request: .*using=\(verified_subject = /,
  },
  {
    id: 'M20',
    title: 'a second permissive policy that lets the prospect role read every request',
    apply: [
      [
        P,
        'CREATE POLICY open_requests ON portal.demo_request FOR SELECT TO portal_prospect USING (true)',
      ],
    ],
    undo: [[P, 'DROP POLICY open_requests ON portal.demo_request']],
    expect: /extra M20: policy open_requests on portal.demo_request: cmd=r/,
  },
  {
    id: 'M20',
    title: 'a policy on the requests for PUBLIC',
    apply: [
      [P, 'CREATE POLICY open_public ON portal.demo_request FOR SELECT TO PUBLIC USING (true)'],
    ],
    undo: [[P, 'DROP POLICY open_public ON portal.demo_request']],
    expect:
      /extra M20: policy open_public on portal.demo_request: cmd=r permissive=true roles=PUBLIC/,
  },
  {
    id: 'M08',
    title: 'row-level security switched off on the requests',
    apply: [[P, 'ALTER TABLE portal.demo_request DISABLE ROW LEVEL SECURITY']],
    undo: [[P, 'ALTER TABLE portal.demo_request ENABLE ROW LEVEL SECURITY']],
    expect: /extra M08: row \S+ on portal.demo_request: enabled=false/,
  },
  {
    id: 'M08',
    title: 'row-level security forced on the requests',
    apply: [[P, 'ALTER TABLE portal.demo_request FORCE ROW LEVEL SECURITY']],
    undo: [[P, 'ALTER TABLE portal.demo_request NO FORCE ROW LEVEL SECURITY']],
    expect: /extra M08: row \S+ on portal.demo_request: enabled=true forced=true/,
  },
  {
    id: 'M09',
    title: 'the bound-address function rewritten to return another address',
    apply: [
      [
        P,
        'CREATE OR REPLACE FUNCTION public.bound_address() RETURNS text LANGUAGE sql STABLE AS $$ SELECT verified_address FROM portal.demo_request LIMIT 1 $$',
      ],
    ],
    undo: [
      [
        P,
        `CREATE OR REPLACE FUNCTION public.bound_address() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('portal.prospect_address', true), '')
$$`,
      ],
    ],
    expect: /extra M09: definition of public.bound_address\(\): /,
  },
  {
    id: 'M09',
    title: 'EXECUTE on the bound-address function given to the tenant role',
    apply: [[P, 'GRANT EXECUTE ON FUNCTION public.bound_address() TO portal_tenant']],
    undo: [[P, 'REVOKE EXECUTE ON FUNCTION public.bound_address() FROM portal_tenant']],
    expect: /extra M09: EXECUTE on function public.bound_address\(\) to portal_tenant/,
  },
  {
    id: 'M09',
    title: 'EXECUTE on the erasure function given to the tenant role',
    apply: [[P, 'GRANT EXECUTE ON FUNCTION portal.erase_tenant_history(uuid) TO portal_tenant']],
    undo: [[P, 'REVOKE EXECUTE ON FUNCTION portal.erase_tenant_history(uuid) FROM portal_tenant']],
    expect:
      /extra M09: EXECUTE on function portal\.erase_tenant_history\(pg_catalog\.uuid\) to portal_tenant/,
  },
  {
    id: 'M09',
    title: 'the erasure function changed to run with the caller’s rights',
    apply: [[P, 'ALTER FUNCTION portal.erase_tenant_history(uuid) SECURITY INVOKER']],
    undo: [[P, 'ALTER FUNCTION portal.erase_tenant_history(uuid) SECURITY DEFINER']],
    expect:
      /extra M09: definition of portal\.erase_tenant_history\(pg_catalog\.uuid\): .*secdef=false/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the requests given to the prospect role',
    apply: [[P, 'GRANT UPDATE ON portal.demo_request TO portal_prospect']],
    undo: [[P, 'REVOKE UPDATE ON portal.demo_request FROM portal_prospect']],
    expect: /extra M06: UPDATE on table portal.demo_request to portal_prospect/,
  },
  {
    id: 'M06',
    title: 'DELETE on the requests given to the provisioner role',
    apply: [[P, 'GRANT DELETE ON portal.demo_request TO portal_provisioner']],
    undo: [[P, 'REVOKE DELETE ON portal.demo_request FROM portal_provisioner']],
    expect: /extra M06: DELETE on table portal.demo_request to portal_provisioner/,
  },
  {
    id: 'M06',
    title: 'INSERT on the requests given to the owner role',
    apply: [[P, 'GRANT INSERT ON portal.demo_request TO portal_owner']],
    undo: [[P, 'REVOKE INSERT ON portal.demo_request FROM portal_owner']],
    expect: /extra M06: INSERT on table portal.demo_request to portal_owner/,
  },
  {
    id: 'M06',
    title: 'a grant on the hostname register to the prospect role',
    apply: [[P, 'GRANT INSERT ON portal.hostname_register TO portal_prospect']],
    undo: [[P, 'REVOKE INSERT ON portal.hostname_register FROM portal_prospect']],
    expect: /extra M06: INSERT on table portal.hostname_register to portal_prospect/,
  },
  {
    id: 'M01',
    title: 'the prospect role allowed to bypass its row policies',
    apply: [[PG, 'ALTER ROLE portal_prospect BYPASSRLS']],
    undo: [[PG, 'ALTER ROLE portal_prospect NOBYPASSRLS']],
    expect: /extra M01: role portal_prospect: .*bypassrls=true/,
  },
  {
    id: 'M02',
    title: 'the prospect login also a member of the provisioner role',
    apply: [[PG, `GRANT portal_provisioner TO ${PROSPECT}`]],
    undo: [[PG, `REVOKE portal_provisioner FROM ${PROSPECT}`]],
    expect: new RegExp(`extra M02: ${PROSPECT} is a member of portal_provisioner`),
  },
  {
    id: 'M21',
    title: 'the one open claim per address index dropped from the requests',
    apply: [[P, 'DROP INDEX portal.demo_request_one_open_claim_per_address']],
    undo: [
      [
        P,
        'CREATE UNIQUE INDEX demo_request_one_open_claim_per_address ON portal.demo_request USING btree (verified_address) WHERE claim_open',
      ],
    ],
    expect:
      /missing M21: portal\.demo_request index portal\.demo_request_one_open_claim_per_address CREATE UNIQUE INDEX/,
  },
  {
    id: 'M21',
    title: 'the history trigger dropped from the register',
    apply: [[P, 'DROP TRIGGER tenant_register_history ON portal.tenant_register']],
    undo: [
      [
        P,
        'CREATE TRIGGER tenant_register_history AFTER INSERT OR UPDATE ON portal.tenant_register FOR EACH ROW EXECUTE FUNCTION portal.record_tenant_register_history()',
      ],
    ],
    expect: /missing M21: portal\.tenant_register trigger tenant_register_history/,
  },
  {
    id: 'M09',
    title: 'the history function changed to run with the caller’s rights',
    apply: [[P, 'ALTER FUNCTION portal.record_tenant_register_history() SECURITY INVOKER']],
    undo: [[P, 'ALTER FUNCTION portal.record_tenant_register_history() SECURITY DEFINER']],
    expect: /extra M09: definition of portal\.record_tenant_register_history\(\): .*secdef=false/,
  },
  {
    id: 'M06',
    title: 'INSERT on the history given to the tenant role',
    apply: [[P, 'GRANT INSERT ON portal.tenant_history TO portal_tenant']],
    undo: [[P, 'REVOKE INSERT ON portal.tenant_history FROM portal_tenant']],
    expect: /extra M06: INSERT on table portal.tenant_history to portal_tenant/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the history given to the owner role',
    apply: [[P, 'GRANT UPDATE ON portal.tenant_history TO portal_owner']],
    undo: [[P, 'REVOKE UPDATE ON portal.tenant_history FROM portal_owner']],
    expect: /extra M06: UPDATE on table portal.tenant_history to portal_owner/,
  },
  {
    id: 'M07',
    title: 'UPDATE on the tier column given to the tenant role',
    apply: [[P, 'GRANT UPDATE (tier) ON portal.tenant_register TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE (tier) ON portal.tenant_register FROM portal_tenant']],
    expect: /extra M07: .*tier.*portal_tenant/,
  },
  // The owner's approvals are append-only and the controller's role reads and writes nothing:
  // each extra privilege below is what the grant test must refuse.
  {
    id: 'M06',
    title: 'UPDATE on the approvals given to the controller role',
    apply: [[P, 'GRANT UPDATE ON portal.approval TO portal_controller']],
    undo: [[P, 'REVOKE UPDATE ON portal.approval FROM portal_controller']],
    expect: /extra M06: UPDATE on table portal.approval to portal_controller/,
  },
  {
    id: 'M06',
    title: 'DELETE on the approvals given to the owner role',
    apply: [[P, 'GRANT DELETE ON portal.approval TO portal_owner']],
    undo: [[P, 'REVOKE DELETE ON portal.approval FROM portal_owner']],
    expect: /extra M06: DELETE on table portal.approval to portal_owner/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the approvals given to the owner role',
    apply: [[P, 'GRANT UPDATE ON portal.approval TO portal_owner']],
    undo: [[P, 'REVOKE UPDATE ON portal.approval FROM portal_owner']],
    expect: /extra M06: UPDATE on table portal.approval to portal_owner/,
  },
  {
    id: 'M06',
    title: 'INSERT on the approvals given to the controller role',
    apply: [[P, 'GRANT INSERT ON portal.approval TO portal_controller']],
    undo: [[P, 'REVOKE INSERT ON portal.approval FROM portal_controller']],
    expect: /extra M06: INSERT on table portal.approval to portal_controller/,
  },
  {
    id: 'M06',
    title: 'SELECT on the accounts given to the controller role',
    apply: [[P, 'GRANT SELECT ON portal.account TO portal_controller']],
    undo: [[P, 'REVOKE SELECT ON portal.account FROM portal_controller']],
    expect: /extra M06: SELECT on table portal.account to portal_controller/,
  },
  {
    id: 'M07',
    title: 'INSERT on an approval audit column given to the owner role',
    apply: [[P, 'GRANT INSERT (recorded_by_login) ON portal.approval TO portal_owner']],
    undo: [[P, 'REVOKE INSERT (recorded_by_login) ON portal.approval FROM portal_owner']],
    expect: /extra M07: .*recorded_by_login.*portal_owner/,
  },
  {
    id: 'M07',
    title: 'SELECT on the identity-provider organisation column given to the controller role',
    apply: [[P, 'GRANT SELECT (zitadel_org_id) ON portal.tenant_register TO portal_controller']],
    undo: [[P, 'REVOKE SELECT (zitadel_org_id) ON portal.tenant_register FROM portal_controller']],
    expect: /extra M07: .*zitadel_org_id.*portal_controller/,
  },
  {
    id: 'M07',
    title: 'UPDATE on a register fact given to the controller role',
    apply: [[P, 'GRANT UPDATE (image_digest) ON portal.tenant_register TO portal_controller']],
    undo: [[P, 'REVOKE UPDATE (image_digest) ON portal.tenant_register FROM portal_controller']],
    expect: /extra M07: .*image_digest.*portal_controller/,
  },
  {
    id: 'M07',
    title: 'UPDATE on a register fact given to the tenant role',
    apply: [[P, 'GRANT UPDATE (app_host_port) ON portal.tenant_register TO portal_tenant']],
    undo: [[P, 'REVOKE UPDATE (app_host_port) ON portal.tenant_register FROM portal_tenant']],
    expect: /extra M07: .*app_host_port.*portal_tenant/,
  },
  {
    id: 'M21',
    title: 'the approvals’ append-only trigger dropped',
    apply: [[P, 'DROP TRIGGER approval_append_only ON portal.approval']],
    undo: [
      [
        P,
        'CREATE TRIGGER approval_append_only BEFORE UPDATE OR DELETE ON portal.approval FOR EACH ROW EXECUTE FUNCTION portal.refuse_approval_change()',
      ],
    ],
    expect: /missing M21: portal\.approval trigger approval_append_only/,
  },
  {
    id: 'M21',
    title: 'the approvals’ truncate trigger dropped',
    apply: [[P, 'DROP TRIGGER approval_no_truncate ON portal.approval']],
    undo: [
      [
        P,
        'CREATE TRIGGER approval_no_truncate BEFORE TRUNCATE ON portal.approval FOR EACH STATEMENT EXECUTE FUNCTION portal.refuse_approval_change()',
      ],
    ],
    expect: /missing M21: portal\.approval trigger approval_no_truncate/,
  },
  // The documents gate's role reads two tables and writes nothing: each extra privilege
  // below is what the grant test must refuse.
  {
    id: 'M06',
    title: 'INSERT on the document versions given to the documents reader role',
    apply: [[P, 'GRANT INSERT ON portal.document_version TO portal_documents_reader']],
    undo: [[P, 'REVOKE INSERT ON portal.document_version FROM portal_documents_reader']],
    expect: /extra M06: INSERT on table portal.document_version to portal_documents_reader/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the acceptances given to the documents reader role',
    apply: [[P, 'GRANT UPDATE ON portal.document_acceptance TO portal_documents_reader']],
    undo: [[P, 'REVOKE UPDATE ON portal.document_acceptance FROM portal_documents_reader']],
    expect: /extra M06: UPDATE on table portal.document_acceptance to portal_documents_reader/,
  },
  {
    id: 'M06',
    title: 'SELECT on the whole acceptances given to the documents reader role',
    apply: [[P, 'GRANT SELECT ON portal.document_acceptance TO portal_documents_reader']],
    // A table-level REVOKE takes the column grants with it, so they are given back.
    undo: [
      [P, 'REVOKE SELECT ON portal.document_acceptance FROM portal_documents_reader'],
      [
        P,
        'GRANT SELECT (tenant_id, kind, version) ON portal.document_acceptance TO portal_documents_reader',
      ],
    ],
    expect: /extra M06: SELECT on table portal.document_acceptance to portal_documents_reader/,
  },
  {
    id: 'M06',
    title: 'SELECT on the accounts given to the documents reader role',
    apply: [[P, 'GRANT SELECT ON portal.account TO portal_documents_reader']],
    undo: [[P, 'REVOKE SELECT ON portal.account FROM portal_documents_reader']],
    expect: /extra M06: SELECT on table portal.account to portal_documents_reader/,
  },
  {
    id: 'M07',
    title: 'SELECT on who accepted given to the documents reader role',
    apply: [
      [P, 'GRANT SELECT (accepted_by) ON portal.document_acceptance TO portal_documents_reader'],
    ],
    undo: [
      [P, 'REVOKE SELECT (accepted_by) ON portal.document_acceptance FROM portal_documents_reader'],
    ],
    expect: /extra M07: .*accepted_by.*portal_documents_reader/,
  },
  {
    id: 'M20',
    title: 'a second read policy for the documents reader role on the register',
    apply: [
      [
        P,
        'CREATE POLICY documents_reader_register ON portal.tenant_register AS PERMISSIVE FOR SELECT TO portal_documents_reader USING (true)',
      ],
    ],
    undo: [[P, 'DROP POLICY documents_reader_register ON portal.tenant_register']],
    expect: /extra M20: policy documents_reader_register on portal.tenant_register/,
  },
];

/** One per ACL family: a manifest grant taken away. */
export const MISSING: readonly Tamper[] = [
  {
    id: 'M29',
    title: "PUBLIC's initdb SELECT on an information_schema relation",
    apply: [[P, 'REVOKE SELECT ON information_schema.tables FROM PUBLIC']],
    undo: [[P, 'GRANT SELECT ON information_schema.tables TO PUBLIC']],
    expect: /extra M29: removed SELECT on view information_schema.tables to PUBLIC/,
  },
  {
    id: 'M02',
    title: "the tenant login's membership",
    apply: [[PG, `REVOKE portal_tenant FROM ${TENANT}`]],
    undo: [[PG, `GRANT portal_tenant TO ${TENANT}`]],
    expect: new RegExp(`missing M02: ${TENANT} is a member of portal_tenant`),
  },
  {
    id: 'M04',
    title: "the owner login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${OWNER}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${OWNER}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${OWNER}`),
  },
  {
    id: 'M05',
    title: "the owner role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_owner']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_owner']],
    expect: /missing M05: USAGE on schema portal to portal_owner/,
  },
  {
    id: 'M06',
    title: "the owner role's INSERT on health readings",
    apply: [[P, 'REVOKE INSERT ON portal.health_reading FROM portal_owner']],
    undo: [[P, 'GRANT INSERT ON portal.health_reading TO portal_owner']],
    expect: /missing M06: INSERT on table portal.health_reading to portal_owner/,
  },
  {
    id: 'M07',
    title: "the provisioner's INSERT on a register column the manifest grants",
    apply: [[P, 'REVOKE INSERT (label) ON portal.hostname_register FROM portal_provisioner']],
    undo: [[P, 'GRANT INSERT (label) ON portal.hostname_register TO portal_provisioner']],
    expect: /missing M07: INSERT on column portal.hostname_register.label to portal_provisioner/,
  },
  {
    id: 'M09',
    title: "the tenant role's EXECUTE on bound_tenant()",
    apply: [[P, 'REVOKE EXECUTE ON FUNCTION public.bound_tenant() FROM portal_tenant']],
    undo: [[P, 'GRANT EXECUTE ON FUNCTION public.bound_tenant() TO portal_tenant']],
    expect: /missing M09: EXECUTE on function public.bound_tenant\(\) to portal_tenant/,
  },
  {
    id: 'M06',
    title: "the provisioner role's SELECT on the hostname register",
    apply: [[P, 'REVOKE SELECT ON portal.hostname_register FROM portal_provisioner']],
    undo: [[P, 'GRANT SELECT ON portal.hostname_register TO portal_provisioner']],
    expect: /missing M06: SELECT on table portal.hostname_register to portal_provisioner/,
  },
  {
    id: 'M06',
    title: "the owner role's SELECT on the demo state events",
    apply: [[P, 'REVOKE SELECT ON portal.demo_state_event FROM portal_owner']],
    undo: [[P, 'GRANT SELECT ON portal.demo_state_event TO portal_owner']],
    expect: /missing M06: SELECT on table portal.demo_state_event to portal_owner/,
  },
  {
    id: 'M05',
    title: "the provisioner role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_provisioner']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_provisioner']],
    expect: /missing M05: USAGE on schema portal to portal_provisioner/,
  },
  {
    id: 'M04',
    title: "the provisioner login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${PROVISIONER}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${PROVISIONER}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${PROVISIONER}`),
  },
  {
    id: 'M02',
    title: "the provisioner login's membership",
    apply: [[PG, `REVOKE portal_provisioner FROM ${PROVISIONER}`]],
    undo: [[PG, `GRANT portal_provisioner TO ${PROVISIONER}`]],
    expect: new RegExp(`missing M02: ${PROVISIONER} is a member of portal_provisioner`),
  },
  {
    id: 'M06',
    title: "the prospect role's INSERT on the requests",
    apply: [[P, 'REVOKE INSERT ON portal.demo_request FROM portal_prospect']],
    undo: [[P, 'GRANT INSERT ON portal.demo_request TO portal_prospect']],
    expect: /missing M06: INSERT on table portal.demo_request to portal_prospect/,
  },
  {
    id: 'M07',
    title: "the prospect role's SELECT on a status column of the requests",
    apply: [[P, 'REVOKE SELECT (publication_name) ON portal.demo_request FROM portal_prospect']],
    undo: [[P, 'GRANT SELECT (publication_name) ON portal.demo_request TO portal_prospect']],
    expect: /missing M07: SELECT on column portal.demo_request.publication_name to portal_prospect/,
  },
  {
    id: 'M09',
    title: "the prospect role's EXECUTE on the bound-address function",
    apply: [[P, 'REVOKE EXECUTE ON FUNCTION public.bound_address() FROM portal_prospect']],
    undo: [[P, 'GRANT EXECUTE ON FUNCTION public.bound_address() TO portal_prospect']],
    expect: /missing M09: EXECUTE on function public.bound_address\(\) to portal_prospect/,
  },
  {
    id: 'M20',
    title: 'the own-row policy dropped from the requests',
    apply: [[P, 'DROP POLICY own_request ON portal.demo_request']],
    undo: [
      [
        P,
        'CREATE POLICY own_request ON portal.demo_request AS PERMISSIVE FOR SELECT TO portal_prospect USING (verified_address = public.bound_address())',
      ],
    ],
    expect: /missing M20: policy own_request on portal.demo_request: cmd=r permissive=true/,
  },
  {
    id: 'M20',
    title: "the lifecycle worker's read policy dropped from the requests",
    apply: [[P, 'DROP POLICY provisioner_read ON portal.demo_request']],
    undo: [
      [
        P,
        'CREATE POLICY provisioner_read ON portal.demo_request AS PERMISSIVE FOR SELECT TO portal_provisioner USING (true)',
      ],
    ],
    expect: /missing M20: policy provisioner_read on portal.demo_request: cmd=r/,
  },
  {
    id: 'M06',
    title: "the provisioner role's SELECT on the requests",
    apply: [[P, 'REVOKE SELECT ON portal.demo_request FROM portal_provisioner']],
    undo: [[P, 'GRANT SELECT ON portal.demo_request TO portal_provisioner']],
    expect: /missing M06: SELECT on table portal.demo_request to portal_provisioner/,
  },
  {
    id: 'M05',
    title: "the prospect role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_prospect']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_prospect']],
    expect: /missing M05: USAGE on schema portal to portal_prospect/,
  },
  {
    id: 'M04',
    title: "the prospect login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${PROSPECT}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${PROSPECT}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${PROSPECT}`),
  },
  {
    id: 'M02',
    title: "the prospect login's membership",
    apply: [[PG, `REVOKE portal_prospect FROM ${PROSPECT}`]],
    undo: [[PG, `GRANT portal_prospect TO ${PROSPECT}`]],
    expect: new RegExp(`missing M02: ${PROSPECT} is a member of portal_prospect`),
  },
  {
    id: 'M06',
    title: "the controller role's SELECT on the approvals",
    apply: [[P, 'REVOKE SELECT ON portal.approval FROM portal_controller']],
    undo: [[P, 'GRANT SELECT ON portal.approval TO portal_controller']],
    expect: /missing M06: SELECT on table portal.approval to portal_controller/,
  },
  {
    id: 'M07',
    title: "the controller role's SELECT on a register column of its plan",
    apply: [[P, 'REVOKE SELECT (state_folder) ON portal.tenant_register FROM portal_controller']],
    undo: [[P, 'GRANT SELECT (state_folder) ON portal.tenant_register TO portal_controller']],
    expect:
      /missing M07: SELECT on column portal.tenant_register.state_folder to portal_controller/,
  },
  {
    id: 'M05',
    title: "the controller role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_controller']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_controller']],
    expect: /missing M05: USAGE on schema portal to portal_controller/,
  },
  {
    id: 'M04',
    title: "the controller login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${CONTROLLER}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${CONTROLLER}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${CONTROLLER}`),
  },
  {
    id: 'M02',
    title: "the controller login's membership",
    apply: [[PG, `REVOKE portal_controller FROM ${CONTROLLER}`]],
    undo: [[PG, `GRANT portal_controller TO ${CONTROLLER}`]],
    expect: new RegExp(`missing M02: ${CONTROLLER} is a member of portal_controller`),
  },
  {
    id: 'M20',
    title: "the controller's read policy dropped from the register",
    apply: [[P, 'DROP POLICY controller_read ON portal.tenant_register']],
    undo: [
      [
        P,
        'CREATE POLICY controller_read ON portal.tenant_register AS PERMISSIVE FOR SELECT TO portal_controller USING (true)',
      ],
    ],
    expect: /missing M20: policy controller_read on portal.tenant_register: cmd=r/,
  },
  {
    id: 'M06',
    title: "the documents reader role's SELECT on the document versions",
    apply: [[P, 'REVOKE SELECT ON portal.document_version FROM portal_documents_reader']],
    undo: [[P, 'GRANT SELECT ON portal.document_version TO portal_documents_reader']],
    expect: /missing M06: SELECT on table portal.document_version to portal_documents_reader/,
  },
  {
    id: 'M07',
    title: "the documents reader role's SELECT on an acceptance column the gate reads",
    apply: [
      [P, 'REVOKE SELECT (version) ON portal.document_acceptance FROM portal_documents_reader'],
    ],
    undo: [[P, 'GRANT SELECT (version) ON portal.document_acceptance TO portal_documents_reader']],
    expect:
      /missing M07: SELECT on column portal.document_acceptance.version to portal_documents_reader/,
  },
  {
    id: 'M05',
    title: "the documents reader role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_documents_reader']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_documents_reader']],
    expect: /missing M05: USAGE on schema portal to portal_documents_reader/,
  },
  {
    id: 'M04',
    title: "the documents reader login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${DOCUMENTS_READER}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${DOCUMENTS_READER}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${DOCUMENTS_READER}`),
  },
  {
    id: 'M02',
    title: "the documents reader login's membership",
    apply: [[PG, `REVOKE portal_documents_reader FROM ${DOCUMENTS_READER}`]],
    undo: [[PG, `GRANT portal_documents_reader TO ${DOCUMENTS_READER}`]],
    expect: new RegExp(`missing M02: ${DOCUMENTS_READER} is a member of portal_documents_reader`),
  },
  {
    id: 'M20',
    title: "the documents reader's read policy dropped from the acceptances",
    apply: [[P, 'DROP POLICY documents_reader_read ON portal.document_acceptance']],
    undo: [
      [
        P,
        'CREATE POLICY documents_reader_read ON portal.document_acceptance AS PERMISSIVE FOR SELECT TO portal_documents_reader USING (true)',
      ],
    ],
    expect: /missing M20: policy documents_reader_read on portal.document_acceptance: cmd=r/,
  },
  // The identity attach role holds no table privilege and executes two functions: each extra
  // below is what the provisioning check must refuse, each missing one what it must demand.
  {
    id: 'M06',
    title: 'SELECT on the register given to the identity attacher role',
    apply: [[P, 'GRANT SELECT ON portal.tenant_register TO portal_identity_attacher']],
    undo: [[P, 'REVOKE SELECT ON portal.tenant_register FROM portal_identity_attacher']],
    expect: /extra M06: SELECT on table portal.tenant_register to portal_identity_attacher/,
  },
  {
    id: 'M06',
    title: 'UPDATE on the accounts given to the identity attacher role',
    apply: [[P, 'GRANT UPDATE ON portal.account TO portal_identity_attacher']],
    undo: [[P, 'REVOKE UPDATE ON portal.account FROM portal_identity_attacher']],
    expect: /extra M06: UPDATE on table portal.account to portal_identity_attacher/,
  },
  {
    id: 'M09',
    title: 'EXECUTE on the sign-up function given to the identity attacher role',
    apply: [
      [P, 'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_identity_attacher'],
    ],
    undo: [
      [
        P,
        'REVOKE EXECUTE ON FUNCTION portal.accept_signup(text, text) FROM portal_identity_attacher',
      ],
    ],
    expect:
      /extra M09: EXECUTE on function portal\.accept_signup\(pg_catalog\.text,pg_catalog\.text\) to portal_identity_attacher/,
  },
  {
    id: 'M09',
    title: 'EXECUTE on the attach function given to the tenant role',
    apply: [
      [P, 'GRANT EXECUTE ON FUNCTION portal.attach_organisation(uuid, text) TO portal_tenant'],
    ],
    undo: [
      [P, 'REVOKE EXECUTE ON FUNCTION portal.attach_organisation(uuid, text) FROM portal_tenant'],
    ],
    expect:
      /extra M09: EXECUTE on function portal\.attach_organisation\(pg_catalog\.uuid,pg_catalog\.text\) to portal_tenant/,
  },
  {
    id: 'M09',
    title: 'the attach function changed to run with the caller’s rights',
    apply: [[P, 'ALTER FUNCTION portal.attach_organisation(uuid, text) SECURITY INVOKER']],
    undo: [[P, 'ALTER FUNCTION portal.attach_organisation(uuid, text) SECURITY DEFINER']],
    expect:
      /extra M09: definition of portal\.attach_organisation\(pg_catalog\.uuid,pg_catalog\.text\): .*secdef=false/,
  },
  {
    id: 'M09',
    title: "the identity attacher role's EXECUTE on the attach function",
    apply: [
      [
        P,
        'REVOKE EXECUTE ON FUNCTION portal.attach_organisation(uuid, text) FROM portal_identity_attacher',
      ],
    ],
    undo: [
      [
        P,
        'GRANT EXECUTE ON FUNCTION portal.attach_organisation(uuid, text) TO portal_identity_attacher',
      ],
    ],
    expect:
      /missing M09: EXECUTE on function portal\.attach_organisation\(pg_catalog\.uuid,pg_catalog\.text\) to portal_identity_attacher/,
  },
  {
    id: 'M09',
    title: "the identity attacher role's EXECUTE on the list function",
    apply: [
      [
        P,
        'REVOKE EXECUTE ON FUNCTION portal.signups_awaiting_organisation() FROM portal_identity_attacher',
      ],
    ],
    undo: [
      [
        P,
        'GRANT EXECUTE ON FUNCTION portal.signups_awaiting_organisation() TO portal_identity_attacher',
      ],
    ],
    expect:
      /missing M09: EXECUTE on function portal\.signups_awaiting_organisation\(\) to portal_identity_attacher/,
  },
  {
    id: 'M05',
    title: "the identity attacher role's USAGE on schema portal",
    apply: [[P, 'REVOKE USAGE ON SCHEMA portal FROM portal_identity_attacher']],
    undo: [[P, 'GRANT USAGE ON SCHEMA portal TO portal_identity_attacher']],
    expect: /missing M05: USAGE on schema portal to portal_identity_attacher/,
  },
  {
    id: 'M04',
    title: "the identity attacher login's CONNECT",
    apply: [[PG, `REVOKE CONNECT ON DATABASE ${P} FROM ${IDENTITY_ATTACHER}`]],
    undo: [[PG, `GRANT CONNECT ON DATABASE ${P} TO ${IDENTITY_ATTACHER}`]],
    expect: new RegExp(`missing M04: CONNECT on database ${P} to ${IDENTITY_ATTACHER}`),
  },
  {
    id: 'M02',
    title: "the identity attacher login's membership",
    apply: [[PG, `REVOKE portal_identity_attacher FROM ${IDENTITY_ATTACHER}`]],
    undo: [[PG, `GRANT portal_identity_attacher TO ${IDENTITY_ATTACHER}`]],
    expect: new RegExp(`missing M02: ${IDENTITY_ATTACHER} is a member of portal_identity_attacher`),
  },
  // The expiry function frees abandoned sign-ups and is the owner role's alone.
  {
    id: 'M09',
    title: 'EXECUTE on the expiry function given to the prospect role',
    apply: [[P, 'GRANT EXECUTE ON FUNCTION portal.expire_signups() TO portal_prospect']],
    undo: [[P, 'REVOKE EXECUTE ON FUNCTION portal.expire_signups() FROM portal_prospect']],
    expect: /extra M09: EXECUTE on function portal\.expire_signups\(\) to portal_prospect/,
  },
  {
    id: 'M09',
    title: 'EXECUTE on the expiry function given to the tenant role',
    apply: [[P, 'GRANT EXECUTE ON FUNCTION portal.expire_signups() TO portal_tenant']],
    undo: [[P, 'REVOKE EXECUTE ON FUNCTION portal.expire_signups() FROM portal_tenant']],
    expect: /extra M09: EXECUTE on function portal\.expire_signups\(\) to portal_tenant/,
  },
  {
    id: 'M09',
    title: "the owner role's EXECUTE on the expiry function",
    apply: [[P, 'REVOKE EXECUTE ON FUNCTION portal.expire_signups() FROM portal_owner']],
    undo: [[P, 'GRANT EXECUTE ON FUNCTION portal.expire_signups() TO portal_owner']],
    expect: /missing M09: EXECUTE on function portal\.expire_signups\(\) to portal_owner/,
  },
  {
    id: 'M09',
    title: 'the expiry function changed to run with the caller’s rights',
    apply: [[P, 'ALTER FUNCTION portal.expire_signups() SECURITY INVOKER']],
    undo: [[P, 'ALTER FUNCTION portal.expire_signups() SECURITY DEFINER']],
    expect: /extra M09: definition of portal\.expire_signups\(\): .*secdef=false/,
  },
];
