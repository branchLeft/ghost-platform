import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProvision } from '../provision/provisionPortal.js';
import {
  CONTROLLER,
  DOCUMENTS_READER,
  MIGRATOR,
  OWNER,
  PROSPECT,
  PROV_DB,
  PROVISIONER,
  PROVISIONING_API,
  TENANT,
  admin,
  migratorUrl,
  resetServer,
  run,
  stateSnapshot,
  type Run,
} from './provisionSetup.js';

// The look login: the read-only login the host's database look connects as. The
// check allows it to be absent, or to hold any subset of its three grants. Any
// other attribute, membership or privilege it holds is refused, and nothing is written.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];
const LOOK = 'look';
const LOOK_PW = 'look-fixture-4e1d90';
const OTHER = 'look_other';

// The three grants the look login may hold, as the module gives them.
function lookGrants(role: string): readonly string[] {
  return [
    `GRANT CONNECT ON DATABASE ${PROV_DB} TO ${role}`,
    `GRANT USAGE ON SCHEMA drizzle TO ${role}`,
    `GRANT SELECT ON drizzle.__drizzle_migrations TO ${role}`,
  ];
}

// `--migrate-only` as the migrator alone, the same way the release runs it.
async function migrateOnly(): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const env = {
    PORTAL_MIGRATOR_URL_FILE: 'migrator-url',
    PORTAL_DATABASE_NAME: PROV_DB,
    PORTAL_TENANT_LOGIN: TENANT,
    PORTAL_OWNER_LOGIN: OWNER,
    PORTAL_PROVISIONER_LOGIN: PROVISIONER,
    PORTAL_PROSPECT_LOGIN: PROSPECT,
    PORTAL_CONTROLLER_LOGIN: CONTROLLER,
    PORTAL_DOCUMENTS_READER_LOGIN: DOCUMENTS_READER,
    PORTAL_PROVISIONING_API_LOGIN: PROVISIONING_API,
    PORTAL_MIGRATOR_LOGIN: MIGRATOR,
  };
  const code = await runProvision(
    env,
    ['--migrate-only'],
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    (path) => {
      if (path !== 'migrator-url') throw new Error(`read a file it should not: ${path}`);
      return migratorUrl();
    }
  );
  return { code, out, err };
}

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

  async function makeRole(role: string, grants: readonly string[] = []): Promise<void> {
    await admin(
      'postgres',
      `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${LOOK_PW}'`
    );
    for (const sql of grants) await admin(PROV_DB, sql);
  }

  // Removes everything a test gave a role, then the role itself.
  async function dropRole(role: string): Promise<void> {
    await admin(PROV_DB, `REVOKE ALL ON DATABASE ${PROV_DB} FROM ${role}`);
    await admin(PROV_DB, `REVOKE ALL ON SCHEMA drizzle FROM ${role}`);
    await admin(PROV_DB, `REVOKE ALL ON ALL TABLES IN SCHEMA drizzle FROM ${role}`);
    await admin(PROV_DB, `REVOKE ALL ON ALL TABLES IN SCHEMA portal FROM ${role}`);
    await admin(
      PROV_DB,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATOR} IN SCHEMA drizzle REVOKE ALL ON TABLES FROM ${role}`
    );
    await admin('postgres', `DROP ROLE ${role}`);
  }

  it('(a) passes when the look login is absent', async () => {
    const result = await run();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
  });

  it('(b) passes when it holds the three read-only grants', async () => {
    await makeRole(LOOK, lookGrants(LOOK));
    try {
      const result = await run();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
    } finally {
      await dropRole(LOOK);
    }
    const clean = await run();
    expect(clean.code).toBe(0);
  });

  it('(c) refuses one extra write grant, and writes nothing', async () => {
    await makeRole(LOOK, [
      ...lookGrants(LOOK),
      `GRANT INSERT ON drizzle.__drizzle_migrations TO ${LOOK}`,
    ]);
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
      await dropRole(LOOK);
    }
  });

  it('(d) refuses a grant on a table outside the set, and writes nothing', async () => {
    await makeRole(LOOK, [...lookGrants(LOOK), `GRANT SELECT ON portal.approval TO ${LOOK}`]);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/extra M06: SELECT on table portal\.approval to look/);
      expect(after).toEqual(before);
    } finally {
      await dropRole(LOOK);
    }
  });

  it('(e) passes when it exists with none of the three grants, on both runs', async () => {
    await makeRole(LOOK);
    try {
      const full = await run();
      expect(full.err).toEqual([]);
      expect(full.code).toBe(0);
      const migrate = await migrateOnly();
      expect(migrate.err).toEqual([]);
      expect(migrate.code).toBe(0);
    } finally {
      await dropRole(LOOK);
    }
  });

  it('(f) refuses membership of another role, and writes nothing', async () => {
    await makeRole(LOOK, lookGrants(LOOK));
    await admin('postgres', `GRANT pg_read_all_data TO ${LOOK}`);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/look is a member of pg_read_all_data/);
      expect(after).toEqual(before);
    } finally {
      await dropRole(LOOK);
    }
  });

  it('(g) refuses CREATEROLE, and writes nothing', async () => {
    await makeRole(LOOK, lookGrants(LOOK));
    await admin('postgres', `ALTER ROLE ${LOOK} CREATEROLE`);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/role look: superuser=false .*createrole=true/);
      expect(after).toEqual(before);
    } finally {
      await dropRole(LOOK);
    }
  });

  it('(h) refuses a different unknown login with the same three grants, and writes nothing', async () => {
    await makeRole(OTHER, lookGrants(OTHER));
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/to look_other/);
      expect(after).toEqual(before);
    } finally {
      await dropRole(OTHER);
    }
  });

  it('(i) refuses a default privilege granted to look, and writes nothing', async () => {
    await makeRole(LOOK, lookGrants(LOOK));
    await admin(
      PROV_DB,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATOR} IN SCHEMA drizzle GRANT SELECT ON TABLES TO ${LOOK}`
    );
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/default privileges of .*look/);
      expect(after).toEqual(before);
    } finally {
      await dropRole(LOOK);
    }
  });
});
