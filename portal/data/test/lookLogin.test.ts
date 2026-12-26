import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProvision } from '../provision/provisionPortal.js';
import { testPool } from './helpers.js';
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
// check allows it to be absent, or to hold any subset of its five grants: the
// three of the migration record (`lookGrants`) and the two that let it read how
// many sign-ups wait (`monitorGrants`). Any other attribute, membership or
// privilege it holds is refused, and nothing is written.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];
const LOOK = 'look';
const LOOK_PW = 'look-fixture-4e1d90';
const OTHER = 'look_other';

// The three grants the look login may hold on the migration record, as the module gives them.
function lookGrants(role: string): readonly string[] {
  return [
    `GRANT CONNECT ON DATABASE ${PROV_DB} TO ${role}`,
    `GRANT USAGE ON SCHEMA drizzle TO ${role}`,
    `GRANT SELECT ON drizzle.__drizzle_migrations TO ${role}`,
  ];
}

// The two grants the monitoring reads the number of waiting sign-ups with.
function monitorGrants(role: string): readonly string[] {
  return [
    `GRANT USAGE ON SCHEMA portal TO ${role}`,
    `GRANT EXECUTE ON FUNCTION portal.signups_waiting() TO ${role}`,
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
    await admin(PROV_DB, `REVOKE ALL ON SCHEMA portal FROM ${role}`);
    await admin(PROV_DB, `REVOKE ALL ON FUNCTION portal.signups_waiting() FROM ${role}`);
    await admin(PROV_DB, `REVOKE ALL ON FUNCTION portal.expire_signups(uuid[]) FROM ${role}`);
    // A test may have granted the number function to everyone; the desired state holds no such grant.
    await admin(PROV_DB, 'REVOKE ALL ON FUNCTION portal.signups_waiting() FROM PUBLIC');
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

  it('(e) passes when it exists with none of the grants, on both runs', async () => {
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

  it('(j) passes with each monitoring grant alone and with both, and the next run changes nothing', async () => {
    const cases: [string, readonly string[]][] = [
      ['the schema alone', [`GRANT USAGE ON SCHEMA portal TO ${LOOK}`]],
      ['the function alone', [`GRANT EXECUTE ON FUNCTION portal.signups_waiting() TO ${LOOK}`]],
      ['both', monitorGrants(LOOK)],
    ];
    for (const [label, grants] of cases) {
      await makeRole(LOOK, grants);
      try {
        const first = await run();
        expect(first.err, label).toEqual([]);
        expect(first.code, label).toBe(0);
        const before = await stateSnapshot();
        const second = await run();
        expect(second.code, label).toBe(0);
        // Every run sets each principal's password again, with a new salt, so the verifiers are masked:
        // what must not change is every role, grant and object the snapshot holds.
        expect(withoutVerifiers(await stateSnapshot()), label).toEqual(withoutVerifiers(before));
        // The command a release runs, as the migrator alone.
        const migrate = await migrateOnly();
        expect(migrate.err, label).toEqual([]);
        expect(migrate.code, label).toBe(0);
      } finally {
        await dropRole(LOOK);
      }
    }
  });

  it('(k) with both monitoring grants, reads the number and nothing else', async () => {
    await makeRole(LOOK, [...lookGrants(LOOK), ...monitorGrants(LOOK)]);
    try {
      expect(await asLook('SELECT portal.signups_waiting() AS n')).toEqual({ rows: [{ n: '0' }] });
      for (const sql of [
        'SELECT count(*) FROM portal.tenant_register',
        'SELECT count(*) FROM portal.account',
        'SELECT count(*) FROM portal.approval',
      ]) {
        expect((await asLook(sql)).error, sql).toMatch(/permission denied for table/);
      }
      for (const sql of [
        "SELECT portal.accept_signup('look-subject', 'look-name')",
        "SELECT * FROM portal.expire_signups('{}'::uuid[])",
      ]) {
        expect((await asLook(sql)).error, sql).toMatch(/permission denied for function/);
      }
    } finally {
      await dropRole(LOOK);
    }
  });

  // Each refusal names the line the check prints and leaves the server as it was.
  async function refusedWith(grants: readonly string[], pattern: RegExp): Promise<void> {
    await makeRole(LOOK, grants);
    try {
      const before = await stateSnapshot();
      const result = await run();
      const after = await stateSnapshot();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(pattern);
      expect(after).toEqual(before);
    } finally {
      await dropRole(LOOK);
    }
  }

  it('(l) refuses EXECUTE on the expiry function given to look, and writes nothing', async () => {
    await refusedWith(
      [
        ...lookGrants(LOOK),
        ...monitorGrants(LOOK),
        `GRANT EXECUTE ON FUNCTION portal.expire_signups(uuid[]) TO ${LOOK}`,
      ],
      /extra M09: EXECUTE on function portal\.expire_signups\(pg_catalog\.uuid\[\]\) to look/
    );
  });

  it('(m) refuses SELECT on the register given to look, and writes nothing', async () => {
    await refusedWith(
      [
        ...lookGrants(LOOK),
        ...monitorGrants(LOOK),
        `GRANT SELECT ON portal.tenant_register TO ${LOOK}`,
      ],
      /extra M06: SELECT on table portal\.tenant_register to look/
    );
  });

  it('(n) refuses the number function granted to PUBLIC, and writes nothing', async () => {
    await refusedWith(
      [
        ...lookGrants(LOOK),
        ...monitorGrants(LOOK),
        'GRANT EXECUTE ON FUNCTION portal.signups_waiting() TO PUBLIC',
      ],
      /extra M09: EXECUTE on function portal\.signups_waiting\(\)/
    );
  });

  it('(o) refuses the number function granted to look WITH GRANT OPTION, and writes nothing', async () => {
    await refusedWith(
      [
        ...lookGrants(LOOK),
        `GRANT EXECUTE ON FUNCTION portal.signups_waiting() TO ${LOOK} WITH GRANT OPTION`,
      ],
      /extra M09: EXECUTE WITH GRANT OPTION on function portal\.signups_waiting\(\) to look/
    );
  });
});

// The snapshot's password verifiers, with their random salts, masked.
function withoutVerifiers(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/SCRAM-SHA-256\$\S+/, 'SCRAM-SHA-256 (masked)'));
}

// Runs one statement as the look login, through a superuser's connection that takes its role.
async function asLook(sql: string): Promise<{ rows?: unknown[]; error?: string }> {
  const pool = testPool(PROV_DB, undefined, undefined, 1);
  const client = await pool.connect();
  try {
    await client.query(`SET ROLE ${LOOK}`);
    try {
      return { rows: (await client.query(sql)).rows };
    } catch (e) {
      return { error: (e as Error).message };
    }
  } finally {
    client.release();
    await pool.end();
  }
}
