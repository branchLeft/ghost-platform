import pg from 'pg';
import { checkpointFor, snapshot } from '../provision/catalog.js';
import { principalNames } from '../provision/manifest.js';
import { readMigrations } from '../provision/migrations.js';
import {
  runProvision,
  type ProvisionConfig,
  type ProvisionOptions,
} from '../provision/provisionPortal.js';
import { dropDatabase, testPool, testUrl } from './helpers.js';

// Shared by the provisioning suites. The names are fixed because the test
// server's pg_hba.conf names them: these two logins may reach this database
// and no other.

export const PROV_DB = 'portal_prov';
export const OTHER_DB = 'portal_prov_other';
export const TENANT = 'portal_prov_tenant';
export const OWNER = 'portal_prov_owner';
export const PROVISIONER = 'portal_prov_provisioner';
export const PROSPECT = 'portal_prov_prospect';
export const CONTROLLER = 'portal_prov_controller';
export const DOCUMENTS_READER = 'portal_prov_documents_reader';
export const PROVISIONING_API = 'portal_prov_provisioning_api';
export const ACCOUNT_MAKER = 'portal_prov_account_maker';
export const MIGRATOR = 'portal_prov_migrator';
export const TENANT_PW = 'tenant-secret-9f2c41';
export const OWNER_PW = 'owner-secret-77ab03';
export const PROVISIONER_PW = 'provisioner-secret-5d19e8';
export const PROSPECT_PW = 'prospect-secret-c41a7d';
export const CONTROLLER_PW = 'controller-secret-8e60b5';
export const DOCUMENTS_READER_PW = 'documents-reader-secret-2d71f4';
export const PROVISIONING_API_PW = 'provisioning-api-secret-6c3a19';
export const ACCOUNT_MAKER_PW = 'account-maker-secret-4e9d28';
export const MIGRATOR_PW = 'migrator-secret-3b8e72';

export function provConfig(): ProvisionConfig {
  return {
    adminUrl: testUrl('postgres'),
    migratorUrl: '',
    database: PROV_DB,
    tenantLogin: TENANT,
    tenantPassword: TENANT_PW,
    ownerLogin: OWNER,
    ownerPassword: OWNER_PW,
    provisionerLogin: PROVISIONER,
    provisionerPassword: PROVISIONER_PW,
    prospectLogin: PROSPECT,
    prospectPassword: PROSPECT_PW,
    controllerLogin: CONTROLLER,
    controllerPassword: CONTROLLER_PW,
    documentsReaderLogin: DOCUMENTS_READER,
    documentsReaderPassword: DOCUMENTS_READER_PW,
    provisioningApiLogin: PROVISIONING_API,
    provisioningApiPassword: PROVISIONING_API_PW,
    accountMakerLogin: ACCOUNT_MAKER,
    accountMakerPassword: ACCOUNT_MAKER_PW,
    migratorLogin: MIGRATOR,
    migratorPassword: MIGRATOR_PW,
  };
}

/** The migrator's connection URL, with its password in it as `--migrate-only` reads it. */
export function migratorUrl(login: string = MIGRATOR, password: string = MIGRATOR_PW): string {
  const url = new URL(testUrl(PROV_DB, login));
  url.password = password;
  return url.toString();
}

export interface Run {
  code: number;
  out: string[];
  err: string[];
}

/** The command's whole behaviour, in process, from its file inputs. */
export async function run(
  options: ProvisionOptions = {},
  passwords: {
    tenant?: string;
    owner?: string;
    provisioner?: string;
    /** `null` names no prospect password file at all. */
    prospect?: string | null;
    controller?: string;
    /** `null` names no documents reader password file at all. */
    documentsReader?: string | null;
    /** `null` names no provisioning API password file at all. */
    provisioningApi?: string | null;
    /** `null` names no account maker password file at all. */
    accountMaker?: string | null;
    migrator?: string;
  } = {}
): Promise<Run> {
  const files: Record<string, string> = {
    admin: testUrl('postgres'),
    tenant: passwords.tenant ?? TENANT_PW,
    owner: passwords.owner ?? OWNER_PW,
    provisioner: passwords.provisioner ?? PROVISIONER_PW,
    controller: passwords.controller ?? CONTROLLER_PW,
    migrator: passwords.migrator ?? MIGRATOR_PW,
  };
  if (passwords.prospect !== null) files['prospect'] = passwords.prospect ?? PROSPECT_PW;
  if (passwords.documentsReader !== null) {
    files['documents-reader'] = passwords.documentsReader ?? DOCUMENTS_READER_PW;
  }
  if (passwords.provisioningApi !== null) {
    files['provisioning-api'] = passwords.provisioningApi ?? PROVISIONING_API_PW;
  }
  if (passwords.accountMaker !== null) {
    files['account-maker'] = passwords.accountMaker ?? ACCOUNT_MAKER_PW;
  }
  const out: string[] = [];
  const err: string[] = [];
  const code = await runProvision(
    {
      PORTAL_ADMIN_URL_FILE: 'admin',
      PORTAL_TENANT_PASSWORD_FILE: 'tenant',
      PORTAL_OWNER_PASSWORD_FILE: 'owner',
      PORTAL_PROVISIONER_PASSWORD_FILE: 'provisioner',
      PORTAL_CONTROLLER_PASSWORD_FILE: 'controller',
      ...(passwords.documentsReader === null
        ? {}
        : { PORTAL_DOCUMENTS_READER_PASSWORD_FILE: 'documents-reader' }),
      ...(passwords.provisioningApi === null
        ? {}
        : { PORTAL_PROVISIONING_API_PASSWORD_FILE: 'provisioning-api' }),
      ...(passwords.accountMaker === null
        ? {}
        : { PORTAL_ACCOUNT_MAKER_PASSWORD_FILE: 'account-maker' }),
      ...(passwords.prospect === null ? {} : { PORTAL_PROSPECT_PASSWORD_FILE: 'prospect' }),
      PORTAL_MIGRATOR_PASSWORD_FILE: 'migrator',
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
    [],
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    (path) => {
      const value = files[path];
      if (value === undefined) throw new Error('no such file');
      return value;
    },
    options
  );
  return { code, out, err };
}

/** Runs `sql` as the administrator in `database`. */
export async function admin(database: string, ...sql: string[]): Promise<pg.QueryResult[]> {
  const pool = testPool(database, undefined, undefined, 1);
  try {
    const results: pg.QueryResult[] = [];
    for (const text of sql) results.push(await pool.query(text));
    return results;
  } finally {
    await pool.end();
  }
}

/** Leaves the server with none of the provisioning suites' databases or roles. */
export async function resetServer(): Promise<void> {
  const pool = testPool('postgres', undefined, undefined, 1);
  try {
    // Fail with a diagnosis rather than hang until the hook times out.
    await pool.query("SET statement_timeout = '2s'");
    for (const database of [PROV_DB, OTHER_DB]) await dropDatabase(pool, database);
    for (const role of [
      TENANT,
      OWNER,
      PROVISIONER,
      PROSPECT,
      CONTROLLER,
      DOCUMENTS_READER,
      PROVISIONING_API,
      ACCOUNT_MAKER,
      MIGRATOR,
      'portal_tenant',
      'portal_owner',
      'portal_provisioner',
      'portal_prospect',
      'portal_controller',
      'portal_documents_reader',
      'portal_provisioning_api',
      'portal_account_maker',
    ]) {
      await pool.query(`DROP ROLE IF EXISTS "${role}"`);
    }
  } catch (error) {
    const seen = await pool
      .query(
        `SELECT datname, usename, state, backend_type, wait_event_type, wait_event, left(query, 80) AS q
           FROM pg_stat_activity WHERE pid <> pg_backend_pid()`
      )
      .then((r) => JSON.stringify(r.rows))
      .catch(() => 'unreadable');
    throw new Error(`reset failed: ${String(error)}; sessions: ${seen}`);
  } finally {
    await pool.end();
  }
}

/** Everything the check reads, from the portal database: equal before and after proves no write. */
export async function stateSnapshot(): Promise<string[]> {
  const pool = testPool(PROV_DB, undefined, undefined, 1);
  const client = await pool.connect();
  try {
    await client.query('SET search_path = pg_catalog');
    const major = Number(
      (await client.query("SELECT current_setting('server_version_num')::int / 10000 AS m")).rows[0]
        .m
    );
    const checkpoint = checkpointFor(
      major,
      PROV_DB,
      principalNames(
        TENANT,
        OWNER,
        PROVISIONER,
        PROSPECT,
        CONTROLLER,
        DOCUMENTS_READER,
        PROVISIONING_API,
        ACCOUNT_MAKER,
        MIGRATOR
      ),
      readMigrations().map((m) => m.tag)
    );
    return await snapshot(client, checkpoint);
  } finally {
    client.release();
    await pool.end();
  }
}

/** The server's major version. */
export async function serverMajor(): Promise<number> {
  const [result] = await admin(
    'postgres',
    "SELECT current_setting('server_version_num')::int AS v"
  );
  return Math.floor(Number(result!.rows[0].v) / 10000);
}
