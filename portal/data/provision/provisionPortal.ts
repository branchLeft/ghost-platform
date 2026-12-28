import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { bind, connect, enterRole, type PortalRole, type Tx } from '../src/db.js';
import {
  accountRequest,
  approval,
  demoRequest,
  demoStateEvent,
  documentAcceptance,
  documentVersion,
  healthReading,
  hostnameRegister,
  hostnameRetirement,
  tenantRegister,
} from '../src/schema.js';
import {
  formatDifference,
  inspectManifest,
  type Checkpoint,
  type Difference,
  type Unobserved,
} from './catalog.js';
import { SUPPORTED_MAJORS } from './catalogSnapshot.js';
import { hbaProblems, probeOtherDatabases } from './hba.js';
import {
  ACCOUNT_REQUEST_MIGRATION,
  DOCUMENTS_READER_MIGRATION,
  STATUS_READ,
  manifest,
  principalNames,
  type Names,
  type Principal,
} from './manifest.js';
import {
  appliedMigrations,
  readMigrations,
  replayMigrations,
  type Migration,
} from './migrations.js';
import {
  addedGrantStatements,
  asCreated,
  catchUpGrantStatements,
  createPrincipal,
  grantMemberships,
  grantStatements,
  ident,
  initOwnershipStatements,
  rotatePassword,
} from './provision.js';
import { scramVerifier } from './scram.js';

export interface ProvisionConfig {
  /**
   * An administrator connection to a maintenance database, e.g. `postgres`.
   * Empty for `--migrate-only`, which never holds one.
   */
  adminUrl: string;
  /**
   * The migrator's connection to the portal database. Only `--migrate-only`
   * reads it from a file; the full provision builds the migrator's connection
   * from `adminUrl`'s host, the login and `migratorPassword`.
   */
  migratorUrl: string;
  database: string;
  tenantLogin: string;
  tenantPassword: string;
  ownerLogin: string;
  ownerPassword: string;
  provisionerLogin: string;
  provisionerPassword: string;
  prospectLogin: string;
  /**
   * The prospect login's password. Empty when no file was named: the front door
   * that will use the login is not built yet, so a full run without the file
   * creates the login with a password no one holds and leaves an existing one
   * as it is (see `provisionPortal`). Always empty for `--migrate-only`.
   */
  prospectPassword: string;
  /** The provisioning controller's login, a member of `portal_controller` alone. */
  controllerLogin: string;
  /**
   * The controller login's password: read from its file in a full run, and from
   * an optional one in `--add-principals`, where a login that is created without
   * one gets a password no one holds. Empty for `--migrate-only`.
   */
  controllerPassword: string;
  /** The provisioning documents gate's login, a member of `portal_documents_reader` alone. */
  documentsReaderLogin: string;
  /**
   * The documents reader login's password. Empty when no file was named: a full
   * run then creates the login with a password no one holds and leaves an
   * existing one as it is, and the delivery that keeps the login's connection
   * file makes the login itself (see `--add-principals`). Always empty for
   * `--migrate-only`.
   */
  documentsReaderPassword: string;
  /** The provisioning API's own login, a member of `portal_controller` alone. */
  provisioningApiLogin: string;
  /**
   * The provisioning API login's password. Empty when no file was named: a full run then
   * creates the login with a password no one holds and leaves an existing one as it is, and
   * the delivery that keeps the login's password file makes the login itself (see
   * `--add-principals`). Always empty for `--migrate-only`.
   */
  provisioningApiPassword: string;
  /** The account maker's login, a member of `portal_account_maker` alone. */
  accountMakerLogin: string;
  /**
   * The account maker login's password. Empty when no file was named: a full run then creates
   * the login with a password no one holds and leaves an existing one as it is. Always empty
   * for `--migrate-only`.
   */
  accountMakerPassword: string;
  /** The login that owns the portal database and applies the migrations. */
  migratorLogin: string;
  migratorPassword: string;
}

export const DEFAULT_DATABASE = 'portal';
export const DEFAULT_TENANT_LOGIN = 'portal_tenant_login';
export const DEFAULT_OWNER_LOGIN = 'portal_owner_login';
export const DEFAULT_PROVISIONER_LOGIN = 'portal_provisioner_login';
export const DEFAULT_PROSPECT_LOGIN = 'portal_prospect_login';
export const DEFAULT_CONTROLLER_LOGIN = 'portal_controller_login';
export const DEFAULT_DOCUMENTS_READER_LOGIN = 'portal_documents_reader_login';
export const DEFAULT_PROVISIONING_API_LOGIN = 'portal_provisioning_api_login';
export const DEFAULT_ACCOUNT_MAKER_LOGIN = 'portal_account_maker_login';
export const DEFAULT_MIGRATOR_LOGIN = 'portal_migrator_login';

type Env = Record<string, string | undefined>;
type Read = (path: string) => string;

function secretFile(env: Env, name: string, read: Read): string {
  const path = env[name];
  if (path === undefined || path === '') {
    throw new Error(
      `${name} must name a file holding the value; it is never read from argv or the environment itself`
    );
  }
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new Error(`${name}: cannot read the file at ${path}`);
  }
  const value = text.replace(/\r?\n$/, '');
  if (value === '') throw new Error(`${name}: the file at ${path} is empty`);
  return value;
}

function connectionUrl(value: string, name: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name}: the file does not hold a connection URL`);
  }
}

/**
 * Reads the connection and the passwords from files named by the environment.
 * The full provision reads the administrator connection and the six login
 * passwords; the prospect, documents reader and account maker passwords' files are optional. `--migrate-only` (`migrateOnly`) reads the migrator's own
 * connection URL alone: no administrator file, and no password file, because it
 * sets no password. The environment holds paths only; a secret passed as an
 * argument or a variable is refused, because both are visible in `ps` and in
 * the container's inspect output.
 */
export function loadConfig(
  env: Env,
  argv: readonly string[],
  read: Read = (path) => readFileSync(path, 'utf8'),
  migrateOnly = false,
  addPrincipals = false
): ProvisionConfig {
  if (argv.length > 0) {
    throw new Error(
      'takes no arguments but --migrate-only and --add-principals: ' +
        'every input is a file named by an environment variable'
    );
  }
  for (const name of [
    'PORTAL_ADMIN_URL',
    'PORTAL_TENANT_PASSWORD',
    'PORTAL_OWNER_PASSWORD',
    'PORTAL_PROVISIONER_PASSWORD',
    'PORTAL_PROSPECT_PASSWORD',
    'PORTAL_CONTROLLER_PASSWORD',
    'PORTAL_DOCUMENTS_READER_PASSWORD',
    'PORTAL_PROVISIONING_API_PASSWORD',
    'PORTAL_ACCOUNT_MAKER_PASSWORD',
    'PORTAL_MIGRATOR_PASSWORD',
    'PORTAL_MIGRATOR_URL',
  ]) {
    if (env[name] !== undefined) {
      throw new Error(`${name} is not read: use ${name}_FILE, a path to a file`);
    }
  }
  const names = {
    PORTAL_DATABASE_NAME: env['PORTAL_DATABASE_NAME'] ?? DEFAULT_DATABASE,
    PORTAL_TENANT_LOGIN: env['PORTAL_TENANT_LOGIN'] ?? DEFAULT_TENANT_LOGIN,
    PORTAL_OWNER_LOGIN: env['PORTAL_OWNER_LOGIN'] ?? DEFAULT_OWNER_LOGIN,
    PORTAL_PROVISIONER_LOGIN: env['PORTAL_PROVISIONER_LOGIN'] ?? DEFAULT_PROVISIONER_LOGIN,
    PORTAL_PROSPECT_LOGIN: env['PORTAL_PROSPECT_LOGIN'] ?? DEFAULT_PROSPECT_LOGIN,
    PORTAL_CONTROLLER_LOGIN: env['PORTAL_CONTROLLER_LOGIN'] ?? DEFAULT_CONTROLLER_LOGIN,
    PORTAL_DOCUMENTS_READER_LOGIN:
      env['PORTAL_DOCUMENTS_READER_LOGIN'] ?? DEFAULT_DOCUMENTS_READER_LOGIN,
    PORTAL_PROVISIONING_API_LOGIN:
      env['PORTAL_PROVISIONING_API_LOGIN'] ?? DEFAULT_PROVISIONING_API_LOGIN,
    PORTAL_ACCOUNT_MAKER_LOGIN: env['PORTAL_ACCOUNT_MAKER_LOGIN'] ?? DEFAULT_ACCOUNT_MAKER_LOGIN,
    PORTAL_MIGRATOR_LOGIN: env['PORTAL_MIGRATOR_LOGIN'] ?? DEFAULT_MIGRATOR_LOGIN,
  };
  for (const [name, value] of Object.entries(names)) {
    try {
      ident(value);
    } catch {
      throw new Error(`${name} must be a plain lower-case identifier`);
    }
  }
  const logins = [
    names.PORTAL_TENANT_LOGIN,
    names.PORTAL_OWNER_LOGIN,
    names.PORTAL_PROVISIONER_LOGIN,
    names.PORTAL_PROSPECT_LOGIN,
    names.PORTAL_CONTROLLER_LOGIN,
    names.PORTAL_DOCUMENTS_READER_LOGIN,
    names.PORTAL_PROVISIONING_API_LOGIN,
    names.PORTAL_ACCOUNT_MAKER_LOGIN,
    names.PORTAL_MIGRATOR_LOGIN,
  ];
  if (new Set(logins).size !== logins.length) {
    throw new Error(
      'the tenant, owner, provisioner, prospect, controller, documents reader, provisioning API, account maker and migrator logins must differ'
    );
  }
  const base = {
    database: names.PORTAL_DATABASE_NAME,
    tenantLogin: names.PORTAL_TENANT_LOGIN,
    ownerLogin: names.PORTAL_OWNER_LOGIN,
    provisionerLogin: names.PORTAL_PROVISIONER_LOGIN,
    prospectLogin: names.PORTAL_PROSPECT_LOGIN,
    controllerLogin: names.PORTAL_CONTROLLER_LOGIN,
    documentsReaderLogin: names.PORTAL_DOCUMENTS_READER_LOGIN,
    provisioningApiLogin: names.PORTAL_PROVISIONING_API_LOGIN,
    accountMakerLogin: names.PORTAL_ACCOUNT_MAKER_LOGIN,
    migratorLogin: names.PORTAL_MIGRATOR_LOGIN,
  };
  if (migrateOnly) {
    // The routine path holds the migrator's credential and nothing stronger.
    if ((env['PORTAL_MIGRATOR_URL_FILE'] ?? '') === '') {
      throw new Error(
        'PORTAL_MIGRATOR_URL_FILE must name a file holding the migrator login connection URL; ' +
          '--migrate-only connects as the migrator and does not read PORTAL_ADMIN_URL_FILE'
      );
    }
    const migratorUrl = secretFile(env, 'PORTAL_MIGRATOR_URL_FILE', read);
    const parsed = connectionUrl(migratorUrl, 'PORTAL_MIGRATOR_URL_FILE');
    if (decodeURIComponent(parsed.username) !== base.migratorLogin) {
      throw new Error(
        `PORTAL_MIGRATOR_URL_FILE: the URL must name the migrator login ${base.migratorLogin}`
      );
    }
    const migratorPassword = decodeURIComponent(parsed.password);
    if (migratorPassword === '') {
      throw new Error('PORTAL_MIGRATOR_URL_FILE: the URL carries no password');
    }
    return {
      ...base,
      adminUrl: '',
      migratorUrl,
      migratorPassword,
      tenantPassword: '',
      ownerPassword: '',
      provisionerPassword: '',
      prospectPassword: '',
      controllerPassword: '',
      documentsReaderPassword: '',
      provisioningApiPassword: '',
      accountMakerPassword: '',
    };
  }
  if (addPrincipals) {
    // The administrator creates what is absent and the migrator, whose own
    // password is already held, is the only login this run connects as. No other
    // password is read: an existing login keeps the one it has.
    for (const name of ['PORTAL_ADMIN_URL_FILE', 'PORTAL_MIGRATOR_URL_FILE']) {
      if ((env[name] ?? '') === '') {
        throw new Error(
          `${name} must name a file; --add-principals reads the administrator URL and the ` +
            'migrator URL and, optionally, a password file for the provisioner, prospect, controller, documents reader, provisioning API and account maker logins'
        );
      }
    }
    const adminUrl = secretFile(env, 'PORTAL_ADMIN_URL_FILE', read);
    connectionUrl(adminUrl, 'PORTAL_ADMIN_URL_FILE');
    const migratorUrl = secretFile(env, 'PORTAL_MIGRATOR_URL_FILE', read);
    const parsed = connectionUrl(migratorUrl, 'PORTAL_MIGRATOR_URL_FILE');
    if (decodeURIComponent(parsed.username) !== base.migratorLogin) {
      throw new Error(
        `PORTAL_MIGRATOR_URL_FILE: the URL must name the migrator login ${base.migratorLogin}`
      );
    }
    const migratorPassword = decodeURIComponent(parsed.password);
    if (migratorPassword === '') {
      throw new Error('PORTAL_MIGRATOR_URL_FILE: the URL carries no password');
    }
    // The two logins this mode can create may be given the password to create
    // them with. The file is used only for a login this run creates: a login
    // that exists keeps its password, and the file's content is never sent to
    // the server for it.
    const given = (name: string): string => {
      if ((env[name] ?? '') === '') return '';
      const value = secretFile(env, name, read);
      scramVerifier(value);
      return value;
    };
    return {
      ...base,
      adminUrl,
      migratorUrl,
      migratorPassword,
      tenantPassword: '',
      ownerPassword: '',
      provisionerPassword: given('PORTAL_PROVISIONER_PASSWORD_FILE'),
      prospectPassword: given('PORTAL_PROSPECT_PASSWORD_FILE'),
      controllerPassword: given('PORTAL_CONTROLLER_PASSWORD_FILE'),
      documentsReaderPassword: given('PORTAL_DOCUMENTS_READER_PASSWORD_FILE'),
      provisioningApiPassword: given('PORTAL_PROVISIONING_API_PASSWORD_FILE'),
      accountMakerPassword: given('PORTAL_ACCOUNT_MAKER_PASSWORD_FILE'),
    };
  }
  const adminUrl = secretFile(env, 'PORTAL_ADMIN_URL_FILE', read);
  connectionUrl(adminUrl, 'PORTAL_ADMIN_URL_FILE');
  const tenantPassword = secretFile(env, 'PORTAL_TENANT_PASSWORD_FILE', read);
  const ownerPassword = secretFile(env, 'PORTAL_OWNER_PASSWORD_FILE', read);
  const provisionerPassword = secretFile(env, 'PORTAL_PROVISIONER_PASSWORD_FILE', read);
  const controllerPassword = secretFile(env, 'PORTAL_CONTROLLER_PASSWORD_FILE', read);
  // The one optional file: the prospect login has no user yet, so the run needs
  // no typed secret for it. Naming the file still sets the password.
  const prospectPassword =
    (env['PORTAL_PROSPECT_PASSWORD_FILE'] ?? '') === ''
      ? ''
      : secretFile(env, 'PORTAL_PROSPECT_PASSWORD_FILE', read);
  // The second optional file, for the same reason: nothing deployed needs a typed
  // secret for it, because the delivery keeps the login's own password.
  const documentsReaderPassword =
    (env['PORTAL_DOCUMENTS_READER_PASSWORD_FILE'] ?? '') === ''
      ? ''
      : secretFile(env, 'PORTAL_DOCUMENTS_READER_PASSWORD_FILE', read);
  // The third optional file, for the same reason: the provisioning API's login is made by the delivery
  // that keeps its password, so a full run needs no typed secret for it.
  const provisioningApiPassword =
    (env['PORTAL_PROVISIONING_API_PASSWORD_FILE'] ?? '') === ''
      ? ''
      : secretFile(env, 'PORTAL_PROVISIONING_API_PASSWORD_FILE', read);
  // The fourth optional file, for the same reason: the delivery that keeps the account maker's
  // login makes it, so a full run needs no typed secret for it.
  const accountMakerPassword =
    (env['PORTAL_ACCOUNT_MAKER_PASSWORD_FILE'] ?? '') === ''
      ? ''
      : secretFile(env, 'PORTAL_ACCOUNT_MAKER_PASSWORD_FILE', read);
  const migratorPassword = secretFile(env, 'PORTAL_MIGRATOR_PASSWORD_FILE', read);
  for (const password of [
    tenantPassword,
    ownerPassword,
    provisionerPassword,
    controllerPassword,
    ...(prospectPassword === '' ? [] : [prospectPassword]),
    ...(documentsReaderPassword === '' ? [] : [documentsReaderPassword]),
    ...(provisioningApiPassword === '' ? [] : [provisioningApiPassword]),
    ...(accountMakerPassword === '' ? [] : [accountMakerPassword]),
    migratorPassword,
  ]) {
    scramVerifier(password);
  }
  return {
    ...base,
    adminUrl,
    migratorUrl: '',
    tenantPassword,
    ownerPassword,
    provisionerPassword,
    prospectPassword,
    controllerPassword,
    documentsReaderPassword,
    provisioningApiPassword,
    accountMakerPassword,
    migratorPassword,
  };
}

/** A password as `URL` writes it into the userinfo of a connection string. */
function urlUserinfo(value: string): string {
  const url = new URL('postgres://user@host/');
  url.password = value;
  return url.password;
}

/** Removes every secret in `config`, in raw and URL-encoded form, from a message. */
export function redact(message: string, config: Partial<ProvisionConfig>): string {
  const secrets = new Set<string>();
  for (const value of [
    config.adminUrl,
    config.migratorUrl,
    config.tenantPassword,
    config.ownerPassword,
    config.provisionerPassword,
    config.prospectPassword,
    config.controllerPassword,
    config.documentsReaderPassword,
    config.provisioningApiPassword,
    config.accountMakerPassword,
    config.migratorPassword,
  ]) {
    if (value !== undefined && value !== '') {
      secrets.add(value);
      for (const form of [encodeURIComponent(value), urlUserinfo(value), escape(value)]) {
        secrets.add(form);
        secrets.add(form.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
      }
    }
  }
  for (const text of [config.adminUrl, config.migratorUrl]) {
    if (text === undefined || text === '') continue;
    try {
      const url = new URL(text);
      for (const part of [url.password, decodeURIComponent(url.password)]) {
        if (part !== '') secrets.add(part);
      }
    } catch {
      // not a URL; the whole value is already covered above
    }
  }
  let out = message;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

function urlFor(config: ProvisionConfig, database: string, login?: string): string {
  // The full provision holds the administrator URL, `--migrate-only` the
  // migrator's; each names a host, and the database and login are set here.
  const url = new URL(config.adminUrl === '' ? config.migratorUrl : config.adminUrl);
  url.pathname = `/${database}`;
  if (login !== undefined) {
    url.username = login;
    url.password = '';
  }
  return url.toString();
}

/**
 * A pool built from parsed fields, never from a connection string, with the
 * password as a function. The driver lets a parsed connection string overwrite
 * a password option and, left with no password, reads PGPASSWORD or the user's
 * `.pgpass`; a password function that returns a string, even an empty one, is
 * the one form it does not override. Host, user, database and port are explicit
 * too, so no PG* variable can supply them.
 */
export function connectionOptions(url: string, rawPassword?: string): pg.ClientConfig {
  const parsed = new URL(url);
  if (parsed.hostname === '' || parsed.username === '') {
    throw new Error('a connection URL must name its host and user');
  }
  const mode = parsed.searchParams.get('sslmode') ?? 'disable';
  if (!['disable', 'require', 'verify-ca', 'verify-full'].includes(mode)) {
    throw new Error(`sslmode ${mode} is not supported`);
  }
  // A login's password arrives raw from its file and never rides in a URL,
  // where `%` would be decoded. Only the administrator URL carries one, and a
  // URL's own encoding is the right reading of that.
  const password = rawPassword ?? decodeURIComponent(parsed.password);
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port === '' ? 5432 : Number(parsed.port),
    user: decodeURIComponent(parsed.username),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    password: () => Promise.resolve(password),
    ssl: mode === 'disable' ? false : true,
  };
}

/** A one-connection pool built by `connectionOptions`. */
export function poolFor(url: string, rawPassword?: string): pg.Pool {
  const pool = new pg.Pool({ ...connectionOptions(url, rawPassword), max: 1 });
  pool.on('error', () => undefined);
  return pool;
}

async function withPool<T>(
  url: string,
  work: (pool: pg.Pool) => Promise<T>,
  rawPassword?: string
): Promise<T> {
  const pool = poolFor(url, rawPassword);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** The SQLSTATE of a driver error, looking through the ORM's wrapper. */
export function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Thrown to roll a probe back after it succeeded, so a probe never leaves a change behind. */
class ProbeRolledBack extends Error {}

/**
 * Thrown by a probe that saw what it should not have. Its message says what it
 * saw, and the outcome carries it, so a failure for any other reason is not
 * mistaken for this one.
 */
class ProbeFailed extends Error {}

/**
 * What the work did: `ok`, or the SQLSTATE of the error that stopped it. With
 * `rollBack` the work's transaction is rolled back even when it succeeds.
 */
async function outcome(
  pool: pg.Pool,
  work: (tx: Tx) => Promise<unknown>,
  rollBack = false
): Promise<string> {
  try {
    await connect(pool).transaction(async (tx) => {
      await work(tx);
      if (rollBack) throw new ProbeRolledBack();
    });
    return 'ok';
  } catch (error) {
    if (error instanceof ProbeRolledBack) return 'ok';
    if (error instanceof ProbeFailed) return `probe failed: ${error.message}`;
    return (
      sqlState(error) ??
      `error without a SQLSTATE: ${error instanceof Error ? error.name : 'unknown'}`
    );
  }
}

const PERMISSION_DENIED = '42501';
const NO_TENANT_BOUND = '28000';
const PROBE_TENANT = '00000000-0000-4000-8000-000000000000';

async function expectOutcome(
  pool: pg.Pool,
  label: string,
  expected: string,
  work: (tx: Tx) => Promise<unknown>,
  rollBack = false
): Promise<void> {
  const got = await outcome(pool, work, rollBack);
  if (got !== expected) throw new Error(`${label}: expected ${expected}, got ${got}`);
}

/**
 * Connects as each login and proves the boundary the data layer's guarantee
 * rests on: the tenant login can reach the tenant role and not the owner
 * role, the owner login the reverse, the provisioner login reaches its role
 * alone and can read but neither update nor delete what it writes, the prospect
 * login reaches its role alone and can insert a request and read its own and
 * nothing else, and a
 * tenant-role read with no tenant bound fails instead of returning rows. A behavioural smoke test after the
 * check has passed, not the control. `tables` names the portal tables the
 * applied migrations have made; by default, all of them. `readsOwnRow` is
 * whether the migration that lets the front door read its own request is in:
 * without it the front door's read is refused, as it was.
 */
export async function verifyBoundary(
  config: ProvisionConfig,
  tables: readonly string[] = [
    ...Object.keys(PORTAL_TABLES),
    ...Object.keys(PROVISIONER_TABLES),
    ...Object.keys(PROSPECT_TABLES),
    ...Object.keys(CONTROLLER_TABLES),
  ],
  readsOwnRow = true,
  documentsReaderGranted = true,
  accountMakerGranted = true
): Promise<void> {
  const present = tables
    .filter((name) => name in PORTAL_TABLES)
    .map((name) => PORTAL_TABLES[name]!);
  const written = tables.filter((name) => name in PROVISIONER_TABLES);
  const submitted = tables.filter((name) => name in PROSPECT_TABLES);
  const read = tables.filter((name) => name in CONTROLLER_TABLES);
  await withPool(
    urlFor(config, config.database, config.tenantLogin),
    async (pool) => {
      const asTenant = async (tx: Tx): Promise<void> => enterRole(tx, 'portal_tenant');
      await expectOutcome(pool, 'tenant login assumes portal_tenant', 'ok', asTenant);
      await expectOutcome(pool, 'tenant login assumes portal_owner', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_owner')
      );
      await expectOutcome(
        pool,
        'tenant login assumes portal_provisioner',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_provisioner')
      );
      await expectOutcome(pool, 'tenant login assumes portal_prospect', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_prospect')
      );
      await expectOutcome(pool, 'tenant login assumes portal_controller', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_controller')
      );
      await expectOutcome(
        pool,
        'tenant login assumes portal_documents_reader',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_documents_reader')
      );
      await expectOutcome(
        pool,
        'tenant login assumes portal_account_maker',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_account_maker')
      );
      await expectOutcome(pool, 'tenant login creates in public', PERMISSION_DENIED, (tx) =>
        tx.execute(sql`CREATE TABLE public.portal_provision_probe (id integer)`)
      );
      for (const table of present) {
        await expectOutcome(
          pool,
          'tenant read with no tenant bound',
          NO_TENANT_BOUND,
          async (tx) => {
            await asTenant(tx);
            return tx.select({ tenantId: table.tenantId }).from(table);
          }
        );
      }
      await expectOutcome(pool, 'tenant read with a tenant bound', 'ok', async (tx) => {
        await asTenant(tx);
        await bind(tx, 'portal.tenant_id', PROBE_TENANT);
        for (const table of present) await tx.select({ tenantId: table.tenantId }).from(table);
      });
    },
    config.tenantPassword
  );
  await withPool(
    urlFor(config, config.database, config.ownerLogin),
    async (pool) => {
      await expectOutcome(pool, 'owner login assumes portal_owner', 'ok', async (tx) => {
        await enterRole(tx, 'portal_owner');
        for (const table of present) await tx.select({ tenantId: table.tenantId }).from(table);
      });
      await expectOutcome(pool, 'owner login assumes portal_tenant', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_tenant')
      );
      await expectOutcome(pool, 'owner login assumes portal_provisioner', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_provisioner')
      );
      await expectOutcome(pool, 'owner login assumes portal_prospect', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_prospect')
      );
      await expectOutcome(pool, 'owner login assumes portal_controller', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_controller')
      );
      await expectOutcome(
        pool,
        'owner login assumes portal_documents_reader',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_documents_reader')
      );
      await expectOutcome(
        pool,
        'owner login assumes portal_account_maker',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_account_maker')
      );
    },
    config.ownerPassword
  );
  await withPool(
    urlFor(config, config.database, config.provisionerLogin),
    async (pool) => {
      await expectOutcome(pool, 'provisioner login assumes portal_provisioner', 'ok', (tx) =>
        enterRole(tx, 'portal_provisioner')
      );
      await expectOutcome(pool, 'provisioner login assumes portal_owner', PERMISSION_DENIED, (tx) =>
        enterRole(tx, 'portal_owner')
      );
      await expectOutcome(
        pool,
        'provisioner login assumes portal_tenant',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_tenant')
      );
      await expectOutcome(
        pool,
        'provisioner login assumes portal_prospect',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_prospect')
      );
      await expectOutcome(
        pool,
        'provisioner login assumes portal_controller',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_controller')
      );
      await expectOutcome(
        pool,
        'provisioner login assumes portal_documents_reader',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_documents_reader')
      );
      await expectOutcome(
        pool,
        'provisioner login assumes portal_account_maker',
        PERMISSION_DENIED,
        (tx) => enterRole(tx, 'portal_account_maker')
      );
      for (const name of written) {
        const probe = PROVISIONER_TABLES[name]!;
        const asProvisioner = (tx: Tx): Promise<void> => enterRole(tx, 'portal_provisioner');
        await expectOutcome(pool, `provisioner reads ${name}`, 'ok', async (tx) => {
          await asProvisioner(tx);
          await probe.read(tx);
        });
        await expectOutcome(pool, `provisioner updates ${name}`, PERMISSION_DENIED, async (tx) => {
          await asProvisioner(tx);
          await probe.update(tx);
        });
        await expectOutcome(
          pool,
          `provisioner deletes from ${name}`,
          PERMISSION_DENIED,
          async (tx) => {
            await asProvisioner(tx);
            await probe.remove(tx);
          }
        );
      }
    },
    config.provisionerPassword
  );
  // A run that holds no password for the prospect login cannot connect as it.
  if (config.prospectPassword !== '') {
    await verifyProspectLogin(config, submitted, readsOwnRow);
  }
  // Nor as the controller login: one that `--add-principals` made with no file has no known password.
  if (config.controllerPassword !== '') {
    await verifyControllerLogin(config, read, config.controllerLogin, config.controllerPassword);
  }
  // Nor as the provisioning API login, on the same terms and with the same reads and refusals.
  if (config.provisioningApiPassword !== '') {
    await verifyControllerLogin(
      config,
      read,
      config.provisioningApiLogin,
      config.provisioningApiPassword,
      'provisioning API',
      'portal_provisioning_api'
    );
  }
  // Nor as the documents reader login, which is also checked only when this run holds its
  // password, and only on a server whose migrations have given the role its grants.
  if (config.documentsReaderPassword !== '' && documentsReaderGranted) {
    await verifyDocumentsReaderLogin(config);
  }
  // Nor as the account maker login, on the same terms: only when this run holds its password,
  // and only once the migration that lets the role read the requests is in.
  if (config.accountMakerPassword !== '' && accountMakerGranted) {
    await verifyAccountMakerLogin(config);
  }
  await verifyMigratorLogin(config);
}

async function verifyProspectLogin(
  config: ProvisionConfig,
  submitted: readonly string[],
  readsOwnRow: boolean
): Promise<void> {
  await withPool(
    urlFor(config, config.database, config.prospectLogin),
    async (pool) => {
      await expectOutcome(pool, 'prospect login assumes portal_prospect', 'ok', (tx) =>
        enterRole(tx, 'portal_prospect')
      );
      for (const role of [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_controller',
        'portal_documents_reader',
        'portal_account_maker',
      ] as const) {
        await expectOutcome(pool, `prospect login assumes ${role}`, PERMISSION_DENIED, (tx) =>
          enterRole(tx, role)
        );
      }
      for (const name of submitted) {
        const probe = PROSPECT_TABLES[name]!;
        const asProspect = (tx: Tx): Promise<void> => enterRole(tx, 'portal_prospect');
        // The insert is rolled back: a probe leaves no request behind.
        await expectOutcome(
          pool,
          `prospect inserts into ${name}`,
          'ok',
          async (tx) => {
            await asProspect(tx);
            await probe.insert(tx);
          },
          true
        );
        if (readsOwnRow) {
          // Rolled back: the probe row goes with it.
          await expectOutcome(
            pool,
            `prospect reads only its own row of ${name}`,
            'ok',
            async (tx) => {
              await asProspect(tx);
              await probe.readOwnRowOnly(tx);
            },
            true
          );
        } else {
          await expectOutcome(pool, `prospect reads ${name}`, PERMISSION_DENIED, async (tx) => {
            await asProspect(tx);
            await probe.readBeforeStatus(tx);
          });
        }
        await expectOutcome(pool, `prospect updates ${name}`, PERMISSION_DENIED, async (tx) => {
          await asProspect(tx);
          await probe.update(tx);
        });
        await expectOutcome(
          pool,
          `prospect deletes from ${name}`,
          PERMISSION_DENIED,
          async (tx) => {
            await asProspect(tx);
            await probe.remove(tx);
          }
        );
      }
    },
    config.prospectPassword
  );
}

/**
 * The boundary of a login that is a member of one read-only role: the controller's (`portal_controller`),
 * and the provisioning API's (`portal_provisioning_api`), which holds exactly the same reads and no
 * write. The API's login must not assume `portal_controller`, which holds the marks' insert.
 */
async function verifyControllerLogin(
  config: ProvisionConfig,
  read: readonly string[],
  login: string,
  password: string,
  who = 'controller',
  assumes: 'portal_controller' | 'portal_provisioning_api' = 'portal_controller'
): Promise<void> {
  await withPool(
    urlFor(config, config.database, login),
    async (pool) => {
      const asController = (tx: Tx): Promise<void> => enterRole(tx, assumes);
      await expectOutcome(pool, `${who} login assumes ${assumes}`, 'ok', asController);
      const refused: PortalRole[] = [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_prospect',
        'portal_documents_reader',
        'portal_account_maker',
      ];
      if (assumes === 'portal_provisioning_api') refused.push('portal_controller');
      for (const role of refused) {
        await expectOutcome(pool, `${who} login assumes ${role}`, PERMISSION_DENIED, (tx) =>
          enterRole(tx, role)
        );
      }
      for (const name of read) {
        const probe = CONTROLLER_TABLES[name]!;
        await expectOutcome(pool, `${who} reads ${name}`, 'ok', async (tx) => {
          await asController(tx);
          await probe.read(tx);
        });
        await expectOutcome(pool, `${who} inserts into ${name}`, PERMISSION_DENIED, async (tx) => {
          await asController(tx);
          await probe.insert(tx);
        });
        await expectOutcome(pool, `${who} updates ${name}`, PERMISSION_DENIED, async (tx) => {
          await asController(tx);
          await probe.update(tx);
        });
        await expectOutcome(pool, `${who} deletes from ${name}`, PERMISSION_DENIED, async (tx) => {
          await asController(tx);
          await probe.remove(tx);
        });
      }
    },
    password
  );
}

async function verifyDocumentsReaderLogin(config: ProvisionConfig): Promise<void> {
  await withPool(
    urlFor(config, config.database, config.documentsReaderLogin),
    async (pool) => {
      const asReader = (tx: Tx): Promise<void> => enterRole(tx, 'portal_documents_reader');
      await expectOutcome(
        pool,
        'documents reader login assumes portal_documents_reader',
        'ok',
        asReader
      );
      for (const role of [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_prospect',
        'portal_controller',
        'portal_account_maker',
      ] as const) {
        await expectOutcome(
          pool,
          `documents reader login assumes ${role}`,
          PERMISSION_DENIED,
          (tx) => enterRole(tx, role)
        );
      }
      for (const [name, probe] of Object.entries(DOCUMENTS_READER_TABLES)) {
        await expectOutcome(pool, `documents reader reads ${name}`, 'ok', async (tx) => {
          await asReader(tx);
          await probe.read(tx);
        });
        await expectOutcome(
          pool,
          `documents reader inserts into ${name}`,
          PERMISSION_DENIED,
          async (tx) => {
            await asReader(tx);
            await probe.insert(tx);
          }
        );
        await expectOutcome(
          pool,
          `documents reader updates ${name}`,
          PERMISSION_DENIED,
          async (tx) => {
            await asReader(tx);
            await probe.update(tx);
          }
        );
        await expectOutcome(
          pool,
          `documents reader deletes from ${name}`,
          PERMISSION_DENIED,
          async (tx) => {
            await asReader(tx);
            await probe.remove(tx);
          }
        );
      }
    },
    config.documentsReaderPassword
  );
}

/**
 * The account maker's login: it reads the account requests and deletes them, and it can
 * write nothing else. It assumes its own role and no other.
 */
async function verifyAccountMakerLogin(config: ProvisionConfig): Promise<void> {
  await withPool(
    urlFor(config, config.database, config.accountMakerLogin),
    async (pool) => {
      const asMaker = (tx: Tx): Promise<void> => enterRole(tx, 'portal_account_maker');
      await expectOutcome(pool, 'account maker login assumes portal_account_maker', 'ok', asMaker);
      for (const role of [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_prospect',
        'portal_controller',
        'portal_documents_reader',
        'portal_provisioning_api',
      ] as const) {
        await expectOutcome(pool, `account maker login assumes ${role}`, PERMISSION_DENIED, (tx) =>
          enterRole(tx, role)
        );
      }
      await expectOutcome(pool, 'account maker reads account_request', 'ok', async (tx) => {
        await asMaker(tx);
        await tx.select({ address: accountRequest.address }).from(accountRequest);
      });
      // Deletes no row: the condition is false, so the statement is allowed and removes nothing.
      await expectOutcome(pool, 'account maker deletes from account_request', 'ok', async (tx) => {
        await asMaker(tx);
        await tx.delete(accountRequest).where(sql`false`);
      });
      await expectOutcome(
        pool,
        'account maker inserts into account_request',
        PERMISSION_DENIED,
        async (tx) => {
          await asMaker(tx);
          await tx.insert(accountRequest).values({
            address: 'probe@example.invalid',
            givenName: 'Probe',
            familyName: 'Probe',
          });
        }
      );
      await expectOutcome(
        pool,
        'account maker updates account_request',
        PERMISSION_DENIED,
        async (tx) => {
          await asMaker(tx);
          await tx
            .update(accountRequest)
            .set({ givenName: 'Probe' })
            .where(sql`false`);
        }
      );
    },
    config.accountMakerPassword
  );
}

async function verifyMigratorLogin(config: ProvisionConfig): Promise<void> {
  // The migrator reaches no portal role and, with no superuser and no
  // CREATEROLE, can make no role either.
  await withPool(
    urlFor(config, config.database, config.migratorLogin),
    async (pool) => {
      for (const role of [
        'portal_tenant',
        'portal_owner',
        'portal_provisioner',
        'portal_prospect',
        'portal_controller',
        'portal_documents_reader',
        'portal_account_maker',
      ] as const) {
        await expectOutcome(pool, `migrator login assumes ${role}`, PERMISSION_DENIED, (tx) =>
          enterRole(tx, role)
        );
      }
      // Rolled back even if it were allowed: a probe leaves no role behind.
      await expectOutcome(
        pool,
        'migrator login creates a role',
        PERMISSION_DENIED,
        (tx) => tx.execute(sql`CREATE ROLE portal_provision_probe`),
        true
      );
    },
    config.migratorPassword
  );
}

/** The portal's tables by manifest identity, for the boundary smoke test. */
const PORTAL_TABLES: Record<
  string,
  typeof tenantRegister | typeof healthReading | typeof documentAcceptance
> = {
  'portal.tenant_register': tenantRegister,
  'portal.health_reading': healthReading,
  'portal.document_acceptance': documentAcceptance,
};

interface ProvisionerProbe {
  read: (tx: Tx) => Promise<unknown>;
  update: (tx: Tx) => Promise<unknown>;
  remove: (tx: Tx) => Promise<unknown>;
}

/**
 * The tables the provisioner writes, each with the three statements the smoke
 * test tries. The update and delete match no row: a missing privilege is
 * refused before any row is looked at.
 */
const PROVISIONER_TABLES: Record<string, ProvisionerProbe> = {
  'portal.demo_state_event': {
    read: (tx) => tx.select().from(demoStateEvent),
    update: (tx) =>
      tx
        .update(demoStateEvent)
        .set({ extensionDays: 0 })
        .where(sql`false`),
    remove: (tx) => tx.delete(demoStateEvent).where(sql`false`),
  },
  'portal.hostname_register': {
    read: (tx) => tx.select().from(hostnameRegister),
    update: (tx) =>
      tx
        .update(hostnameRegister)
        .set({ demoId: PROBE_TENANT })
        .where(sql`false`),
    remove: (tx) => tx.delete(hostnameRegister).where(sql`false`),
  },
  'portal.hostname_retirement': {
    read: (tx) => tx.select().from(hostnameRetirement),
    update: (tx) =>
      tx
        .update(hostnameRetirement)
        .set({ label: '' })
        .where(sql`false`),
    remove: (tx) => tx.delete(hostnameRetirement).where(sql`false`),
  },
};

interface ControllerProbe {
  read: (tx: Tx) => Promise<unknown>;
  insert: (tx: Tx) => Promise<unknown>;
  update: (tx: Tx) => Promise<unknown>;
  remove: (tx: Tx) => Promise<unknown>;
}

/**
 * The tables the controller reads, each with the four statements the smoke
 * test tries. The three writes match no row or name an absent one: a missing
 * privilege is refused before any row is looked at. The read names the columns
 * the manifest gives the controller, since it holds no more.
 */
const CONTROLLER_TABLES: Record<string, ControllerProbe> = {
  'portal.approval': {
    read: (tx) => tx.select({ approvalId: approval.approvalId }).from(approval),
    insert: (tx) =>
      tx.insert(approval).values({
        approvalId: PROBE_TENANT,
        tenantId: PROBE_TENANT,
        approvedAt: new Date(0),
        scopes: ['setup'],
      }),
    update: (tx) =>
      tx
        .update(approval)
        .set({ scopes: ['setup'] })
        .where(sql`false`),
    remove: (tx) => tx.delete(approval).where(sql`false`),
  },
};

/**
 * The two tables the documents gate reads, each with the four statements the smoke
 * test tries. The reads name only the columns the manifest gives the role on the
 * acceptances; the writes match no row or fail a constraint, so a missing privilege is
 * what refuses them, before any row is looked at.
 */
const DOCUMENTS_READER_TABLES: Record<string, ControllerProbe> = {
  'portal.document_version': {
    read: (tx) => tx.select({ kind: documentVersion.kind }).from(documentVersion),
    insert: (tx) =>
      tx.insert(documentVersion).values({
        kind: 'terms',
        version: 1,
        title: '',
        body: '',
        effectiveAt: new Date(0),
      }),
    update: (tx) =>
      tx
        .update(documentVersion)
        .set({ title: '' })
        .where(sql`false`),
    remove: (tx) => tx.delete(documentVersion).where(sql`false`),
  },
  'portal.document_acceptance': {
    read: (tx) =>
      tx
        .select({
          tenantId: documentAcceptance.tenantId,
          kind: documentAcceptance.kind,
          version: documentAcceptance.version,
        })
        .from(documentAcceptance),
    insert: (tx) =>
      tx.insert(documentAcceptance).values({
        tenantId: PROBE_TENANT,
        kind: 'terms',
        version: 1,
        acceptedBy: '',
        acceptedAt: new Date(0),
      }),
    update: (tx) =>
      tx
        .update(documentAcceptance)
        .set({ acceptedBy: '' })
        .where(sql`false`),
    remove: (tx) => tx.delete(documentAcceptance).where(sql`false`),
  },
};

interface ProspectProbe {
  insert: (tx: Tx) => Promise<unknown>;
  /** Inserts a row, then reads: nothing bound sees nothing, another address sees nothing, its own sees it. */
  readOwnRowOnly: (tx: Tx) => Promise<unknown>;
  /** The read before the status migration: refused for want of a privilege. */
  readBeforeStatus: (tx: Tx) => Promise<unknown>;
  update: (tx: Tx) => Promise<unknown>;
  remove: (tx: Tx) => Promise<unknown>;
}

const PROBE_ADDRESS = 'probe@probe.invalid';
const PROBE_REQUEST = {
  demoId: PROBE_TENANT,
  verifiedSubject: 'probe',
  verifiedAddress: PROBE_ADDRESS,
  publicationName: 'probe',
  newToGhost: true,
  outletType: 'probe',
  consentWording: 'probe',
  explainerWording: 'probe',
};

/** How many requests the front door sees with `address` bound, or with nothing bound when null. */
async function requestsSeen(tx: Tx, address: string | null): Promise<number> {
  if (address !== null) await bind(tx, 'portal.prospect_address', address);
  return (await tx.select({ demoId: demoRequest.demoId }).from(demoRequest)).length;
}

/**
 * The tables the front door writes. The insert is a valid request, rolled back
 * by the smoke test; the read must show the request to its own address and to
 * no other, and the update and delete must each be refused for want of a
 * privilege, before any row is looked at.
 */
/**
 * The probe request as a front-door insert, naming only the columns that exist
 * before migration 0020. claim_open takes its database default (true), which is
 * the claim a front-door insert takes.
 */
function insertProbeRequest(tx: Tx) {
  return tx.execute(
    sql`INSERT INTO portal.demo_request (demo_id, verified_subject, verified_address,
      publication_name, new_to_ghost, outlet_type, consent_wording, explainer_wording)
      VALUES (${PROBE_REQUEST.demoId}, ${PROBE_REQUEST.verifiedSubject}, ${PROBE_REQUEST.verifiedAddress},
      ${PROBE_REQUEST.publicationName}, ${PROBE_REQUEST.newToGhost}, ${PROBE_REQUEST.outletType},
      ${PROBE_REQUEST.consentWording}, ${PROBE_REQUEST.explainerWording})`
  );
}

const PROSPECT_TABLES: Record<string, ProspectProbe> = {
  'portal.demo_request': {
    insert: (tx) => insertProbeRequest(tx),
    readOwnRowOnly: async (tx) => {
      await insertProbeRequest(tx);
      const seen = [
        ['nothing bound', await requestsSeen(tx, null), 0],
        ['another address bound', await requestsSeen(tx, 'other@probe.invalid'), 0],
        ['its own address bound', await requestsSeen(tx, PROBE_ADDRESS), 1],
      ] as const;
      for (const [when, got, want] of seen) {
        if (got !== want)
          throw new ProbeFailed(`the front door saw ${got} requests, want ${want}, with ${when}`);
      }
    },
    readBeforeStatus: (tx) => tx.select({ demoId: demoRequest.demoId }).from(demoRequest),
    update: (tx) =>
      tx
        .update(demoRequest)
        .set({ newToGhost: false })
        .where(sql`false`),
    remove: (tx) => tx.delete(demoRequest).where(sql`false`),
  },
};

/**
 * A refusal: every difference found, already formatted, none of them
 * repaired. `written` says what this run had already done before it refused;
 * absent, the run had written nothing.
 */
export class ProvisionRefused extends Error {
  constructor(
    readonly lines: readonly string[],
    written?: string
  ) {
    super(
      `refused: ${lines.length} difference(s) from the manifest; ` +
        (written === undefined ? 'nothing was changed' : `already done by this run: ${written}`)
    );
    this.name = 'ProvisionRefused';
  }
}

const PRINCIPALS: readonly Principal[] = [
  'tenantRole',
  'ownerRole',
  'provisionerRole',
  'prospectRole',
  'controllerRole',
  'provisioningApiRole',
  'documentsReaderRole',
  'accountMakerRole',
  'tenantLogin',
  'ownerLogin',
  'provisionerLogin',
  'prospectLogin',
  'controllerLogin',
  'documentsReaderLogin',
  'provisioningApiLogin',
  'accountMakerLogin',
  'migratorLogin',
];
/** Every login: each has a password the command sets, and none may reach another database. */
const LOGINS: readonly Principal[] = [
  'tenantLogin',
  'ownerLogin',
  'provisionerLogin',
  'prospectLogin',
  'controllerLogin',
  'documentsReaderLogin',
  'provisioningApiLogin',
  'accountMakerLogin',
  'migratorLogin',
];
/** The logins that connect to the portal database as members of a role. */
const ROLE_LOGINS: readonly Principal[] = [
  'tenantLogin',
  'ownerLogin',
  'provisionerLogin',
  'prospectLogin',
  'controllerLogin',
  'documentsReaderLogin',
  'provisioningApiLogin',
  'accountMakerLogin',
];
/**
 * Serialises runs of this command; any constant would do. PostgreSQL scopes
 * an advisory lock to one database, so the session lock serialises only runs
 * that name the same maintenance database. The portal transaction takes the
 * same key in the portal database and re-checks before it writes, so runs
 * through different maintenance databases still cannot interleave there.
 */
const LOCK_KEY = 735_501_873;

type Attempt = (database: string, login: string, password: string) => Promise<string>;

export interface ProvisionOptions {
  /** The migrations to apply, in order; by default the shipped ones. */
  migrations?: readonly Migration[];
  /** How the probe logs in to another database; returns `ok` or a SQLSTATE. */
  attempt?: Attempt;
}

function maintenanceDatabase(config: ProvisionConfig): string {
  const name = decodeURIComponent(new URL(config.adminUrl).pathname.replace(/^\//, ''));
  const database = name === '' ? 'postgres' : name;
  if (database === config.database) {
    throw new Error('the administrator URL must name a maintenance database, not the portal one');
  }
  return database;
}

function attemptWith(config: ProvisionConfig): Attempt {
  return async (database, login, password) => {
    const client = new pg.Client(connectionOptions(urlFor(config, database, login), password));
    client.on('error', () => undefined);
    try {
      await client.connect();
      return 'ok';
    } catch (error) {
      return sqlState(error) ?? 'no SQLSTATE';
    } finally {
      await client.end().catch(() => undefined);
    }
  };
}

interface State {
  checkpoint: Checkpoint;
  /** Differences found while reading the state itself. */
  history: Difference[];
}

/** Where the server stands: which principals exist, the database, the migrations applied. */
async function readState(
  client: pg.ClientBase,
  config: ProvisionConfig,
  names: Names,
  major: number,
  migrations: readonly Migration[],
  inDatabase: boolean
): Promise<State> {
  const roles = await client.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1)', [
    PRINCIPALS.map((p) => names[p]),
  ]);
  const existing = new Set((roles.rows as { rolname: string }[]).map((r) => r.rolname));
  const present = new Set(PRINCIPALS.filter((p) => existing.has(names[p])));
  const database = await client.query(
    'SELECT datacl IS NULL AS untouched FROM pg_database WHERE datname = $1',
    [config.database]
  );
  const row = database.rows[0] as { untouched: boolean } | undefined;
  const databaseState =
    row === undefined ? 'absent' : row.untouched ? 'created-empty' : 'initialised';
  const history: Difference[] = [];
  const applied: string[] = [];
  if (inDatabase && databaseState === 'initialised') {
    const rows = await appliedMigrations(client);
    rows.forEach((done, index) => {
      const shipped = migrations[index];
      if (
        shipped !== undefined &&
        shipped.hash === done.hash &&
        String(shipped.folderMillis) === done.createdAt &&
        applied.length === index
      ) {
        applied.push(shipped.tag);
      } else {
        history.push({
          kind: 'extra',
          mechanism: 'M25',
          text: `migration history row ${index + 1} (${done.hash.slice(0, 12)}) is not a shipped migration`,
        });
      }
    });
  }
  return {
    checkpoint: { major, database: config.database, names, present, databaseState, applied },
    history,
  };
}

/** Every difference at this checkpoint, from the portal database when it exists. */
async function check(client: pg.ClientBase, state: State, inDatabase: boolean): Promise<string[]> {
  return (await checkSeen(client, state, inDatabase)).lines;
}

/** `check`, with what the connection's vantage could not observe. */
async function checkSeen(
  client: pg.ClientBase,
  state: State,
  inDatabase: boolean
): Promise<{ lines: string[]; unobserved: Unobserved[] }> {
  const found = await inspectManifest(client, state.checkpoint, inDatabase);
  return {
    lines: [...state.history, ...found.differences].map(formatDifference),
    unobserved: found.unobserved,
  };
}

/**
 * The portal connection must be the manifest's migrator and no superuser: a
 * migration run by a more powerful login would pass every check and prove
 * nothing about the login this exists to bound.
 */
async function migratorConnectionProblems(client: pg.ClientBase, names: Names): Promise<string[]> {
  const me = await client.query(
    `SELECT current_user AS name, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
            AS superuser`
  );
  const { name, superuser } = me.rows[0] as { name: string; superuser: boolean };
  const problems: string[] = [];
  if (name !== names.migratorLogin) {
    problems.push(
      `extra M01: connected as ${name}, not as the migrator login ${names.migratorLogin}`
    );
  }
  if (superuser) {
    problems.push(`extra M01: connected as ${name}, which is a superuser`);
  }
  return problems;
}

async function hbaCheck(client: pg.ClientBase, config: ProvisionConfig, names: Names) {
  const logins = [];
  for (const [login, role] of [
    ['tenantLogin', 'tenantRole'],
    ['ownerLogin', 'ownerRole'],
    ['provisionerLogin', 'provisionerRole'],
    ['prospectLogin', 'prospectRole'],
    ['controllerLogin', 'controllerRole'],
    ['documentsReaderLogin', 'documentsReaderRole'],
    ['provisioningApiLogin', 'provisioningApiRole'],
    ['accountMakerLogin', 'accountMakerRole'],
    // The migrator is a member of no role; it reaches itself alone.
    ['migratorLogin', undefined],
  ] as const) {
    const reach = await client.query(
      `SELECT r.rolname FROM pg_roles l, pg_roles r
        WHERE l.rolname = $1 AND pg_has_role(l.oid, r.oid, 'MEMBER')`,
      [names[login]]
    );
    const names_ = (reach.rows as { rolname: string }[]).map((r) => r.rolname);
    logins.push({
      name: names[login],
      reaches: role === undefined ? names_ : [...names_, names[role]],
    });
  }
  const problems = await hbaProblems(client, { database: config.database, logins });
  return problems.map((text) => `extra M28: ${text}`);
}

/**
 * A connection whose search path is pg_catalog alone, so every name the check
 * prints, and every expression the server deparses, is fully qualified and
 * does not depend on the administrator's settings.
 */
async function pinned(pool: pg.Pool): Promise<pg.PoolClient> {
  const client = await pool.connect();
  await client.query('SET search_path = pg_catalog');
  return client;
}

async function inTransaction<T>(
  client: pg.ClientBase,
  mode: string,
  work: () => Promise<T>
): Promise<T> {
  await client.query(`BEGIN ${mode}`);
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Step 5, shared by the full command and `--migrate-only`: in the portal
 * database, as the migrator, one transaction that checks again, creates what is
 * absent and applies pending migrations with their manifest grants, and
 * checks the whole manifest. The migrator owns the database and everything in
 * it, so it needs no more than it has; it is no superuser, and the transaction
 * refuses to run on a connection that is one.
 */
async function applyInPortal(
  config: ProvisionConfig,
  names: Names,
  major: number,
  migrations: readonly Migration[],
  log: (line: string) => void
): Promise<void> {
  await withPool(
    urlFor(config, config.database, config.migratorLogin),
    async (pool) => {
      const client = await pinned(pool);
      try {
        await inTransaction(client, '', async () => {
          await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
          const state = await readState(client, config, names, major, migrations, true);
          const first = await checkSeen(client, state, true);
          const again = [...(await migratorConnectionProblems(client, names)), ...first.lines];
          if (again.length > 0) throw new ProvisionRefused(again);
          const objects = manifest(major, config.database);
          if (state.checkpoint.databaseState === 'created-empty') {
            for (const object of objects.filter((o) => o.since === 'init')) {
              for (const statement of grantStatements(object, names, major)) {
                await client.query(statement);
              }
            }
          }
          const pending = migrations.slice(state.checkpoint.applied.length);
          await replayMigrations(client, pending, async (migration) => {
            for (const object of objects.filter((o) => o.since === migration.tag)) {
              for (const statement of grantStatements(asCreated(object), names, major)) {
                await client.query(statement);
              }
            }
            for (const object of objects) {
              for (const statement of addedGrantStatements(object, migration.tag, names)) {
                await client.query(statement);
              }
            }
            log(`applied migration ${migration.tag}`);
          });
          const final: State = {
            history: [],
            checkpoint: {
              ...state.checkpoint,
              present: new Set(PRINCIPALS),
              databaseState: 'initialised',
              applied: migrations.map((m) => m.tag),
            },
          };
          const last = await checkSeen(client, final, true);
          if (last.lines.length > 0) throw new ProvisionRefused(last.lines);
          // A check from a non-superuser's vantage says what it could not see.
          for (const note of last.unobserved) {
            log(`not observed as ${names.migratorLogin}, ${note.mechanism}: ${note.text}`);
          }
        });
      } finally {
        client.release();
      }
    },
    config.migratorPassword
  );
}

/**
 * Creates what is absent, checks everything, and alters nothing that already
 * existed (a login's password aside). Before any write it compares the whole
 * privilege state of the server with the manifest and refuses, listing every
 * difference, when anything is missing or extra beyond what this run would
 * create. The same comparison runs again inside the portal transaction, and
 * once more against the full manifest before that transaction commits.
 */
export async function provisionPortal(
  config: ProvisionConfig,
  log: (line: string) => void = () => undefined,
  options: ProvisionOptions = {}
): Promise<void> {
  const migrations = options.migrations ?? readMigrations();
  const names = principalNames(
    config.tenantLogin,
    config.ownerLogin,
    config.provisionerLogin,
    config.prospectLogin,
    config.controllerLogin,
    config.documentsReaderLogin,
    config.provisioningApiLogin,
    config.accountMakerLogin,
    config.migratorLogin
  );
  const maintenance = poolFor(urlFor(config, maintenanceDatabase(config)));
  const lock = await pinned(maintenance);
  // The prospect password the boundary test may use: empty when this run holds none.
  let prospectProbe = config.prospectPassword;
  let documentsReaderProbe = config.documentsReaderPassword;
  let provisioningApiProbe = config.provisioningApiPassword;
  let accountMakerProbe = config.accountMakerPassword;
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    const server = await lock.query(
      `SELECT current_setting('server_version_num')::int / 10000 AS major,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`
    );
    const { major, superuser } = server.rows[0] as { major: number; superuser: boolean };
    if (!SUPPORTED_MAJORS.includes(major)) {
      throw new Error(`PostgreSQL ${major} is not supported: no committed catalog snapshot`);
    }
    // The administrator creates the logins and the database and hands the
    // database to the migrator; after that it is not used again.
    if (!superuser) throw new Error('the administrator URL must name a superuser');

    // 1. The whole check, read-only, before any write.
    const outside = await readState(lock, config, names, major, migrations, false);
    let refusals = await hbaCheck(lock, config, names);
    if (outside.checkpoint.databaseState === 'absent') {
      refusals.push(...(await inTransaction(lock, 'READ ONLY', () => check(lock, outside, false))));
    } else {
      await withPool(urlFor(config, config.database), async (pool) => {
        const client = await pinned(pool);
        try {
          const state = await readState(client, config, names, major, migrations, true);
          refusals.push(
            ...(await inTransaction(client, 'ISOLATION LEVEL REPEATABLE READ READ ONLY', () =>
              check(client, state, true)
            ))
          );
        } finally {
          client.release();
        }
      });
    }
    if (refusals.length > 0) throw new ProvisionRefused(refusals);
    log('pre-check passed: no difference from the manifest');

    // 2. Principals: create the absent ones, rotate the logins' passwords.
    const created = new Set(PRINCIPALS.filter((p) => !outside.checkpoint.present.has(p)));
    // The prospect login's file is optional. With none, a login this run creates
    // gets a password made here, held in memory for this run's probes and written
    // nowhere, so no one holds it; one that already exists is left as it is.
    const prospectUnset = config.prospectPassword === '';
    const prospectKept = prospectUnset && !created.has('prospectLogin');
    // The documents reader login's file is optional too, with the same rule.
    const readerUnset = config.documentsReaderPassword === '';
    const readerKept = readerUnset && !created.has('documentsReaderLogin');
    // The provisioning API login's file is optional too, with the same rule.
    const apiUnset = config.provisioningApiPassword === '';
    const apiKept = apiUnset && !created.has('provisioningApiLogin');
    // The account maker login's file is optional too, with the same rule.
    const accountMakerUnset = config.accountMakerPassword === '';
    const accountMakerKept = accountMakerUnset && !created.has('accountMakerLogin');
    const passwords: Record<string, string> = {
      tenantLogin: config.tenantPassword,
      ownerLogin: config.ownerPassword,
      provisionerLogin: config.provisionerPassword,
      controllerLogin: config.controllerPassword,
      documentsReaderLogin: readerUnset
        ? randomBytes(24).toString('base64url')
        : config.documentsReaderPassword,
      provisioningApiLogin: apiUnset
        ? randomBytes(24).toString('base64url')
        : config.provisioningApiPassword,
      accountMakerLogin: accountMakerUnset
        ? randomBytes(24).toString('base64url')
        : config.accountMakerPassword,
      prospectLogin: prospectUnset
        ? randomBytes(24).toString('base64url')
        : config.prospectPassword,
      migratorLogin: config.migratorPassword,
    };
    // The prospect password, when none is named, is made here and held only in
    // memory: every line from this point passes through `redact` with it.
    const say = (line: string): void =>
      log(
        redact(line, {
          prospectPassword: passwords['prospectLogin'],
          documentsReaderPassword: passwords['documentsReaderLogin'],
          provisioningApiPassword: passwords['provisioningApiLogin'],
          accountMakerPassword: passwords['accountMakerLogin'],
        })
      );
    prospectProbe = prospectKept ? '' : passwords['prospectLogin']!;
    documentsReaderProbe = readerKept ? '' : passwords['documentsReaderLogin']!;
    provisioningApiProbe = apiKept ? '' : passwords['provisioningApiLogin']!;
    accountMakerProbe = accountMakerKept ? '' : passwords['accountMakerLogin']!;
    const rotated = LOGINS.filter(
      (p) =>
        !created.has(p) &&
        !(p === 'prospectLogin' && prospectKept) &&
        !(p === 'documentsReaderLogin' && readerKept) &&
        !(p === 'provisioningApiLogin' && apiKept) &&
        !(p === 'accountMakerLogin' && accountMakerKept)
    );
    // On a database that is already provisioned, a principal this run creates
    // holds nothing until it is given what the manifest gives it on what is
    // already there. Roles belong to the cluster, so the administrator creates
    // them from a connection to the portal database, and creation, membership,
    // the connection privilege and those grants are one transaction: a run that
    // stops afterwards leaves principals that hold exactly what the manifest
    // gives them, never a role without its grants, and the next run completes.
    const grantNow = outside.checkpoint.databaseState === 'initialised' && created.size > 0;
    const principals = async (client: pg.ClientBase): Promise<void> => {
      for (const principal of PRINCIPALS) {
        if (created.has(principal)) {
          await createPrincipal(client, names, principal, passwords[principal]);
        } else if (rotated.includes(principal)) {
          await rotatePassword(client, names[principal], passwords[principal]!);
        }
      }
      await grantMemberships(client, names, created);
      if (grantNow) await grantWhatManifestGives(client, config, names, major, migrations, created);
    };
    if (grantNow) await asAdministratorInPortal(config, principals);
    else await inTransaction(lock, '', () => principals(lock));
    say(
      created.size > 0
        ? `created ${[...created].map((p) => names[p]).join(', ')}`
        : 'passwords rotated'
    );
    if (grantNow) {
      say(
        `granted what the manifest gives ${[...created].map((p) => names[p]).join(', ')} on what exists`
      );
    }
    if (prospectUnset) {
      say(
        created.has('prospectLogin')
          ? `${names.prospectLogin} created with a password no one holds: PORTAL_PROSPECT_PASSWORD_FILE was not named; name it in a later full run to set one`
          : `${names.prospectLogin} password left as it is: PORTAL_PROSPECT_PASSWORD_FILE was not named`
      );
    }

    if (readerUnset) {
      say(
        created.has('documentsReaderLogin')
          ? `${names.documentsReaderLogin} created with a password no one holds: PORTAL_DOCUMENTS_READER_PASSWORD_FILE was not named; the delivery that keeps the login's connection file makes the login itself`
          : `${names.documentsReaderLogin} password left as it is: PORTAL_DOCUMENTS_READER_PASSWORD_FILE was not named`
      );
    }

    if (apiUnset) {
      say(
        created.has('provisioningApiLogin')
          ? `${names.provisioningApiLogin} created with a password no one holds: PORTAL_PROVISIONING_API_PASSWORD_FILE was not named; the delivery that keeps the login's password file makes the login itself`
          : `${names.provisioningApiLogin} password left as it is: PORTAL_PROVISIONING_API_PASSWORD_FILE was not named`
      );
    }

    if (accountMakerUnset) {
      say(
        created.has('accountMakerLogin')
          ? `${names.accountMakerLogin} created with a password no one holds: PORTAL_ACCOUNT_MAKER_PASSWORD_FILE was not named; the delivery that keeps the login's password file makes the login itself`
          : `${names.accountMakerLogin} password left as it is: PORTAL_ACCOUNT_MAKER_PASSWORD_FILE was not named`
      );
    }

    // 3. The database, outside any transaction, as PostgreSQL requires.
    const done = [
      created.size > 0 ? `created ${[...created].map((p) => names[p]).join(', ')}` : undefined,
      rotated.length > 0
        ? `rotated the password of ${rotated.map((p) => names[p]).join(', ')}`
        : undefined,
    ];
    if (outside.checkpoint.databaseState === 'absent') {
      await lock.query(
        `CREATE DATABASE ${ident(config.database)} OWNER ${ident(names.migratorLogin)}`
      );
      say(`created database ${config.database}`);
      done.push(`created database ${config.database} (empty)`);
    }
    // Before PostgreSQL 15, schema `public` is still the bootstrap superuser's.
    // Handing it over is idempotent, so a run that stopped between the two
    // steps is finished by the next.
    if (
      outside.checkpoint.databaseState !== 'initialised' &&
      initOwnershipStatements(names, major).length > 0
    ) {
      await withPool(urlFor(config, config.database), async (pool) => {
        for (const statement of initOwnershipStatements(names, major)) await pool.query(statement);
      });
      done.push(`handed schema public of ${config.database} to ${names.migratorLogin}`);
    }

    // 4. The loaded pg_hba rules, observed: every other database refuses every login.
    const others = await lock.query(
      'SELECT datname FROM pg_database WHERE datallowconn AND datname <> $1 ORDER BY 1',
      [config.database]
    );
    refusals = (
      await probeOtherDatabases(
        (others.rows as { datname: string }[]).map((r) => r.datname),
        LOGINS.map((p) => ({
          name: names[p],
          // A password this run does not know is probed with a wrong one, as
          // `--migrate-only` does: a rule that admits the login still shows.
          password:
            (p === 'prospectLogin' && prospectKept) ||
            (p === 'documentsReaderLogin' && readerKept) ||
            (p === 'provisioningApiLogin' && apiKept) ||
            (p === 'accountMakerLogin' && accountMakerKept)
              ? PROBE_PASSWORD
              : passwords[p]!,
        })),
        options.attempt ?? attemptWith(config)
      )
    ).map((text) => `extra M28: ${text}`);
    if (refusals.length > 0) {
      throw new ProvisionRefused(refusals, done.filter((d) => d !== undefined).join('; '));
    }

    // 5. In the portal database, one transaction: check again, create, check all.
    await applyInPortal(config, names, major, migrations, say);
    say('post-check passed: the server matches the manifest');
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    lock.release();
    await maintenance.end();
  }
  const tags = migrations.map((m) => m.tag);
  if (prospectProbe === '')
    log('prospect login not smoke-tested: this run holds no password for it');
  if (documentsReaderProbe === '')
    log('documents reader login not smoke-tested: this run holds no password for it');
  if (provisioningApiProbe === '')
    log('provisioning API login not smoke-tested: this run holds no password for it');
  if (accountMakerProbe === '')
    log('account maker login not smoke-tested: this run holds no password for it');
  // The provisioning API's role holds its reads from 0032 on: before that migration there is nothing to check.
  if (!tags.includes('0032_controller_fact')) provisioningApiProbe = '';
  await verifyBoundary(
    {
      ...config,
      prospectPassword: prospectProbe,
      documentsReaderPassword: documentsReaderProbe,
      provisioningApiPassword: provisioningApiProbe,
      accountMakerPassword: accountMakerProbe,
    },
    [
      ...Object.keys(PORTAL_TABLES),
      ...Object.keys(PROVISIONER_TABLES),
      ...Object.keys(PROSPECT_TABLES),
      ...Object.keys(CONTROLLER_TABLES),
    ].filter((name) =>
      manifest(14, config.database).some((o) => o.identity === name && tags.includes(o.since))
    ),
    tags.includes(STATUS_READ),
    tags.includes(DOCUMENTS_READER_MIGRATION),
    tags.includes(ACCOUNT_REQUEST_MIGRATION)
  );
  log('boundary verified');
}

/** The one flag that adds what is absent; `--migrate-only` and it are the only arguments. */
export const ADD_PRINCIPALS = '--add-principals';

/** The refusal of `--add-principals` when it cannot do its one job from where the server is. */
export class AddPrincipalsRefused extends Error {
  constructor(reason: string) {
    super(`add-principals refused: ${reason}`);
    this.name = 'AddPrincipalsRefused';
  }
}

/**
 * The read-only whole check `--add-principals` begins with: the loaded
 * pg_hba rules and the manifest in the portal database, both as the
 * administrator, and every difference named.
 */
async function readOnlyCheck(
  lock: pg.ClientBase,
  config: ProvisionConfig,
  names: Names,
  major: number,
  migrations: readonly Migration[]
): Promise<string[]> {
  const refusals = await hbaCheck(lock, config, names);
  await withPool(urlFor(config, config.database), async (pool) => {
    const client = await pinned(pool);
    try {
      const state = await readState(client, config, names, major, migrations, true);
      refusals.push(
        ...(await inTransaction(client, 'ISOLATION LEVEL REPEATABLE READ READ ONLY', () =>
          check(client, state, true)
        ))
      );
    } finally {
      client.release();
    }
  });
  return refusals;
}

/**
 * One administrator transaction in the portal database. Roles are shared by
 * the cluster and created in a transaction like any other statement, so what
 * `work` creates and grants here is committed together or not at all.
 */
async function asAdministratorInPortal(
  config: ProvisionConfig,
  work: (client: pg.ClientBase) => Promise<void>
): Promise<void> {
  await withPool(urlFor(config, config.database), async (pool) => {
    const client = await pinned(pool);
    try {
      await inTransaction(client, '', () => work(client));
    } finally {
      client.release();
    }
  });
}

/**
 * Gives `subjects` what the manifest gives them on the objects the applied
 * migrations made, and the logins among them the connection privilege. Nothing
 * is revoked and no other principal's grant is touched. The administrator
 * issues these as the objects' owner, so the grantor is the migrator, as when
 * the migrator issues them.
 */
async function grantWhatManifestGives(
  client: pg.ClientBase,
  config: ProvisionConfig,
  names: Names,
  major: number,
  migrations: readonly Migration[],
  subjects: ReadonlySet<Principal>
): Promise<void> {
  const state = await readState(client, config, names, major, migrations, true);
  for (const object of manifest(major, config.database)) {
    for (const statement of catchUpGrantStatements(
      object,
      state.checkpoint.applied,
      subjects,
      names
    )) {
      await client.query(statement);
    }
  }
  for (const login of ROLE_LOGINS.filter((p) => subjects.has(p))) {
    await client.query(
      `GRANT CONNECT ON DATABASE ${ident(config.database)} TO ${ident(names[login])}`
    );
  }
}

/**
 * Brings a provisioned portal database up to this image's manifest when
 * principals it names are absent (see README, "Adding the principals a
 * provisioned database lacks"), then applies the pending migrations.
 *
 * Reads the administrator URL, the migrator URL and, for the provisioner and
 * prospect logins alone, an optional password file used only for a login this
 * run creates. A login that exists keeps its password. The principals, their
 * memberships, their grants on what exists and CONNECT are one administrator
 * transaction, so no failure leaves a principal without its grants; with none
 * absent and the manifest not whole, the grants are repaired. With none absent
 * and the manifest whole it writes nothing.
 *
 * Refuses an uninitialised database, an absent migrator and any difference
 * from the manifest beyond the absent principals.
 */
export async function addMissingPrincipals(
  config: ProvisionConfig,
  log: (line: string) => void = () => undefined,
  options: ProvisionOptions = {}
): Promise<void> {
  const migrations = options.migrations ?? readMigrations();
  const names = principalNames(
    config.tenantLogin,
    config.ownerLogin,
    config.provisionerLogin,
    config.prospectLogin,
    config.controllerLogin,
    config.documentsReaderLogin,
    config.provisioningApiLogin,
    config.accountMakerLogin,
    config.migratorLogin
  );
  const maintenance = poolFor(urlFor(config, maintenanceDatabase(config)));
  const lock = await pinned(maintenance);
  let major = 0;
  let created = new Set<Principal>();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    const server = await lock.query(
      `SELECT current_setting('server_version_num')::int / 10000 AS major,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`
    );
    const found = server.rows[0] as { major: number; superuser: boolean };
    major = found.major;
    if (!SUPPORTED_MAJORS.includes(major)) {
      throw new Error(`PostgreSQL ${major} is not supported: no committed catalog snapshot`);
    }
    if (!found.superuser) throw new Error('the administrator URL must name a superuser');

    const outside = await readState(lock, config, names, major, migrations, false);
    if (outside.checkpoint.databaseState !== 'initialised') {
      throw new AddPrincipalsRefused(
        `database ${config.database} is ${outside.checkpoint.databaseState}, not provisioned; --add-principals creates no database, run the full provision first`
      );
    }
    created = new Set(PRINCIPALS.filter((p) => !outside.checkpoint.present.has(p)));
    if (created.has('migratorLogin')) {
      throw new AddPrincipalsRefused(
        `${names.migratorLogin} is absent, and its password is the one this run is given; --add-principals cannot make it, run the full provision first`
      );
    }

    // 1. The whole check, read-only, before any write: the server may differ
    //    from the manifest by the absent principals and by nothing else.
    const refusals = await readOnlyCheck(lock, config, names, major, migrations);
    if (created.size === 0) {
      if (refusals.length === 0) {
        log('no principal is absent');
        return;
      }
      // Every principal is there and the manifest is not whole: the state a
      // run that stopped between creating the roles and granting them leaves.
      // Give the principals what the manifest gives them on what exists (a
      // grant that is already there is unchanged), then check again; a
      // difference that is not a missing grant stays a refusal.
      log('no principal is absent, but the manifest is not whole: granting what it gives them');
      await asAdministratorInPortal(config, async (client) => {
        await grantWhatManifestGives(
          client,
          config,
          names,
          major,
          migrations,
          new Set(PRINCIPALS.filter((p) => p !== 'migratorLogin'))
        );
      });
      const remaining = await readOnlyCheck(lock, config, names, major, migrations);
      if (remaining.length > 0) throw new ProvisionRefused(remaining);
      log('repaired: the server matches the manifest');
      return;
    }
    if (refusals.length > 0) throw new ProvisionRefused(refusals);
    log('pre-check passed: no difference from the manifest but the absent principals');

    // 2. Create the absent principals, their memberships, what the manifest
    //    gives them on what is already there and the connection privilege, in
    //    one transaction: nothing is committed unless all of it is. A login's
    //    password is made here and kept in memory for the probes below;
    //    nothing writes or logs it.
    const given: Partial<Record<Principal, string>> = {
      provisionerLogin: config.provisionerPassword,
      prospectLogin: config.prospectPassword,
      controllerLogin: config.controllerPassword,
      documentsReaderLogin: config.documentsReaderPassword,
      provisioningApiLogin: config.provisioningApiPassword,
      accountMakerLogin: config.accountMakerPassword,
    };
    const passwords = new Map<Principal, string>(
      LOGINS.filter((p) => created.has(p)).map((p) => [
        p,
        (given[p] ?? '') !== '' ? given[p]! : randomBytes(24).toString('base64url'),
      ])
    );
    await asAdministratorInPortal(config, async (client) => {
      for (const principal of PRINCIPALS) {
        if (created.has(principal)) {
          await createPrincipal(client, names, principal, passwords.get(principal));
        }
      }
      await grantMemberships(client, names, created);
      await grantWhatManifestGives(client, config, names, major, migrations, created);
    });
    const made = [...created].map((p) => names[p]).join(', ');
    log(`created ${made}`);
    for (const login of passwords.keys()) {
      log(
        (given[login] ?? '') !== ''
          ? `${names[login]} created with the password it was given`
          : `${names[login]} created with a password no one holds`
      );
    }
    log('granted what the manifest gives the created principals on what exists');

    // 3. The loaded pg_hba rules, observed: every other database refuses every login.
    const others = await lock.query(
      'SELECT datname FROM pg_database WHERE datallowconn AND datname <> $1 ORDER BY 1',
      [config.database]
    );
    const probed = (
      await probeOtherDatabases(
        (others.rows as { datname: string }[]).map((r) => r.datname),
        LOGINS.map((p) => ({
          name: names[p],
          password:
            p === 'migratorLogin' ? config.migratorPassword : (passwords.get(p) ?? PROBE_PASSWORD),
        })),
        options.attempt ?? attemptWith(config)
      )
    ).map((text) => `extra M28: ${text}`);
    if (probed.length > 0) throw new ProvisionRefused(probed, `created ${made}`);
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    lock.release();
    await maintenance.end();
  }

  // 5. The pending migrations and the whole check, as `--migrate-only` does.
  await applyInPortal(config, names, major, migrations, log);
  log('post-check passed: the server matches the manifest');
  log('the created logins were not smoke-tested: only the other databases refused them');
}

/** The refusal of `--migrate-only` when what it needs is not already there. */
export class MigrateRefused extends Error {
  constructor(reason: string) {
    super(`migrate refused: ${reason}`);
    this.name = 'MigrateRefused';
  }
}

/** A wrong password for the probe, sent for a login this run holds no secret for. */
const PROBE_PASSWORD = 'not-the-login-password';

/**
 * Applies the pending migrations, with their manifest grants and the whole
 * check, to a provisioned portal database, as its migrator: no administrator
 * URL, no superuser. It creates no role or database and sets no password, and
 * refuses, naming what is absent. The loaded pg_hba rules are observed the one
 * way a login can: each portal login logs in to every other database and must
 * be refused there (SQLSTATE 28000).
 */
export async function migratePortal(
  config: ProvisionConfig,
  log: (line: string) => void = () => undefined,
  options: ProvisionOptions = {}
): Promise<void> {
  const migrations = options.migrations ?? readMigrations();
  const names = principalNames(
    config.tenantLogin,
    config.ownerLogin,
    config.provisionerLogin,
    config.prospectLogin,
    config.controllerLogin,
    config.documentsReaderLogin,
    config.provisioningApiLogin,
    config.accountMakerLogin,
    config.migratorLogin
  );
  const url = urlFor(config, config.database, config.migratorLogin);
  const attempt = options.attempt ?? attemptWith(config);
  const pre = await withPool(
    url,
    async (pool) => {
      let client: pg.PoolClient;
      try {
        client = await pinned(pool);
      } catch (error) {
        throw new MigrateRefused(
          `cannot connect to database ${config.database} as ${config.migratorLogin} ` +
            `(${sqlState(error) ?? 'no SQLSTATE'}); --migrate-only creates no role and no ` +
            'database, run the full provision first'
        );
      }
      try {
        const server = await client.query(
          "SELECT current_setting('server_version_num')::int / 10000 AS major"
        );
        const { major } = server.rows[0] as { major: number };
        if (!SUPPORTED_MAJORS.includes(major)) {
          throw new Error(`PostgreSQL ${major} is not supported: no committed catalog snapshot`);
        }
        const state = await readState(client, config, names, major, migrations, true);
        const absent = PRINCIPALS.filter((p) => !state.checkpoint.present.has(p));
        if (absent.length > 0) {
          throw new MigrateRefused(
            `role ${absent.map((p) => names[p]).join(', ')} is absent; --migrate-only creates no role, run the full provision first`
          );
        }
        if (state.checkpoint.databaseState !== 'initialised') {
          throw new MigrateRefused(
            `database ${config.database} is ${state.checkpoint.databaseState}, not provisioned; --migrate-only creates no database, run the full provision first`
          );
        }
        const found = await inTransaction(
          client,
          'ISOLATION LEVEL REPEATABLE READ READ ONLY',
          async () => [
            ...(await migratorConnectionProblems(client, names)),
            ...(await check(client, state, true)),
          ]
        );
        const others = await client.query(
          'SELECT datname FROM pg_database WHERE datallowconn AND datname <> $1 ORDER BY 1',
          [config.database]
        );
        // Every login is held to the full provision's rule: refused everywhere but
        // the portal database. A pg_hba refusal ends an attempt before the password
        // is checked (28000); a rule that admits the login fails the check (28P01).
        const probed = await probeOtherDatabases(
          (others.rows as { datname: string }[]).map((r) => r.datname),
          LOGINS.map((p) => ({
            name: names[p],
            password: p === 'migratorLogin' ? config.migratorPassword : PROBE_PASSWORD,
          })),
          attempt
        );
        return {
          lines: [...found, ...probed.map((text) => `extra M28: ${text}`)],
          pending: migrations.length - state.checkpoint.applied.length,
          major,
        };
      } finally {
        client.release();
      }
    },
    config.migratorPassword
  );
  if (pre.lines.length > 0) throw new ProvisionRefused(pre.lines);
  log('pre-check passed: no difference from the manifest');
  if (pre.pending === 0) log('no pending migrations');
  await applyInPortal(config, names, pre.major, migrations, log);
  log('post-check passed: the server matches the manifest');
}

/** The one argument the command accepts. */
export const MIGRATE_ONLY = '--migrate-only';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * The command's whole behaviour, returning its exit code. Every line it prints
 * passes through `redact`, so a driver error that quotes a connection string
 * cannot carry a secret into a log. A refusal prints every difference.
 */
export async function runProvision(
  env: Env,
  argv: readonly string[],
  io: Io,
  read?: Read,
  options: ProvisionOptions = {}
): Promise<number> {
  let config: ProvisionConfig | undefined;
  try {
    const migrateOnly = argv.length === 1 && argv[0] === MIGRATE_ONLY;
    const addPrincipals = argv.length === 1 && argv[0] === ADD_PRINCIPALS;
    config = loadConfig(
      env,
      migrateOnly || addPrincipals ? [] : argv,
      read,
      migrateOnly,
      addPrincipals
    );
    const loaded = config;
    const say = (line: string): void => io.out(redact(line, loaded));
    if (addPrincipals) {
      await addMissingPrincipals(loaded, say, options);
      io.out('portal principals complete');
      return 0;
    }
    if (migrateOnly) {
      await migratePortal(loaded, say, options);
      io.out('portal database migrated');
      return 0;
    }
    await provisionPortal(loaded, say, options);
    io.out('portal database provisioned');
    return 0;
  } catch (error) {
    const safe = config ?? {};
    if (error instanceof ProvisionRefused) {
      for (const line of error.lines) io.err(redact(line, safe));
    }
    const message = error instanceof Error ? error.message : String(error);
    io.err(`provision failed: ${redact(message, safe)}`);
    return 1;
  }
}
