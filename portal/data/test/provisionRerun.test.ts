import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readMigrations, type Migration } from '../provision/migrations.js';
import type { ProvisionOptions } from '../provision/provisionPortal.js';
import {
  PROSPECT,
  PROV_DB,
  PROVISIONER,
  CONTROLLER,
  DOCUMENTS_READER,
  PROVISIONING_API,
  ACCOUNT_MAKER,
  MIGRATOR,
  OWNER,
  TENANT,
  admin,
  resetServer,
  run,
  stateSnapshot,
} from './provisionSetup.js';

// A full run that stops part-way on a server provisioned before the prospect and
// provisioner principals existed must leave nothing a person has to undo: the
// next run, with no change and no hand step, completes it, and the server ends
// exactly as a run that never stopped leaves it.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];

/** Every principal the run may create, for the count of what the server holds. */
const PORTAL_ROLES = `SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'portal%'`;

/** What a server provisioned before the provisioner and prospect principals existed looks like. */
async function legacyServer(): Promise<void> {
  const older = await run({ migrations: readMigrations().slice(0, 4) });
  expect(older.err).toEqual([]);
  expect(older.code).toBe(0);
  await admin(PROV_DB, 'REVOKE USAGE ON SCHEMA portal FROM portal_prospect');
  await admin(PROV_DB, 'REVOKE USAGE ON SCHEMA portal FROM portal_provisioner');
  await admin(
    'postgres',
    `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${PROSPECT}`,
    `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${PROVISIONER}`,
    `DROP ROLE ${PROSPECT}`,
    'DROP ROLE portal_prospect',
    `DROP ROLE ${PROVISIONER}`,
    'DROP ROLE portal_provisioner'
  );
}

/**
 * The state lines a rebuilt server may differ in only by name: a login's stored
 * password verifier is made new by a creation, and a toast table is named by
 * the object id the server hands out.
 */
function withoutVerifiers(lines: string[]): string[] {
  const logins = [
    TENANT,
    OWNER,
    PROVISIONER,
    PROSPECT,
    CONTROLLER,
    DOCUMENTS_READER,
    PROVISIONING_API,
    ACCOUNT_MAKER,
    MIGRATOR,
  ];
  return lines
    .filter((line) => !logins.some((login) => line.startsWith(`${login} `)))
    .map((line) => line.replace(/pg_toast_\d+/g, 'pg_toast_N'))
    .sort();
}

async function portalRoles(): Promise<number> {
  const [rows] = await admin('postgres', PORTAL_ROLES);
  return rows!.rows[0].n as number;
}

/** A migration that fails after earlier ones in the same run were replayed. */
const FAILING: Migration = {
  tag: '9999_fails',
  hash: 'f00dfeed',
  folderMillis: 9_999_999_999_999,
  statements: ['SELECT 1 / 0'],
};

/** How the first run stops, each after the principals are created. */
const STOPS: { name: string; options: () => ProvisionOptions }[] = [
  {
    name: 'a probe that finds another database admitting a login (step 4)',
    options: () => ({ attempt: () => Promise.resolve('ok') }),
  },
  {
    name: 'a connection that dies part-way through the probes (step 4)',
    options: () => {
      let calls = 0;
      return {
        attempt: () => {
          calls += 1;
          if (calls > 2) return Promise.reject(new Error('connection lost'));
          return Promise.resolve('28000');
        },
      };
    },
  },
  {
    name: 'a migration that fails in the portal transaction (step 5)',
    options: () => ({ migrations: [...readMigrations(), FAILING] }),
  },
];

describe('a rerun after a first run that stopped part-way', () => {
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

  it.each(STOPS)(
    'completes with the manifest grants, once, after $name',
    async ({ options }) => {
      // The run that never stops, for what the end state must equal.
      await legacyServer();
      const whole = await run();
      expect(whole.err).toEqual([]);
      expect(whole.code).toBe(0);
      const expected = withoutVerifiers(await stateSnapshot());
      const rolesExpected = await portalRoles();
      await resetServer();

      // The same server, and a first run that stops after creating the principals.
      await legacyServer();
      const stopped = await run(options());
      expect(stopped.code).toBe(1);
      expect(await portalRoles()).toBe(rolesExpected);
      // What the stopped run created is not left bare: each principal holds its grants already.
      const [held] = await admin(
        PROV_DB,
        `SELECT has_database_privilege('${PROSPECT}', '${PROV_DB}', 'CONNECT') AS connect,
                has_schema_privilege('portal_prospect', 'portal', 'USAGE') AS prospect_usage,
                has_schema_privilege('portal_provisioner', 'portal', 'USAGE') AS provisioner_usage`
      );
      expect(held!.rows[0]).toEqual({
        connect: true,
        prospect_usage: true,
        provisioner_usage: true,
      });

      // The next run is the same command: it completes, with no person between.
      const again = await run();
      expect(again.err).toEqual([]);
      expect(again.code).toBe(0);
      expect(withoutVerifiers(await stateSnapshot())).toEqual(expected);
      expect(await portalRoles()).toBe(rolesExpected);

      // And a further run changes nothing but the passwords it rotates.
      const state = withoutVerifiers(await stateSnapshot());
      const third = await run();
      expect(third.err).toEqual([]);
      expect(third.code).toBe(0);
      expect(withoutVerifiers(await stateSnapshot())).toEqual(state);
    },
    120000
  );

  it('says which grants the run gave the principals it created', async () => {
    await legacyServer();
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      `granted what the manifest gives portal_provisioner, portal_prospect, ${PROVISIONER}, ${PROSPECT} on what exists`
    );
  }, 120000);
});
