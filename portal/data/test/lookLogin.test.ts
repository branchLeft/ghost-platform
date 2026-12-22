import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROV_DB, admin, resetServer, run, stateSnapshot } from './provisionSetup.js';

// The look login: the read-only login the host's database look connects as. The
// check accepts it when it is absent, and when it holds exactly the three grants
// the module gives it. Anything more it holds is refused, and nothing is written.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];
const LOOK = 'look';
const LOOK_PW = 'look-secret-4e1d90';
const GRANTS: readonly string[] = [
  `GRANT CONNECT ON DATABASE ${PROV_DB} TO ${LOOK}`,
  `GRANT USAGE ON SCHEMA drizzle TO ${LOOK}`,
  `GRANT SELECT ON drizzle.__drizzle_migrations TO ${LOOK}`,
];

describe('the look login', () => {
  if (ADMIN_URL === undefined) {
    it('needs PORTAL_TEST_DATABASE_URL', () => {
      throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
    });
    return;
  }

  beforeAll(async () => {
    await resetServer();
    const first = await run();
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
  }, 120000);

  afterAll(async () => {
    await resetServer();
  }, 60000);

  async function makeLook(extra: readonly string[] = []): Promise<void> {
    await admin(
      'postgres',
      `CREATE ROLE ${LOOK} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${LOOK_PW}'`
    );
    for (const sql of [...GRANTS, ...extra]) await admin(PROV_DB, sql);
  }

  async function dropLook(): Promise<void> {
    await admin(PROV_DB, `REVOKE ALL ON DATABASE ${PROV_DB} FROM ${LOOK}`);
    await admin(PROV_DB, `REVOKE ALL ON SCHEMA drizzle FROM ${LOOK}`);
    await admin(PROV_DB, `REVOKE ALL ON ALL TABLES IN SCHEMA drizzle FROM ${LOOK}`);
    await admin(PROV_DB, `REVOKE ALL ON portal.approval FROM ${LOOK}`);
    await admin('postgres', `DROP ROLE ${LOOK}`);
  }

  it('(a) passes when the look login is absent', async () => {
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
  });

  it('(b) passes when it holds exactly the three read-only grants', async () => {
    await makeLook();
    try {
      const result = await run();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
    } finally {
      await dropLook();
    }
    const clean = await run();
    expect(clean.code).toBe(0);
  });

  it('(c) refuses it when it holds one extra write grant, and writes nothing', async () => {
    await makeLook([`GRANT INSERT ON drizzle.__drizzle_migrations TO ${LOOK}`]);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(
        /extra M06: INSERT on table drizzle\.__drizzle_migrations to look/
      );
      expect(after).toEqual(before);
    } finally {
      await dropLook();
    }
  });

  it('(d) refuses it when it holds a grant on a table outside the set, and writes nothing', async () => {
    await makeLook([`GRANT SELECT ON portal.approval TO ${LOOK}`]);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/extra M06: SELECT on table portal\.approval to look/);
      expect(after).toEqual(before);
    } finally {
      await dropLook();
    }
  });
});
