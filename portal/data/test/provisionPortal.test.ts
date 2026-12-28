import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateSchema } from '../src/migrate.js';
import { readMigrations, replayMigrations } from '../provision/migrations.js';
import {
  connectionOptions,
  poolFor,
  provisionPortal,
  verifyBoundary,
} from '../provision/provisionPortal.js';
import { dropDatabase, testPool, testUrl } from './helpers.js';
import {
  CONTROLLER,
  CONTROLLER_PW,
  DOCUMENTS_READER,
  PROVISIONING_API,
  ACCOUNT_MAKER,
  DOCUMENTS_READER_PW,
  PROVISIONING_API_PW,
  ACCOUNT_MAKER_PW,
  MIGRATOR,
  MIGRATOR_PW,
  OWNER,
  PROV_DB,
  PROSPECT,
  PROSPECT_PW,
  PROVISIONER,
  TENANT,
  TENANT_PW,
  admin,
  provConfig,
  resetServer,
  run,
  serverMajor,
  stateSnapshot,
} from './provisionSetup.js';

// The command's lifecycle on a real server: a fresh database, a second run, a
// pending migration, the one crash state CREATE DATABASE can leave, and the
// compiled entry point. Refusals on tampered state are in closedWorld.test.ts.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];

async function connectAs(login: string, password: string, database = PROV_DB): Promise<void> {
  const client = new pg.Client(connectionOptions(testUrl(database, login), password));
  client.on('error', () => undefined);
  try {
    await client.connect();
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function privilege(role: string, table: string, what: string): Promise<boolean> {
  const [result] = await admin(
    PROV_DB,
    `SELECT has_table_privilege('${role}', '${table}', '${what}') AS p`
  );
  return Boolean(result!.rows[0].p);
}

async function columnPrivilege(role: string, column: string): Promise<boolean> {
  const [result] = await admin(
    PROV_DB,
    `SELECT has_column_privilege('${role}', 'portal.demo_request', '${column}', 'SELECT') AS p`
  );
  return Boolean(result!.rows[0].p);
}

describe('the provisioning lifecycle', () => {
  if (ADMIN_URL === undefined) {
    it('needs PORTAL_TEST_DATABASE_URL', () => {
      throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
    });
    return;
  }

  beforeEach(async () => {
    await resetServer();
  }, 60000);

  afterAll(async () => {
    await resetServer();
  }, 60000);

  it('creates exactly the manifest on a fresh server and verifies the boundary', async () => {
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual([
      'pre-check passed: no difference from the manifest',
      `created portal_tenant, portal_owner, portal_provisioner, portal_prospect, portal_controller, portal_provisioning_api, portal_documents_reader, portal_account_maker, ${TENANT}, ${OWNER}, ${PROVISIONER}, ${PROSPECT}, ${CONTROLLER}, ${DOCUMENTS_READER}, ${PROVISIONING_API}, ${ACCOUNT_MAKER}, ${MIGRATOR}`,
      `created database ${PROV_DB}`,
      'applied migration 0000_binding_functions',
      'applied migration 0001_tenant_register',
      'applied migration 0002_health_reading',
      'applied migration 0003_versioned_documents',
      'applied migration 0004_moderation_setting',
      'applied migration 0005_tenant_kind',
      'applied migration 0006_demo_lifecycle_register',
      'applied migration 0007_demo_rebuild_extended',
      'applied migration 0008_tenant_name',
      'applied migration 0009_custom_domain',
      'applied migration 0010_demo_request',
      'applied migration 0011_support_access',
      'applied migration 0012_demo_request_status_read',
      'applied migration 0013_moderation_item',
      'applied migration 0014_tenant_billing',
      'applied migration 0015_tenant_erasure_request',
      'applied migration 0016_demo_extension_request',
      'applied migration 0017_professional_enquiry',
      'applied migration 0018_federation_setting',
      'applied migration 0019_account_entity',
      'applied migration 0020_demo_one_open_claim',
      'applied migration 0021_tenant_settings_placement_history',
      'applied migration 0022_tenant_register_history_trigger',
      'applied migration 0023_tenant_provisioning_facts_and_approval',
      'applied migration 0024_register_facts_history_and_approval_append_only',
      'applied migration 0025_tenant_history_erasure',
      'applied migration 0026_documents_reader_policy',
      'applied migration 0027_demo_end_request',
      'applied migration 0028_demo_slot_binding',
      'applied migration 0029_tenant_signup',
      'applied migration 0030_signup_expiry',
      'applied migration 0031_controller_fact',
      'applied migration 0032_controller_fact',
      'applied migration 0033_signup_reserved_name',
      'applied migration 0034_signup_expiry_own_records',
      'applied migration 0035_signup_running_trial',
      'applied migration 0036_signup_site_words',
      'applied migration 0037_account_request',
      // The post-check ran as the migrator, which cannot read everything: it
      // names, per mechanism, what it did not observe.
      expect.stringMatching(new RegExp(`^not observed as ${MIGRATOR}, M01: `)),
      expect.stringMatching(new RegExp(`^not observed as ${MIGRATOR}, M27: `)),
      expect.stringMatching(new RegExp(`^not observed as ${MIGRATOR}, M28: `)),
      'post-check passed: the server matches the manifest',
      'boundary verified',
      'portal database provisioned',
    ]);
    // The migrator, not the administrator, owns the database and what the
    // migrations made in it: step 5 ran as the migrator.
    const [owners] = await admin(
      PROV_DB,
      `SELECT pg_get_userbyid(d.datdba) AS database,
              pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'public')) AS public_schema,
              pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = to_regclass('portal.tenant_register'))) AS "table",
              pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = to_regclass('drizzle.__drizzle_migrations'))) AS history,
              pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = to_regprocedure('public.bound_tenant()'))) AS "function"
         FROM pg_database d WHERE d.datname = '${PROV_DB}'`
    );
    const major = await serverMajor();
    expect(owners!.rows[0]).toEqual({
      database: MIGRATOR,
      public_schema: major >= 15 ? 'pg_database_owner' : MIGRATOR,
      table: MIGRATOR,
      history: MIGRATOR,
      function: MIGRATOR,
    });
    const [attributes] = await admin(
      'postgres',
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
         FROM pg_roles WHERE rolname = '${MIGRATOR}'`
    );
    expect(attributes!.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: true,
    });
    const [members] = await admin(
      'postgres',
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member = '${MIGRATOR}'::regrole`
    );
    expect(members!.rows[0].n).toBe(0);
    await connectAs(MIGRATOR, MIGRATOR_PW);
    // Nothing deletes, and nothing updates a registration.
    expect(await privilege('portal_owner', 'portal.tenant_register', 'DELETE')).toBe(false);
    expect(await privilege('portal_owner', 'portal.tenant_register', 'UPDATE')).toBe(false);
    // A tenant cannot set or change its own kind: it holds SELECT on the
    // register and nothing that writes it. Only the owner role inserts one.
    expect(await privilege('portal_tenant', 'portal.tenant_register', 'SELECT')).toBe(true);
    expect(await privilege('portal_tenant', 'portal.tenant_register', 'INSERT')).toBe(false);
    expect(await privilege('portal_tenant', 'portal.tenant_register', 'UPDATE')).toBe(false);
    expect(await privilege('portal_tenant', 'portal.tenant_register', 'DELETE')).toBe(false);
    expect(await privilege('portal_owner', 'portal.tenant_register', 'INSERT')).toBe(true);
    expect(await privilege('portal_owner', 'portal.health_reading', 'DELETE')).toBe(false);
    expect(await privilege('portal_owner', 'portal.health_reading', 'UPDATE')).toBe(true);
    // A published version and an acceptance are never changed or removed.
    for (const table of ['portal.document_version', 'portal.document_acceptance']) {
      for (const role of ['portal_owner', 'portal_tenant']) {
        expect(await privilege(role, table, 'UPDATE')).toBe(false);
        expect(await privilege(role, table, 'DELETE')).toBe(false);
      }
    }
    expect(await privilege('portal_tenant', 'portal.document_version', 'INSERT')).toBe(false);
    expect(await privilege('portal_owner', 'portal.document_acceptance', 'INSERT')).toBe(false);
    // A tenant saves and changes its own moderation settings; nothing deletes one.
    expect(await privilege('portal_tenant', 'portal.moderation_setting', 'INSERT')).toBe(true);
    expect(await privilege('portal_tenant', 'portal.moderation_setting', 'UPDATE')).toBe(true);
    expect(await privilege('portal_tenant', 'portal.moderation_setting', 'DELETE')).toBe(false);
    expect(await privilege('portal_owner', 'portal.moderation_setting', 'SELECT')).toBe(false);
    // A tenant holds and reads its own queue items; nothing changes or deletes one yet.
    expect(await privilege('portal_tenant', 'portal.moderation_item', 'INSERT')).toBe(true);
    expect(await privilege('portal_tenant', 'portal.moderation_item', 'SELECT')).toBe(true);
    expect(await privilege('portal_tenant', 'portal.moderation_item', 'UPDATE')).toBe(false);
    expect(await privilege('portal_tenant', 'portal.moderation_item', 'DELETE')).toBe(false);
    expect(await privilege('portal_owner', 'portal.moderation_item', 'SELECT')).toBe(false);
    // A tenant requests, connects and removes its own domains; it never edits a row,
    // and no other role touches either table.
    for (const table of ['portal.custom_domain_request', 'portal.connected_domain']) {
      for (const verb of ['INSERT', 'SELECT', 'DELETE']) {
        expect(await privilege('portal_tenant', table, verb)).toBe(true);
      }
      expect(await privilege('portal_tenant', table, 'UPDATE')).toBe(false);
      for (const role of ['portal_owner', 'portal_provisioner']) {
        expect(await privilege(role, table, 'SELECT')).toBe(false);
      }
    }
    // The provisioner role appends and reads the register and the events; it
    // changes and removes nothing, and no other role writes them. It inserts by
    // column, so it holds no table-wide INSERT and none on the timestamp the
    // database sets for each table.
    const stamps: Record<string, string> = {
      'portal.demo_state_event': 'recorded_at',
      'portal.hostname_register': 'allocated_at',
      'portal.hostname_retirement': 'retired_at',
    };
    for (const [table, stamp] of Object.entries(stamps)) {
      expect(await privilege('portal_provisioner', table, 'INSERT')).toBe(false);
      const [granted] = await admin(
        PROV_DB,
        `SELECT a.attname AS name, has_column_privilege('portal_provisioner', '${table}', a.attname, 'INSERT') AS p
           FROM pg_attribute a WHERE a.attrelid = '${table}'::regclass AND a.attnum > 0 AND NOT a.attisdropped`
      );
      const insertable = new Map<string, boolean>(
        granted!.rows.map((row: { name: string; p: boolean }) => [row.name, row.p])
      );
      expect(insertable.get(stamp)).toBe(false);
      expect([...insertable.values()].filter(Boolean).length).toBe(insertable.size - 1);
      expect(await privilege('portal_provisioner', table, 'SELECT')).toBe(true);
      expect(await privilege('portal_provisioner', table, 'UPDATE')).toBe(false);
      expect(await privilege('portal_provisioner', table, 'DELETE')).toBe(false);
      expect(await privilege('portal_owner', table, 'SELECT')).toBe(true);
      expect(await privilege('portal_owner', table, 'INSERT')).toBe(false);
      expect(await privilege('portal_tenant', table, 'SELECT')).toBe(false);
    }
    // The front door inserts a request and reads its own, through a row policy
    // on the address it binds: it cannot change one or remove one. The
    // lifecycle worker and the owner console read what it wrote and write
    // nothing to it.
    expect(await privilege('portal_prospect', 'portal.demo_request', 'INSERT')).toBe(true);
    // It reads three columns of the table, not the table.
    expect(await privilege('portal_prospect', 'portal.demo_request', 'SELECT')).toBe(false);
    for (const column of ['demo_id', 'publication_name', 'submitted_at']) {
      expect(await columnPrivilege('portal_prospect', column)).toBe(true);
    }
    for (const column of ['verified_subject', 'verified_address', 'consent_wording']) {
      expect(await columnPrivilege('portal_prospect', column)).toBe(false);
    }
    for (const what of ['UPDATE', 'DELETE']) {
      expect(await privilege('portal_prospect', 'portal.demo_request', what)).toBe(false);
    }
    for (const role of ['portal_provisioner', 'portal_owner']) {
      expect(await privilege(role, 'portal.demo_request', 'SELECT')).toBe(true);
      for (const what of ['INSERT', 'UPDATE', 'DELETE']) {
        expect(await privilege(role, 'portal.demo_request', what)).toBe(false);
      }
    }
    expect(await privilege('portal_tenant', 'portal.demo_request', 'SELECT')).toBe(false);
    // The front door holds nothing on any other portal table.
    for (const table of [
      'portal.tenant_register',
      'portal.demo_state_event',
      'portal.hostname_register',
      'portal.hostname_retirement',
    ]) {
      expect(await privilege('portal_prospect', table, 'SELECT')).toBe(false);
      expect(await privilege('portal_prospect', table, 'INSERT')).toBe(false);
    }
    // A bare login session, with no SET ROLE, holds nothing in the portal schema.
    expect(await privilege(TENANT, 'portal.tenant_register', 'SELECT')).toBe(false);
  });

  it('changes nothing but the passwords on a second run', async () => {
    expect((await run()).code).toBe(0);
    const before = await stateSnapshot();
    const second = await run(
      {},
      {
        tenant: 'rotated-tenant-1',
        owner: 'rotated-owner-1',
        provisioner: 'rotated-prov-1',
        prospect: 'rotated-prospect-1',
        controller: 'rotated-controller-1',
        documentsReader: 'rotated-reader-1',
        accountMaker: 'rotated-account-maker-1',
        migrator: 'rotated-migrator-1',
      }
    );
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toContain('passwords rotated');
    expect(second.out.some((line) => line.startsWith('applied migration'))).toBe(false);
    const after = await stateSnapshot();
    const strip = (lines: string[]): string[] =>
      lines.filter(
        (line) =>
          ![
            TENANT,
            OWNER,
            PROVISIONER,
            PROSPECT,
            CONTROLLER,
            DOCUMENTS_READER,
            PROVISIONING_API,
            ACCOUNT_MAKER,
            MIGRATOR,
          ].some((login) => line.startsWith(`${login} `))
      );
    expect(strip(after)).toEqual(strip(before));
    expect(after).not.toEqual(before);
    await connectAs(TENANT, 'rotated-tenant-1');
    await expect(connectAs(TENANT, TENANT_PW)).rejects.toThrow();
    await connectAs(CONTROLLER, 'rotated-controller-1');
    await expect(connectAs(CONTROLLER, CONTROLLER_PW)).rejects.toThrow();
    await connectAs(DOCUMENTS_READER, 'rotated-reader-1');
    await expect(connectAs(DOCUMENTS_READER, DOCUMENTS_READER_PW)).rejects.toThrow();
    await connectAs(ACCOUNT_MAKER, 'rotated-account-maker-1');
    await expect(connectAs(ACCOUNT_MAKER, ACCOUNT_MAKER_PW)).rejects.toThrow();
    await connectAs(MIGRATOR, 'rotated-migrator-1');
    await expect(connectAs(MIGRATOR, MIGRATOR_PW)).rejects.toThrow();
  });

  async function prospectVerifier(): Promise<string> {
    const [result] = await admin(
      'postgres',
      `SELECT coalesce(rolpassword, '-') AS v FROM pg_authid WHERE rolname = '${PROSPECT}'`
    );
    return result!.rows[0].v as string;
  }

  it('needs no prospect password file: it creates the login with a password no one holds, leaves it on a second run, and sets it when the file is named', async () => {
    const first = await run({}, { prospect: null });
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `${PROSPECT} created with a password no one holds: PORTAL_PROSPECT_PASSWORD_FILE was not named; name it in a later full run to set one`
    );
    // The run held the password it made, so the boundary test covered the login.
    expect(first.out).not.toContain(
      'prospect login not smoke-tested: this run holds no password for it'
    );
    expect(first.out).toContain('boundary verified');
    const made = await prospectVerifier();
    expect(made).toMatch(/^SCRAM-SHA-256\$/);
    // Nothing the operator holds opens it: not the test fixture's, not an empty one.
    await expect(connectAs(PROSPECT, PROSPECT_PW)).rejects.toThrow();
    await expect(connectAs(PROSPECT, '')).rejects.toThrow();
    const state = await stateSnapshot();

    const second = await run({}, { prospect: null });
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toContain(
      `${PROSPECT} password left as it is: PORTAL_PROSPECT_PASSWORD_FILE was not named`
    );
    expect(second.out).toContain(
      'prospect login not smoke-tested: this run holds no password for it'
    );
    expect(await prospectVerifier()).toBe(made);
    const strip = (lines: string[]): string[] =>
      lines.filter(
        (line) =>
          ![
            TENANT,
            OWNER,
            PROVISIONER,
            PROSPECT,
            CONTROLLER,
            DOCUMENTS_READER,
            PROVISIONING_API,
            ACCOUNT_MAKER,
            MIGRATOR,
          ].some((login) => line.startsWith(`${login} `))
      );
    expect(strip(await stateSnapshot())).toEqual(strip(state));

    const third = await run();
    expect(third.err).toEqual([]);
    expect(third.code).toBe(0);
    expect(await prospectVerifier()).not.toBe(made);
    await connectAs(PROSPECT, PROSPECT_PW);
  });

  async function readerVerifier(): Promise<string> {
    const [result] = await admin(
      'postgres',
      `SELECT coalesce(rolpassword, '-') AS v FROM pg_authid WHERE rolname = '${DOCUMENTS_READER}'`
    );
    return result!.rows[0].v as string;
  }

  it('needs no documents reader password file: it creates the login with a password no one holds, leaves it on a second run, and sets it when the file is named', async () => {
    const first = await run({}, { documentsReader: null });
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `${DOCUMENTS_READER} created with a password no one holds: PORTAL_DOCUMENTS_READER_PASSWORD_FILE was not named; the delivery that keeps the login's connection file makes the login itself`
    );
    // The run held the password it made, so the boundary test covered the login.
    expect(first.out).not.toContain(
      'documents reader login not smoke-tested: this run holds no password for it'
    );
    expect(first.out).toContain('boundary verified');
    const made = await readerVerifier();
    expect(made).toMatch(/^SCRAM-SHA-256\$/);
    await expect(connectAs(DOCUMENTS_READER, DOCUMENTS_READER_PW)).rejects.toThrow();
    await expect(connectAs(DOCUMENTS_READER, '')).rejects.toThrow();

    const second = await run({}, { documentsReader: null });
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toContain(
      `${DOCUMENTS_READER} password left as it is: PORTAL_DOCUMENTS_READER_PASSWORD_FILE was not named`
    );
    expect(second.out).toContain(
      'documents reader login not smoke-tested: this run holds no password for it'
    );
    expect(await readerVerifier()).toBe(made);

    const third = await run();
    expect(third.err).toEqual([]);
    expect(third.code).toBe(0);
    expect(await readerVerifier()).not.toBe(made);
    await connectAs(DOCUMENTS_READER, DOCUMENTS_READER_PW);
  });

  it('never prints the password it makes for a new documents reader login', async () => {
    const seen: string[] = [];
    const result = await run(
      {
        attempt: async (_database, login, password) => {
          if (login === DOCUMENTS_READER) seen.push(password);
          return '28000';
        },
      },
      { documentsReader: null }
    );
    expect(result.code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    const output = [...result.out, ...result.err].join('\n');
    for (const password of seen) expect(output).not.toContain(password);
  });

  async function accountMakerVerifier(): Promise<string> {
    const [result] = await admin(
      'postgres',
      `SELECT coalesce(rolpassword, '-') AS v FROM pg_authid WHERE rolname = '${ACCOUNT_MAKER}'`
    );
    return result!.rows[0].v as string;
  }

  it('needs no account maker password file: it creates the login with a password no one holds, leaves it on a second run, and sets it when the file is named', async () => {
    const first = await run({}, { accountMaker: null });
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `${ACCOUNT_MAKER} created with a password no one holds: PORTAL_ACCOUNT_MAKER_PASSWORD_FILE was not named; the delivery that keeps the login's password file makes the login itself`
    );
    // The run held the password it made, so the boundary test covered the login.
    expect(first.out).not.toContain(
      'account maker login not smoke-tested: this run holds no password for it'
    );
    expect(first.out).toContain('boundary verified');
    const made = await accountMakerVerifier();
    expect(made).toMatch(/^SCRAM-SHA-256\$/);
    await expect(connectAs(ACCOUNT_MAKER, ACCOUNT_MAKER_PW)).rejects.toThrow();
    await expect(connectAs(ACCOUNT_MAKER, '')).rejects.toThrow();

    const second = await run({}, { accountMaker: null });
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toContain(
      `${ACCOUNT_MAKER} password left as it is: PORTAL_ACCOUNT_MAKER_PASSWORD_FILE was not named`
    );
    expect(second.out).toContain(
      'account maker login not smoke-tested: this run holds no password for it'
    );
    expect(await accountMakerVerifier()).toBe(made);

    const third = await run();
    expect(third.err).toEqual([]);
    expect(third.code).toBe(0);
    expect(await accountMakerVerifier()).not.toBe(made);
    await connectAs(ACCOUNT_MAKER, ACCOUNT_MAKER_PW);
  });

  it('never prints the password it makes for a new account maker login', async () => {
    const seen: string[] = [];
    const result = await run(
      {
        attempt: async (_database, login, password) => {
          if (login === ACCOUNT_MAKER) seen.push(password);
          return '28000';
        },
      },
      { accountMaker: null }
    );
    expect(result.code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    const output = [...result.out, ...result.err].join('\n');
    for (const password of seen) expect(output).not.toContain(password);
  });

  async function apiVerifier(): Promise<string> {
    const [result] = await admin(
      'postgres',
      `SELECT coalesce(rolpassword, '-') AS v FROM pg_authid WHERE rolname = '${PROVISIONING_API}'`
    );
    return result!.rows[0].v as string;
  }

  it('needs no provisioning API password file: it creates the login with a password no one holds, leaves it on a second run, and sets it when the file is named', async () => {
    const first = await run({}, { provisioningApi: null });
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      `${PROVISIONING_API} created with a password no one holds: PORTAL_PROVISIONING_API_PASSWORD_FILE was not named; the delivery that keeps the login's password file makes the login itself`
    );
    expect(first.out).toContain('boundary verified');
    const made = await apiVerifier();
    expect(made).toMatch(/^SCRAM-SHA-256\$/);
    await expect(connectAs(PROVISIONING_API, PROVISIONING_API_PW)).rejects.toThrow();
    const second = await run({}, { provisioningApi: null });
    expect(second.err).toEqual([]);
    expect(second.out).toContain(
      `${PROVISIONING_API} password left as it is: PORTAL_PROVISIONING_API_PASSWORD_FILE was not named`
    );
    expect(second.out).toContain(
      'provisioning API login not smoke-tested: this run holds no password for it'
    );
    expect(await apiVerifier()).toBe(made);
    const third = await run();
    expect(third.err).toEqual([]);
    expect(third.code).toBe(0);
    expect(third.out).not.toContain(
      'provisioning API login not smoke-tested: this run holds no password for it'
    );
    await connectAs(PROVISIONING_API, PROVISIONING_API_PW);
  });

  it('never prints the password it makes for a new provisioning API login', async () => {
    const seen: string[] = [];
    const result = await run(
      {
        attempt: async (_database, login, password) => {
          if (login === PROVISIONING_API) seen.push(password);
          return '28000';
        },
      },
      { provisioningApi: null }
    );
    expect(result.code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    const output = [...result.out, ...result.err].join('\n');
    for (const password of seen) expect(output).not.toContain(password);
  });

  it('never prints the password it makes for a new prospect login', async () => {
    const seen: string[] = [];
    const result = await run(
      {
        attempt: async (_database, login, password) => {
          if (login === PROSPECT) seen.push(password);
          return '28000';
        },
      },
      { prospect: null }
    );
    expect(result.code).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    const printed = [...result.out, ...result.err].join('\n');
    for (const password of seen) expect(printed).not.toContain(password);
  });

  it('applies a pending migration and grants what it made, in one transaction', async () => {
    const all = readMigrations();
    const older = await run({ migrations: all.slice(0, 2) });
    expect(older.err).toEqual([]);
    expect(older.code).toBe(0);
    const [absent] = await admin(PROV_DB, "SELECT to_regclass('portal.health_reading') AS t");
    expect(absent!.rows[0].t).toBeNull();
    const upgrade = await run();
    expect(upgrade.err).toEqual([]);
    expect(upgrade.code).toBe(0);
    expect(upgrade.out).toContain('applied migration 0002_health_reading');
    expect(await privilege('portal_owner', 'portal.health_reading', 'INSERT')).toBe(true);
  });

  it('completes a database that was created and left empty (the CREATE DATABASE crash state)', async () => {
    // The state a run leaves when it stops after step 3: the logins and the
    // database exist, owned by the migrator, and nothing is in the database.
    const stopped = await run({ attempt: () => Promise.resolve('ok') });
    expect(stopped.code).toBe(1);
    const [empty] = await admin(PROV_DB, "SELECT to_regnamespace('portal') AS n");
    expect(empty!.rows[0].n).toBeNull();
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(`created database ${PROV_DB}`);
  });

  it('finishes handing schema public to the migrator after a stop between the two steps', async () => {
    const major = await serverMajor();
    const stopped = await run({ attempt: () => Promise.resolve('ok') });
    expect(stopped.code).toBe(1);
    if (major < 15) {
      // Before 15 the schema is the bootstrap superuser's until the command hands it over.
      await admin(PROV_DB, 'ALTER SCHEMA public OWNER TO postgres');
    }
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const [owner] = await admin(
      PROV_DB,
      "SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname = 'public'"
    );
    expect(owner!.rows[0].o).toBe(major >= 15 ? 'pg_database_owner' : MIGRATOR);
  });

  it('refuses a database the administrator owns, as one provisioned before the migrator, and writes nothing', async () => {
    // What a control-plane database looks like if it was provisioned under the
    // superuser: the program refuses it and repairs nothing (a hand step).
    await admin('postgres', `CREATE DATABASE ${PROV_DB}`);
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(
      new RegExp(`extra M18: database ${PROV_DB} is owned by postgres`)
    );
    expect(result.err.join('\n')).toMatch(
      new RegExp(`missing M18: database ${PROV_DB} is owned by ${MIGRATOR}`)
    );
    expect(result.err.at(-1)).toContain('nothing was changed');
    const [roles] = await admin(
      'postgres',
      `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${MIGRATOR}'`
    );
    expect(roles!.rows[0].n).toBe(0);
  });

  it('refuses a migration history it did not ship, writing nothing', async () => {
    expect((await run()).code).toBe(0);
    await admin(
      PROV_DB,
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('f00d', 1)"
    );
    const before = await stateSnapshot();
    const result = await run();
    expect(result.code).toBe(1);
    // The forged row sits one past the shipped migrations, so it moves when one is added.
    const forgedRow = readMigrations().length + 1;
    expect(result.err.join('\n')).toMatch(
      new RegExp(`extra M25: migration history row ${forgedRow} \\(f00d\\)`)
    );
    expect(await stateSnapshot()).toEqual(before);
  });

  it('refuses when the probe finds another database that lets a login in', async () => {
    const result = await run({ attempt: () => Promise.resolve('ok') });
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(
      new RegExp(
        `extra M28: login ${TENANT} was not refused by pg_hba at database postgres \\(got ok\\)`
      )
    );
    // The probe runs after the logins and the database exist: the refusal says
    // so rather than claiming nothing changed.
    expect(result.err).toContain(
      `extra M28: login ${MIGRATOR} was not refused by pg_hba at database postgres (got ok)`
    );
    const major = await serverMajor();
    expect(result.err.at(-1)).toBe(
      'provision failed: refused: 18 difference(s) from the manifest; already done by this run: ' +
        `created portal_tenant, portal_owner, portal_provisioner, portal_prospect, portal_controller, portal_provisioning_api, portal_documents_reader, portal_account_maker, ${TENANT}, ${OWNER}, ${PROVISIONER}, ${PROSPECT}, ${CONTROLLER}, ${DOCUMENTS_READER}, ${PROVISIONING_API}, ${ACCOUNT_MAKER}, ${MIGRATOR}; ` +
        `created database ${PROV_DB} (empty)` +
        (major < 15 ? `; handed schema public of ${PROV_DB} to ${MIGRATOR}` : '')
    );
    expect(result.err.join('\n')).not.toContain('nothing was changed');
  });

  it("accepts initdb's own information_schema grants, PUBLIC holding nothing on seven relations", async () => {
    expect((await run()).code).toBe(0);
    const [result] = await admin(
      PROV_DB,
      `SELECT has_table_privilege('public', 'information_schema._pg_user_mappings', 'SELECT') AS m,
              has_table_privilege('public', 'information_schema.tables', 'SELECT') AS t`
    );
    expect(result!.rows[0]).toEqual({ m: false, t: true });
    const second = await run();
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
  });

  it('refuses an administrator URL that names the portal database itself', async () => {
    await expect(provisionPortal({ ...provConfig(), adminUrl: testUrl(PROV_DB) })).rejects.toThrow(
      'must name a maintenance database'
    );
  });

  it('the boundary smoke test fails when a login holds the other role', async () => {
    expect((await run()).code).toBe(0);
    await admin('postgres', `GRANT portal_owner TO ${TENANT}`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'tenant login assumes portal_owner: expected 42501, got ok'
      );
    } finally {
      await admin('postgres', `REVOKE portal_owner FROM ${TENANT}`);
    }
  });

  it('the boundary smoke test fails when the provisioner login holds the owner role', async () => {
    expect((await run()).code).toBe(0);
    await admin('postgres', `GRANT portal_owner TO ${PROVISIONER}`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'provisioner login assumes portal_owner: expected 42501, got ok'
      );
    } finally {
      await admin('postgres', `REVOKE portal_owner FROM ${PROVISIONER}`);
    }
  });

  it('the boundary smoke test fails when the provisioner role could update the register', async () => {
    expect((await run()).code).toBe(0);
    await admin(PROV_DB, 'GRANT UPDATE ON portal.hostname_register TO portal_provisioner');
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'provisioner updates portal.hostname_register: expected 42501, got ok'
      );
    } finally {
      await admin(PROV_DB, 'REVOKE UPDATE ON portal.hostname_register FROM portal_provisioner');
    }
  });

  it('the boundary smoke test fails when the prospect login holds the owner role', async () => {
    expect((await run()).code).toBe(0);
    await admin('postgres', `GRANT portal_owner TO ${PROSPECT}`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'prospect login assumes portal_owner: expected 42501, got ok'
      );
    } finally {
      await admin('postgres', `REVOKE portal_owner FROM ${PROSPECT}`);
    }
  });

  it.each([
    [
      'a policy that reads another address',
      'ALTER POLICY own_request ON portal.demo_request USING (true)',
      'ALTER POLICY own_request ON portal.demo_request USING (verified_address = public.bound_address())',
    ],
    [
      'a second policy that reads every address',
      'CREATE POLICY open_all ON portal.demo_request FOR SELECT TO portal_prospect USING (true)',
      'DROP POLICY open_all ON portal.demo_request',
    ],
    [
      'row security switched off',
      'ALTER TABLE portal.demo_request DISABLE ROW LEVEL SECURITY',
      'ALTER TABLE portal.demo_request ENABLE ROW LEVEL SECURITY',
    ],
  ])(
    'the boundary smoke test fails for %s: the prospect role would read another address',
    async (_label, sabotage, restore) => {
      expect((await run()).code).toBe(0);
      await admin(PROV_DB, sabotage);
      try {
        await expect(verifyBoundary(provConfig())).rejects.toThrow(
          /prospect reads only its own row of portal\.demo_request: expected ok, got probe failed: the front door saw \d+ requests, want 0, with nothing bound/
        );
      } finally {
        await admin(PROV_DB, restore);
      }
    }
  );

  it('the boundary smoke test fails when the prospect role could no longer read its own request', async () => {
    expect((await run()).code).toBe(0);
    const columns = '(demo_id, publication_name, submitted_at)';
    await admin(PROV_DB, `REVOKE SELECT ${columns} ON portal.demo_request FROM portal_prospect`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'prospect reads only its own row of portal.demo_request: expected ok, got 42501'
      );
    } finally {
      await admin(PROV_DB, `GRANT SELECT ${columns} ON portal.demo_request TO portal_prospect`);
    }
  });

  it.each([
    ['UPDATE', 'updates', 'prospect updates portal.demo_request: expected 42501, got ok'],
    ['DELETE', 'deletes', 'prospect deletes from portal.demo_request: expected 42501, got ok'],
  ])(
    'the boundary smoke test fails when the prospect role could %s a request (%s)',
    async (privilegeName, _verb, message) => {
      expect((await run()).code).toBe(0);
      await admin(PROV_DB, `GRANT ${privilegeName} ON portal.demo_request TO portal_prospect`);
      try {
        await expect(verifyBoundary(provConfig())).rejects.toThrow(message);
      } finally {
        await admin(PROV_DB, `REVOKE ${privilegeName} ON portal.demo_request FROM portal_prospect`);
      }
    }
  );

  it('the boundary smoke test fails when the prospect role could no longer insert a request', async () => {
    expect((await run()).code).toBe(0);
    await admin(PROV_DB, 'REVOKE INSERT ON portal.demo_request FROM portal_prospect');
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'prospect inserts into portal.demo_request: expected ok, got 42501'
      );
    } finally {
      await admin(PROV_DB, 'GRANT INSERT ON portal.demo_request TO portal_prospect');
    }
  });

  it('the boundary smoke test fails when the migrator login holds a portal role, or may create roles', async () => {
    expect((await run()).code).toBe(0);
    await admin('postgres', `GRANT portal_owner TO ${MIGRATOR}`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'migrator login assumes portal_owner: expected 42501, got ok'
      );
    } finally {
      await admin('postgres', `REVOKE portal_owner FROM ${MIGRATOR}`);
    }
    await admin('postgres', `ALTER ROLE ${MIGRATOR} CREATEROLE`);
    try {
      await expect(verifyBoundary(provConfig())).rejects.toThrow(
        'migrator login creates a role: expected 42501, got ok'
      );
    } finally {
      await admin('postgres', `ALTER ROLE ${MIGRATOR} NOCREATEROLE`);
    }
    // A probe that was allowed to create a role still leaves none behind.
    const [left] = await admin(
      'postgres',
      "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'portal_provision_probe'"
    );
    expect(left!.rows[0].n).toBe(0);
  });

  it('never takes PGPASSWORD or a .pgpass password when the file supplies none', async () => {
    expect((await run()).code).toBe(0);
    const home = mkdtempSync(join(tmpdir(), 'portal-pgpass-'));
    const decoy = join(home, '.pgpass');
    writeFileSync(decoy, `*:*:*:*:${TENANT_PW}\n`, { mode: 0o600 });
    const saved = { ...process.env };
    try {
      process.env['PGPASSWORD'] = TENANT_PW;
      process.env['PGPASSFILE'] = decoy;
      process.env['HOME'] = home;
      // One client, always ended: a client that gives up part-way through
      // SCRAM must not leave a half-authenticated backend behind.
      const client = new pg.Client(poolFor(testUrl(PROV_DB, TENANT)).options);
      client.on('error', () => undefined);
      const error = await client.connect().then(
        () => undefined,
        (e: unknown) => e
      );
      await client.end().catch(() => undefined);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/password|authentication/i);
    } finally {
      process.env = saved;
      rmSync(home, { recursive: true });
    }
  });
});

describe("the replay of drizzle's migrator", () => {
  if (ADMIN_URL === undefined) return;
  const viaDrizzle = 'portal_prov_drizzle';
  const viaReplay = 'portal_prov_replay';

  beforeAll(async () => {
    await resetServer();
    // The policies name the portal roles, so they must exist.
    await admin(
      'postgres',
      'CREATE ROLE portal_tenant NOLOGIN',
      'CREATE ROLE portal_owner NOLOGIN',
      'CREATE ROLE portal_provisioner NOLOGIN',
      'CREATE ROLE portal_prospect NOLOGIN',
      'CREATE ROLE portal_controller NOLOGIN',
      'CREATE ROLE portal_provisioning_api NOLOGIN',
      'CREATE ROLE portal_documents_reader NOLOGIN',
      'CREATE ROLE portal_account_maker NOLOGIN'
    );
  }, 60000);

  afterAll(async () => {
    const pool = testPool('postgres', undefined, undefined, 1);
    for (const database of [viaDrizzle, viaReplay]) await dropDatabase(pool, database);
    await pool.end();
    await resetServer();
  }, 60000);

  it('writes the same history rows as migrate(), inside a transaction it does not commit', async () => {
    await admin('postgres', `CREATE DATABASE ${viaDrizzle}`, `CREATE DATABASE ${viaReplay}`);
    const drizzlePool = testPool(viaDrizzle);
    await migrateSchema(drizzlePool);
    await drizzlePool.end();
    const pool = testPool(viaReplay, undefined, undefined, 1);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await replayMigrations(client, readMigrations());
      await client.query('ROLLBACK');
      const [gone] = await admin(viaReplay, "SELECT to_regnamespace('drizzle') AS n");
      expect(gone!.rows[0].n).toBeNull();
      await client.query('BEGIN');
      await replayMigrations(client, readMigrations());
      await client.query('COMMIT');
    } finally {
      client.release();
      await pool.end();
    }
    const rows = 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id';
    const [fromDrizzle] = await admin(viaDrizzle, rows);
    const [fromReplay] = await admin(viaReplay, rows);
    expect(fromReplay!.rows).toEqual(fromDrizzle!.rows);
    expect(fromReplay!.rows.length).toBe(readMigrations().length);
  });
});

describe('the compiled command', () => {
  const dist = join(import.meta.dirname, '../dist/provision/provisionMain.js');
  const passwords = ['pa%ss', '%41', '%zz', 'x%', 'a@b', 'a:b', 'a/b', 'a$$b', "it's", '%'];

  if (ADMIN_URL === undefined) {
    it('needs PORTAL_TEST_DATABASE_URL', () => {
      throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
    });
    return;
  }

  afterAll(async () => {
    await resetServer();
  }, 60000);

  function compiled(
    tenantPassword: string,
    ownerPassword: string,
    provisionerPassword = 'prov-pw',
    prospectPassword = 'prospect-pw',
    documentsReaderPassword = 'reader-pw',
    accountMakerPassword = 'account-maker-pw'
  ) {
    if (!existsSync(dist))
      throw new Error('run `pnpm run build` first: the compiled command is missing');
    const dir = mkdtempSync(join(tmpdir(), 'portal-provision-'));
    const env: Record<string, string> = {};
    for (const [name, content] of Object.entries({
      PORTAL_ADMIN_URL_FILE: testUrl('postgres'),
      PORTAL_TENANT_PASSWORD_FILE: tenantPassword,
      PORTAL_OWNER_PASSWORD_FILE: ownerPassword,
      PORTAL_PROVISIONER_PASSWORD_FILE: provisionerPassword,
      PORTAL_PROSPECT_PASSWORD_FILE: prospectPassword,
      PORTAL_CONTROLLER_PASSWORD_FILE: 'controller-pw',
      PORTAL_DOCUMENTS_READER_PASSWORD_FILE: documentsReaderPassword,
      PORTAL_ACCOUNT_MAKER_PASSWORD_FILE: accountMakerPassword,
      PORTAL_MIGRATOR_PASSWORD_FILE: MIGRATOR_PW,
    })) {
      env[name] = join(dir, name);
      writeFileSync(env[name], content);
    }
    try {
      return spawnSync(process.execPath, [dist], {
        env: {
          PATH: process.env['PATH'] ?? '',
          ...env,
          PORTAL_DATABASE_NAME: PROV_DB,
          PORTAL_TENANT_LOGIN: TENANT,
          PORTAL_OWNER_LOGIN: OWNER,
          PORTAL_PROVISIONER_LOGIN: PROVISIONER,
          PORTAL_PROSPECT_LOGIN: PROSPECT,
          PORTAL_CONTROLLER_LOGIN: CONTROLLER,
          PORTAL_DOCUMENTS_READER_LOGIN: DOCUMENTS_READER,
          PORTAL_PROVISIONING_API_LOGIN: PROVISIONING_API,
          PORTAL_ACCOUNT_MAKER_LOGIN: ACCOUNT_MAKER,
          PORTAL_MIGRATOR_LOGIN: MIGRATOR,
        },
        encoding: 'utf8',
      });
    } finally {
      rmSync(dir, { recursive: true });
    }
  }

  it.each(passwords)(
    'provisions with the password %j and the logins connect with it',
    async (password) => {
      await resetServer();
      const result = compiled(
        password,
        `${password}-owner`,
        'prov-pw',
        `${password}-prospect`,
        `${password}-reader`,
        `${password}-account-maker`
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('portal database provisioned');
      expect(result.stdout).not.toContain(password);
      await connectAs(TENANT, password);
      await connectAs(OWNER, `${password}-owner`);
      await connectAs(PROSPECT, `${password}-prospect`);
      await connectAs(DOCUMENTS_READER, `${password}-reader`);
      await connectAs(ACCOUNT_MAKER, `${password}-account-maker`);
    },
    60000
  );

  it('exits 1 and prints each difference on stderr when the server was tampered with', async () => {
    await resetServer();
    expect(compiled('first-tenant', 'first-owner').status).toBe(0);
    await admin(PROV_DB, 'GRANT TRUNCATE ON portal.tenant_register TO portal_tenant');
    const result = compiled('second-tenant', 'second-owner');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(
      'extra M06: TRUNCATE on table portal.tenant_register to portal_tenant'
    );
    expect(result.stderr).not.toContain('second-tenant');
    // Nothing was written: the old password still works.
    await connectAs(TENANT, 'first-tenant');
  }, 60000);
});
