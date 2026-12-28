import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readMigrations } from '../provision/migrations.js';
import {
  ADD_PRINCIPALS,
  addMissingPrincipals,
  connectionOptions,
  loadConfig,
  runProvision,
} from '../provision/provisionPortal.js';
import { testUrl } from './helpers.js';
import {
  MIGRATOR,
  MIGRATOR_PW,
  OWNER,
  PROSPECT,
  CONTROLLER,
  DOCUMENTS_READER,
  PROVISIONING_API,
  ACCOUNT_MAKER,
  PROV_DB,
  PROVISIONER,
  TENANT,
  TENANT_PW,
  admin,
  migratorUrl,
  provConfig,
  resetServer,
  run,
  stateSnapshot,
  type Run,
} from './provisionSetup.js';

// `--add-principals`: the administrator creates the principals the image's
// manifest names and the server lacks, they are given what the manifest gives
// them on what already exists, and the pending migrations are applied. It reads
// the administrator URL and the migrator URL and no password file; a login that
// exists keeps its password and one it creates gets a password no one holds.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];
const ENV = {
  PORTAL_ADMIN_URL_FILE: 'admin',
  PORTAL_MIGRATOR_URL_FILE: 'migrator-url',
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
};

/** Every file the command opened: the two it is named, and no password file. */
const opened: string[] = [];

/** The flag run with the administrator URL and the migrator URL alone. */
async function addPrincipals(
  env: Record<string, string> = ENV,
  argv: readonly string[] = [ADD_PRINCIPALS],
  files: Record<string, string> = {}
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runProvision(
    env,
    argv,
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    (path) => {
      opened.push(path);
      if (path === 'admin') return testUrl('postgres');
      if (path === 'migrator-url') return migratorUrl();
      if (path in files) return files[path]!;
      throw new Error(`read a file it should not: ${path}`);
    }
  );
  return { code, out, err };
}

/** Every portal role's identity and stored password verifier: a rotation or a creation changes a row. */
async function logins(): Promise<string[]> {
  const [result] = await admin(
    'postgres',
    `SELECT rolname || ' ' || oid || ' ' || coalesce(rolpassword, '-') AS line
       FROM pg_authid WHERE rolname LIKE 'portal%' ORDER BY rolname`
  );
  return result!.rows.map((row: { line: string }) => row.line);
}

async function connectAs(login: string, password: string): Promise<void> {
  const client = new pg.Client(connectionOptions(testUrl(PROV_DB, login), password));
  client.on('error', () => undefined);
  try {
    await client.connect();
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function exists(...roles: string[]): Promise<number> {
  const [rows] = await admin(
    'postgres',
    `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY(ARRAY[${roles
      .map((r) => `'${r}'`)
      .join(', ')}])`
  );
  return rows!.rows[0].n as number;
}

/** What a server provisioned before the provisioner and prospect principals existed looks like. */
async function dropProvisionerAndProspect(): Promise<void> {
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

describe('--add-principals without a server', () => {
  it('reads the administrator URL and the migrator URL and no password file', () => {
    const config = loadConfig(
      ENV,
      [],
      (path) => (path === 'admin' ? testUrl('postgres') : migratorUrl()),
      false,
      true
    );
    expect(config.adminUrl).toBe(testUrl('postgres'));
    expect(config.migratorPassword).toBe(MIGRATOR_PW);
    expect(config.tenantPassword).toBe('');
    expect(config.ownerPassword).toBe('');
    expect(config.provisionerPassword).toBe('');
    expect(config.prospectPassword).toBe('');
    expect(config.controllerPassword).toBe('');
    expect(config.documentsReaderPassword).toBe('');
    expect(config.accountMakerPassword).toBe('');
  });

  it('reads a password file for the provisioner, prospect, documents reader and account maker logins when one is named, and no other', () => {
    const files: Record<string, string> = {
      admin: testUrl('postgres'),
      'migrator-url': migratorUrl(),
      'provisioner-pw': 'provisioner-secret-7d3f9a1b5c2e\n',
      'prospect-pw': 'prospect-secret-4b8e2d6f0a13',
      'reader-pw': 'reader-secret-8c1f5a3e7b92',
      'account-maker-pw': 'account-maker-secret-3e7a0c9d51b4',
    };
    const asked: string[] = [];
    const config = loadConfig(
      {
        ...ENV,
        PORTAL_PROVISIONER_PASSWORD_FILE: 'provisioner-pw',
        PORTAL_PROSPECT_PASSWORD_FILE: 'prospect-pw',
        PORTAL_DOCUMENTS_READER_PASSWORD_FILE: 'reader-pw',
        PORTAL_ACCOUNT_MAKER_PASSWORD_FILE: 'account-maker-pw',
        PORTAL_TENANT_PASSWORD_FILE: 'tenant-pw',
      },
      [],
      (path) => {
        asked.push(path);
        return files[path] ?? '';
      },
      false,
      true
    );
    expect(config.provisionerPassword).toBe('provisioner-secret-7d3f9a1b5c2e');
    expect(config.prospectPassword).toBe('prospect-secret-4b8e2d6f0a13');
    expect(config.documentsReaderPassword).toBe('reader-secret-8c1f5a3e7b92');
    expect(config.accountMakerPassword).toBe('account-maker-secret-3e7a0c9d51b4');
    expect(config.tenantPassword).toBe('');
    expect(asked).not.toContain('tenant-pw');
    // A named file that is empty is refused, naming the variable and not the content.
    expect(() =>
      loadConfig(
        { ...ENV, PORTAL_PROSPECT_PASSWORD_FILE: 'empty' },
        [],
        (path) =>
          path === 'admin' ? testUrl('postgres') : path === 'empty' ? '\n' : migratorUrl(),
        false,
        true
      )
    ).toThrow(/PORTAL_PROSPECT_PASSWORD_FILE: the file at empty is empty/);
  });

  it('refuses a missing file name, naming the variable', async () => {
    for (const name of ['PORTAL_ADMIN_URL_FILE', 'PORTAL_MIGRATOR_URL_FILE']) {
      const env: Record<string, string> = { ...ENV };
      delete env[name];
      const result = await addPrincipals(env);
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toContain(`${name} must name a file`);
    }
  });

  it('refuses a migrator URL that names another login, or carries no password', () => {
    const read = (url: string) => (path: string) => (path === 'admin' ? testUrl('postgres') : url);
    expect(() => loadConfig(ENV, [], read(migratorUrl(OWNER, 'x')), false, true)).toThrow(
      /must name the migrator login/
    );
    const bare = new URL(migratorUrl());
    bare.password = '';
    expect(() => loadConfig(ENV, [], read(bare.toString()), false, true)).toThrow(
      /carries no password/
    );
  });

  it('takes no argument but its own flag, and no password variable', async () => {
    const result = await addPrincipals(ENV, ['--password=hunter2']);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(
      /takes no arguments but --migrate-only and --add-principals/
    );
    const named = await addPrincipals({ ...ENV, PORTAL_TENANT_PASSWORD: 'x' });
    expect(named.code).toBe(1);
    expect(named.err.join('\n')).toContain('PORTAL_TENANT_PASSWORD is not read');
  });
});

describe('--add-principals on a real server', () => {
  if (ADMIN_URL === undefined) {
    it('needs PORTAL_TEST_DATABASE_URL', () => {
      throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
    });
    return;
  }

  beforeEach(async () => {
    opened.length = 0;
    await resetServer();
  }, 60000);

  afterAll(async () => {
    await resetServer();
  }, 60000);

  async function provisionedBeforeNewPrincipals(): Promise<void> {
    const older = await run({ migrations: readMigrations().slice(0, 4) });
    expect(older.err).toEqual([]);
    expect(older.code).toBe(0);
    await dropProvisionerAndProspect();
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(0);
  }

  const config = () => ({
    ...provConfig(),
    migratorUrl: migratorUrl(),
    tenantPassword: '',
    ownerPassword: '',
    provisionerPassword: '',
    prospectPassword: '',
    controllerPassword: '',
    documentsReaderPassword: '',
    accountMakerPassword: '',
  });

  async function migrateOnly(): Promise<number> {
    return runProvision(
      { ...ENV },
      ['--migrate-only'],
      { out: () => undefined, err: () => undefined },
      () => migratorUrl()
    );
  }

  it('creates the absent principals, applies the migrations, and rotates no password it holds', async () => {
    await provisionedBeforeNewPrincipals();
    const before = (await logins()).filter((line) => !/prospect|provisioner/.test(line));
    const result = await addPrincipals();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([
        'pre-check passed: no difference from the manifest but the absent principals',
        `created portal_provisioner, portal_prospect, ${PROVISIONER}, ${PROSPECT}`,
        `${PROVISIONER} created with a password no one holds`,
        `${PROSPECT} created with a password no one holds`,
        'granted what the manifest gives the created principals on what exists',
        'applied migration 0004_moderation_setting',
        'post-check passed: the server matches the manifest',
        'portal principals complete',
      ])
    );
    // No file was opened but the two named, and a login that existed is byte for byte as it was.
    expect([...new Set(opened)].sort()).toEqual(['admin', 'migrator-url']);
    expect((await logins()).filter((line) => !/prospect|provisioner/.test(line))).toEqual(before);
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(4);
    // The logins made hold a stored verifier and no one holds its password.
    const [created] = await admin(
      'postgres',
      `SELECT rolname, rolpassword LIKE 'SCRAM-SHA-256$%' AS scram, rolcanlogin
         FROM pg_authid WHERE rolname IN ('${PROSPECT}', '${PROVISIONER}') ORDER BY 1`
    );
    expect(created!.rows).toEqual([
      { rolname: PROSPECT, scram: true, rolcanlogin: true },
      { rolname: PROVISIONER, scram: true, rolcanlogin: true },
    ]);
    await connectAs(TENANT, TENANT_PW);
    await expect(connectAs(PROSPECT, 'prospect-secret-c41a7d')).rejects.toThrow();
    // The routine path now runs on its own and finds nothing to do.
    const again = await runProvision(
      { ...ENV },
      ['--migrate-only'],
      { out: () => undefined, err: () => undefined },
      () => migratorUrl()
    );
    expect(again).toBe(0);
  });

  it('creates a login with the password it is given, and leaves one that exists as it is', async () => {
    await provisionedBeforeNewPrincipals();
    const env = {
      ...ENV,
      PORTAL_PROVISIONER_PASSWORD_FILE: 'provisioner-pw',
      PORTAL_PROSPECT_PASSWORD_FILE: 'prospect-pw',
    };
    const files = {
      'provisioner-pw': 'given-provisioner-9f2c7a41d83b\n',
      'prospect-pw': 'given-prospect-5a0e6c1b7d94\n',
    };
    const result = await addPrincipals(env, [ADD_PRINCIPALS], files);
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([
        `${PROVISIONER} created with the password it was given`,
        `${PROSPECT} created with the password it was given`,
      ])
    );
    // The given passwords are the logins' passwords, and nowhere in the output.
    await connectAs(PROVISIONER, 'given-provisioner-9f2c7a41d83b');
    await connectAs(PROSPECT, 'given-prospect-5a0e6c1b7d94');
    expect([...result.out, ...result.err].join('\n')).not.toContain('9f2c7a41d83b');
    // Run again with other passwords named: every login exists, and none is touched.
    const before = await logins();
    const second = await addPrincipals(env, [ADD_PRINCIPALS], {
      'provisioner-pw': 'other-provisioner-1c4d8e2a6f05',
      'prospect-pw': 'other-prospect-3b7a9d5e0c18',
    });
    expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
    expect(await logins()).toEqual(before);
    await expect(connectAs(PROVISIONER, 'other-provisioner-1c4d8e2a6f05')).rejects.toThrow();
  });

  it('gives a password only to the login it creates when another exists', async () => {
    await provisionedBeforeNewPrincipals();
    // Both are made, then the provisioner alone is dropped again: the prospect login exists, with a
    // password no file here knows, and only the provisioner is absent.
    await expect(
      addMissingPrincipals(config(), () => undefined, { attempt: async () => 'ok' })
    ).rejects.toThrow(/already done by this run/);
    await admin(PROV_DB, 'DROP OWNED BY portal_provisioner');
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${PROVISIONER}`,
      `DROP ROLE ${PROVISIONER}`,
      'DROP ROLE portal_provisioner'
    );
    const before = (await logins()).filter((line) => line.startsWith(PROSPECT));
    const result = await addPrincipals(
      {
        ...ENV,
        PORTAL_PROVISIONER_PASSWORD_FILE: 'provisioner-pw',
        PORTAL_PROSPECT_PASSWORD_FILE: 'prospect-pw',
      },
      [ADD_PRINCIPALS],
      {
        'provisioner-pw': 'given-provisioner-9f2c7a41d83b',
        'prospect-pw': 'given-prospect-5a0e6c1b7d94',
      }
    );
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`${PROVISIONER} created with the password it was given`);
    expect(result.out.join('\n')).not.toContain(`${PROSPECT} created`);
    expect((await logins()).filter((line) => line.startsWith(PROSPECT))).toEqual(before);
    await connectAs(PROVISIONER, 'given-provisioner-9f2c7a41d83b');
    await expect(connectAs(PROSPECT, 'given-prospect-5a0e6c1b7d94')).rejects.toThrow();
  });

  it('is a no-op the second time: it reads and writes nothing', async () => {
    await provisionedBeforeNewPrincipals();
    expect((await addPrincipals()).code).toBe(0);
    const verifiers = await logins();
    const state = await stateSnapshot();
    const second = await addPrincipals();
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
    expect(await logins()).toEqual(verifiers);
    expect(await stateSnapshot()).toEqual(state);
  });

  it('creates the controller principal on a server provisioned before it existed, then grants it what the migrations name', async () => {
    const older = await run({ migrations: readMigrations().slice(0, 4) });
    expect(older.err).toEqual([]);
    expect(older.code).toBe(0);
    // The server as it was before the controller: no role, no login, nothing granted to it.
    await admin(PROV_DB, 'DROP OWNED BY portal_controller');
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${CONTROLLER}`,
      `DROP ROLE ${CONTROLLER}`,
      'DROP ROLE portal_controller'
    );
    expect(await exists('portal_controller', CONTROLLER)).toBe(0);
    const result = await addPrincipals();
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([
        `created portal_controller, ${CONTROLLER}`,
        `${CONTROLLER} created with a password no one holds`,
        'post-check passed: the server matches the manifest',
        'portal principals complete',
      ])
    );
    expect(await exists('portal_controller', CONTROLLER)).toBe(2);
    // The migrations ran after the role existed, so its policies and column grants are in place.
    const [held] = await admin(
      PROV_DB,
      `SELECT has_column_privilege('portal_controller', 'portal.tenant_register', 'app_host_port', 'SELECT') AS plan,
              has_column_privilege('portal_controller', 'portal.tenant_register', 'zitadel_org_id', 'SELECT') AS org,
              has_table_privilege('portal_controller', 'portal.approval', 'SELECT') AS approvals,
              has_table_privilege('portal_controller', 'portal.approval', 'UPDATE') AS update`
    );
    expect(held!.rows[0]).toEqual({ plan: true, org: false, approvals: true, update: false });
    const [policies] = await admin(
      PROV_DB,
      "SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'controller_read'"
    );
    // The approvals of a move (migration 0032) carry one too.
    expect(policies!.rows[0].n).toBe(4);
    // A second run finds nothing to do.
    const second = await addPrincipals();
    expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
  });

  it('creates the documents reader on a server provisioned before it existed, with the password it is given, then grants it what the migrations name', async () => {
    const older = await run({ migrations: readMigrations().slice(0, 4) });
    expect(older.err).toEqual([]);
    expect(older.code).toBe(0);
    // The server as it was before the documents reader: no role, no login, nothing granted to it.
    await admin(PROV_DB, 'DROP OWNED BY portal_documents_reader');
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${DOCUMENTS_READER}`,
      `DROP ROLE ${DOCUMENTS_READER}`,
      'DROP ROLE portal_documents_reader'
    );
    expect(await exists('portal_documents_reader', DOCUMENTS_READER)).toBe(0);
    const given = 'given-reader-6e2b9d0f4a71';
    const result = await addPrincipals(
      { ...ENV, PORTAL_DOCUMENTS_READER_PASSWORD_FILE: 'reader-pw' },
      [ADD_PRINCIPALS],
      { 'reader-pw': `${given}\n` }
    );
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([
        `created portal_documents_reader, ${DOCUMENTS_READER}`,
        `${DOCUMENTS_READER} created with the password it was given`,
        'applied migration 0026_documents_reader_policy',
        'applied migration 0027_demo_end_request',
        'post-check passed: the server matches the manifest',
        'portal principals complete',
      ])
    );
    expect([...result.out, ...result.err].join('\n')).not.toContain(given);
    expect(await exists('portal_documents_reader', DOCUMENTS_READER)).toBe(2);
    await connectAs(DOCUMENTS_READER, given);
    // The migration ran after the role existed, so its policy and column grants are in place.
    const [held] = await admin(
      PROV_DB,
      `SELECT has_table_privilege('portal_documents_reader', 'portal.document_version', 'SELECT') AS versions,
              has_column_privilege('portal_documents_reader', 'portal.document_acceptance', 'version', 'SELECT') AS accepted,
              has_column_privilege('portal_documents_reader', 'portal.document_acceptance', 'accepted_by', 'SELECT') AS who,
              has_table_privilege('portal_documents_reader', 'portal.document_version', 'INSERT') AS publish`
    );
    expect(held!.rows[0]).toEqual({ versions: true, accepted: true, who: false, publish: false });
    const [policies] = await admin(
      PROV_DB,
      "SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'documents_reader_read'"
    );
    expect(policies!.rows[0].n).toBe(1);
    // A second run finds nothing to do.
    const second = await addPrincipals();
    expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
  });

  it('creates the account maker on a server provisioned before migration 0034, with the password it is given, then grants it what the migration names', async () => {
    const older = await run({
      migrations: readMigrations().filter((m) => m.tag < '0034_account_request'),
    });
    expect(older.err).toEqual([]);
    expect(older.code).toBe(0);
    // The server as it was before the account maker: no role, no login, nothing granted to it.
    await admin(PROV_DB, 'DROP OWNED BY portal_account_maker');
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${ACCOUNT_MAKER}`,
      `DROP ROLE ${ACCOUNT_MAKER}`,
      'DROP ROLE portal_account_maker'
    );
    expect(await exists('portal_account_maker', ACCOUNT_MAKER)).toBe(0);
    const given = 'given-account-maker-4d7c1e9b20f3';
    const result = await addPrincipals(
      { ...ENV, PORTAL_ACCOUNT_MAKER_PASSWORD_FILE: 'account-maker-pw' },
      [ADD_PRINCIPALS],
      { 'account-maker-pw': `${given}\n` }
    );
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([
        `created portal_account_maker, ${ACCOUNT_MAKER}`,
        `${ACCOUNT_MAKER} created with the password it was given`,
        'applied migration 0034_account_request',
        'post-check passed: the server matches the manifest',
        'portal principals complete',
      ])
    );
    expect([...result.out, ...result.err].join('\n')).not.toContain(given);
    expect(await exists('portal_account_maker', ACCOUNT_MAKER)).toBe(2);
    await connectAs(ACCOUNT_MAKER, given);
    // The migration ran after the role existed, so its grants on the requests are in place.
    const [held] = await admin(
      PROV_DB,
      `SELECT has_table_privilege('portal_account_maker', 'portal.account_request', 'SELECT') AS reads,
              has_table_privilege('portal_account_maker', 'portal.account_request', 'DELETE') AS deletes,
              has_table_privilege('portal_account_maker', 'portal.account_request', 'INSERT') AS writes`
    );
    expect(held!.rows[0]).toEqual({ reads: true, deletes: true, writes: false });
    // A second run finds nothing to do.
    const second = await addPrincipals();
    expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
  });

  it('is a no-op on a server that lacks nothing, even one with migrations pending', async () => {
    const older = await run({ migrations: readMigrations().slice(0, 4) });
    expect(older.code).toBe(0);
    const verifiers = await logins();
    const state = await stateSnapshot();
    const result = await addPrincipals();
    expect(result.out).toEqual(['no principal is absent', 'portal principals complete']);
    expect(await logins()).toEqual(verifiers);
    expect(await stateSnapshot()).toEqual(state);
  });

  it('refuses a database that is not provisioned, creating nothing', async () => {
    const result = await addPrincipals();
    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      `provision failed: add-principals refused: database ${PROV_DB} is absent, not provisioned; --add-principals creates no database, run the full provision first`,
    ]);
    expect(await exists('portal_tenant', TENANT, MIGRATOR)).toBe(0);
  });

  it('refuses a server whose migrator is absent: its password is the one the run is given', async () => {
    await provisionedBeforeNewPrincipals();
    // A migrator that is gone: the database is handed back to the administrator first.
    await admin('postgres', `ALTER DATABASE ${PROV_DB} OWNER TO postgres`);
    await admin(PROV_DB, `REASSIGN OWNED BY ${MIGRATOR} TO postgres`);
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${MIGRATOR}`,
      `DROP ROLE ${MIGRATOR}`
    );
    const result = await addPrincipals();
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain(`${MIGRATOR} is absent`);
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(0);
  });

  it('refuses a difference from the manifest beyond the absent principals, creating nothing', async () => {
    await provisionedBeforeNewPrincipals();
    await admin(PROV_DB, 'CREATE TABLE portal.rogue_table (id integer)');
    await admin(PROV_DB, 'ALTER TABLE portal.rogue_table OWNER TO ' + MIGRATOR);
    const before = await logins();
    const result = await addPrincipals();
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(/refused: \d+ difference\(s\) from the manifest/);
    expect(result.err.join('\n')).toContain('portal.rogue_table');
    expect(await logins()).toEqual(before);
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(0);
  });

  it('leaves no created principal without its grants when a migration is refused', async () => {
    await provisionedBeforeNewPrincipals();
    const all = readMigrations();
    const rogue = {
      ...all[4]!,
      statements: [...all[4]!.statements, 'CREATE TABLE portal.rogue (id integer)'],
    };
    await expect(
      addMissingPrincipals(
        {
          ...provConfig(),
          migratorUrl: migratorUrl(),
          tenantPassword: '',
          ownerPassword: '',
          provisionerPassword: '',
          prospectPassword: '',
          controllerPassword: '',
          documentsReaderPassword: '',
          accountMakerPassword: '',
        },
        () => undefined,
        { migrations: [...all.slice(0, 4), rogue] }
      )
    ).rejects.toThrow(/refused/);
    // The migration was rolled back; the principals and what the manifest gives them stayed,
    // committed with them in the one transaction that made them.
    const [tables] = await admin(PROV_DB, "SELECT to_regclass('portal.rogue') AS r");
    expect(tables!.rows[0]).toEqual({ r: null });
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(4);
    // So the next run (the shipped migrations) finds none absent, and the routine path is clean.
    const next = await addPrincipals();
    expect(next.out).toEqual(['no principal is absent', 'portal principals complete']);
    const migrate = await runProvision(
      { ...ENV },
      ['--migrate-only'],
      { out: () => undefined, err: () => undefined },
      () => migratorUrl()
    );
    expect(migrate).toBe(0);
  });

  it('leaves the manifest whole when it fails after the roles are committed', async () => {
    await provisionedBeforeNewPrincipals();
    // The other-database probe is the step after the commit: a login that gets in refuses the run.
    await expect(
      addMissingPrincipals(config(), () => undefined, { attempt: async () => 'ok' })
    ).rejects.toThrow(/already done by this run: created portal_provisioner, portal_prospect/);
    expect(await exists('portal_prospect', PROSPECT, 'portal_provisioner', PROVISIONER)).toBe(4);
    // What the run committed is the manifest's: the routine path, which creates nothing, accepts it.
    expect(await migrateOnly()).toBe(0);
    const next = await addPrincipals();
    expect(next.err).toEqual([]);
    expect(next.out).toEqual(['no principal is absent', 'portal principals complete']);
  });

  it('repairs roles an earlier run left without their grants, and a further run is a no-op', async () => {
    await provisionedBeforeNewPrincipals();
    // Only the roles are made (no migration is applied yet, so no policy names them) ...
    await expect(
      addMissingPrincipals(config(), () => undefined, { attempt: async () => 'ok' })
    ).rejects.toThrow(/already done by this run/);
    // ... and stripped of what the run gave them: the state an earlier build left, which committed
    // the roles in one transaction and the grants in another.
    await admin(PROV_DB, 'DROP OWNED BY portal_prospect, portal_provisioner');
    await admin(
      'postgres',
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${PROSPECT}`,
      `REVOKE CONNECT ON DATABASE ${PROV_DB} FROM ${PROVISIONER}`
    );
    expect(await migrateOnly()).toBe(1);
    const verifiers = await logins();
    const repaired = await addPrincipals();
    expect(repaired.err).toEqual([]);
    expect(repaired.code).toBe(0);
    expect(repaired.out).toEqual([
      'no principal is absent, but the manifest is not whole: granting what it gives them',
      'repaired: the server matches the manifest',
      'portal principals complete',
    ]);
    expect(await logins()).toEqual(verifiers);
    expect(await migrateOnly()).toBe(0);
    const state = await stateSnapshot();
    const again = await addPrincipals();
    expect(again.out).toEqual(['no principal is absent', 'portal principals complete']);
    expect(await stateSnapshot()).toEqual(state);
  });

  it('refuses a difference that is no missing grant, even when no principal is absent', async () => {
    await provisionedBeforeNewPrincipals();
    expect((await addPrincipals()).code).toBe(0);
    await admin(PROV_DB, 'CREATE TABLE portal.rogue_table (id integer)');
    await admin(PROV_DB, 'ALTER TABLE portal.rogue_table OWNER TO ' + MIGRATOR);
    const result = await addPrincipals();
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('portal.rogue_table');
  });

  describe('the provisioning API login as main provisioned it', () => {
    // Main's server: the API login is a member of portal_controller, no read-only role
    // exists, and migration 0032 and every later one is pending. This is the state every server
    // provisioned since #1569 is in.
    const mainMigrations = () => readMigrations().filter((m) => m.tag < '0032_controller_fact');

    async function rolesOf(login: string): Promise<string[]> {
      const [result] = await admin(
        'postgres',
        `SELECT r.rolname AS role FROM pg_auth_members a
           JOIN pg_roles m ON m.oid = a.member JOIN pg_roles r ON r.oid = a.roleid
          WHERE m.rolname = '${login}' ORDER BY 1`
      );
      return result!.rows.map((row: { role: string }) => row.role);
    }

    /** Takes the read-only role away as main never had it: its grants, its membership, the role. */
    async function dropReadOnlyRole(): Promise<void> {
      await admin(PROV_DB, 'DROP OWNED BY portal_provisioning_api');
      await admin(
        'postgres',
        'REVOKE CONNECT ON DATABASE ' + PROV_DB + ' FROM portal_provisioning_api',
        'DROP ROLE portal_provisioning_api'
      );
    }

    it('revokes the membership of portal_controller in the transaction that creates the read-only role', async () => {
      const older = await run({ migrations: mainMigrations() });
      expect(older.err).toEqual([]);
      expect(older.code).toBe(0);
      await dropReadOnlyRole();
      await admin('postgres', `GRANT portal_controller TO ${PROVISIONING_API}`);
      expect(await rolesOf(PROVISIONING_API)).toEqual(['portal_controller']);
      expect(await exists('portal_provisioning_api')).toBe(0);

      const result = await addPrincipals();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.out).toEqual(
        expect.arrayContaining([
          'pre-check passed: no difference from the manifest but the absent principals',
          'applied migration 0032_controller_fact',
          'applied migration 0033_signup_reserved_name',
          'applied migration 0034_signup_expiry_own_records',
          'applied migration 0035_signup_running_trial',
          'applied migration 0036_signup_site_words',
          'applied migration 0037_account_request',
          'post-check passed: the server matches the manifest',
          'portal principals complete',
        ])
      );
      // The login is a member of the read-only role alone, and the role exists.
      expect(await rolesOf(PROVISIONING_API)).toEqual(['portal_provisioning_api']);
      expect(await exists('portal_provisioning_api')).toBe(1);
      const second = await addPrincipals();
      expect(second.out).toEqual(['no principal is absent', 'portal principals complete']);
    });

    it('accepts the read-only role when the membership of portal_controller is already gone', async () => {
      const older = await run({ migrations: mainMigrations() });
      expect(older.code).toBe(0);
      await dropReadOnlyRole();
      expect(await rolesOf(PROVISIONING_API)).toEqual([]);

      const result = await addPrincipals();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('post-check passed: the server matches the manifest');
      expect(await rolesOf(PROVISIONING_API)).toEqual(['portal_provisioning_api']);
    });

    it('creates the API login with the read-only role when the login itself is absent', async () => {
      const older = await run({ migrations: mainMigrations() });
      expect(older.code).toBe(0);
      await admin(PROV_DB, 'DROP OWNED BY portal_provisioning_api, ' + PROVISIONING_API);
      await dropReadOnlyRole();
      await admin(
        'postgres',
        'REVOKE CONNECT ON DATABASE ' + PROV_DB + ' FROM ' + PROVISIONING_API,
        'DROP ROLE ' + PROVISIONING_API
      );
      expect(await exists(PROVISIONING_API)).toBe(0);

      const result = await addPrincipals();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('post-check passed: the server matches the manifest');
      expect(await rolesOf(PROVISIONING_API)).toEqual(['portal_provisioning_api']);
    });
  });
});
