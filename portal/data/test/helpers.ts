import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq, like, ne, notLike, sql } from 'drizzle-orm';
import pg from 'pg';
import { parseApproval } from '../src/approvals.js';
import { recordApprovalIn } from '../src/approvalWrite.js';
import { connect, type PortalDb, type Tx } from '../src/db.js';
import { migrateSchema } from '../src/migrate.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { account, tenantRegister } from '../src/schema.js';
import { connectionOptions, provisionPortal } from '../provision/provisionPortal.js';
import { scramVerifier } from '../provision/scram.js';

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];

// Fixed names: the test server's pg_hba.conf names this database and these
// logins, and the provisioning command requires that no rule lets a portal
// login reach any other database.
export const FIXTURE_DATABASE = 'portal_fixture';
const TENANT_LOGIN = 'portal_test_tenant_login';
export const OWNER_LOGIN = 'portal_test_owner_login';
const PROVISIONER_LOGIN = 'portal_test_provisioner_login';
const PROSPECT_LOGIN = 'portal_test_prospect_login';
export const CONTROLLER_LOGIN = 'portal_test_controller_login';
const DOCUMENTS_READER_LOGIN = 'portal_test_documents_reader_login';
export const PROVISIONING_API_LOGIN = 'portal_test_provisioning_api_login';
export const PROVISIONING_API_ROLE = 'portal_provisioning_api';
const MIGRATOR_LOGIN = 'portal_test_migrator_login';
const DUAL_LOGIN = 'portal_test_dual_login';
export const LOGIN_PASSWORD = 'test-only-not-a-secret';

export const TENANT_A = '11111111-1111-4111-8111-111111111111';
export const TENANT_B = '22222222-2222-4222-8222-222222222222';
export const ORG_A = 'org-a';
export const ORG_B = 'org-b';

export interface Fixture {
  /** Connected as the database's owner; applies migrations and fixtures. */
  admin: pg.Pool;
  /** The same connection through the ORM, for seeding rows. */
  adminDb: PortalDb;
  /** Connected as a login that is a member of `portal_tenant` alone. */
  tenant: pg.Pool;
  /** Connected as a login that is a member of `portal_owner` alone. */
  owner: pg.Pool;
  /** Connected as a login that is a member of `portal_provisioner` alone. */
  provisioner: pg.Pool;
  /** Connected as a login that is a member of `portal_prospect` alone. */
  prospect: pg.Pool;
  /** Connected as a login that is a member of `portal_controller` alone. */
  controller: pg.Pool;
  /** Connected as a login that is a member of `portal_documents_reader` alone. */
  documentsReader: pg.Pool;
  /** Connected as the provisioning API's login, a member of `portal_provisioning_api` alone (read-only). */
  provisioningApi: pg.Pool;
  /** A login that holds both roles and can itself bypass row-level policies. */
  dual: pg.Pool;
  close(): Promise<void>;
}

/** An account for an identity organisation, as a registration creates one; returns its id. */
export async function newAccount(db: PortalDb, identityOrgId: string): Promise<string> {
  const [row] = await db
    .insert(account)
    .values({ identityOrgId })
    .returning({ accountId: account.accountId });
  if (row === undefined) throw new Error('the account insert returned no row');
  return row.accountId;
}

/**
 * A sign-up as `accept_signup` leaves one, under a tenant id the test chooses, dated `age` ago
 * (an interval such as '45 days'): unapproved, unplaced, holding the placeholder organisation.
 */
export async function makeLapsedSignup(fx: Fixture, tenantId: string, age: string): Promise<void> {
  const key = createHash('sha256').update(`lapsed-${tenantId}`, 'utf8').digest('hex');
  await fx.admin.query(
    `WITH a AS (
       INSERT INTO portal.account (identity_org_id, signup_key) VALUES ($1, $2) RETURNING account_id)
     INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id, created_at)
     SELECT $3::uuid, $1, 'REAL', $4, a.account_id, now() - $5::interval FROM a`,
    [`pending:${key}`, key, tenantId, `lapsing-${tenantId.slice(0, 8)}`, age]
  );
}

/** Whether the register holds a row for this tenant. */
export async function registerHolds(fx: Fixture, tenantId: string): Promise<boolean> {
  const result = await fx.admin.query(
    'SELECT count(*)::int AS n FROM portal.tenant_register WHERE tenant_id = $1',
    [tenantId]
  );
  return (result.rows[0] as { n: number }).n === 1;
}

/**
 * Writes one approval to the ledger as the owner role, with none of the approval checks: for a
 * test that needs a ledger row and is not about the checks. The console has no such way in.
 */
export function seedApproval(
  owner: { run<T>(work: (tx: Tx) => Promise<T>): Promise<T> },
  input: Parameters<typeof parseApproval>[0]
): Promise<Awaited<ReturnType<typeof recordApprovalIn>>['approval']> {
  return owner.run(async (tx) => (await recordApprovalIn(tx, parseApproval(input))).approval);
}

/** Gives the fixture's real tenant, which is registered with no name, a name: an approval needs one. */
export async function nameTenant(fx: Fixture, tenantId: string, name: string): Promise<void> {
  await fx.adminDb
    .update(tenantRegister)
    .set({ tenantName: name })
    .where(eq(tenantRegister.tenantId, tenantId));
}

/** The tenant that holds a name in the register. */
export async function tenantNamed(fx: Fixture, name: string): Promise<string> {
  const [row] = await fx.adminDb
    .select({ tenantId: tenantRegister.tenantId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantName, name));
  if (row === undefined) throw new Error(`no tenant is named ${name}`);
  return row.tenantId;
}

/**
 * Replaces a sign-up's mark with an erased one, as erasure does, so it matches no person. The
 * account's identity organisation is erased with its last tenant, as the erasure function does
 * (0036), so the organisation no longer names a live account.
 */
export async function markErased(fx: Fixture, tenantId: string): Promise<void> {
  const mine = eq(tenantRegister.tenantId, tenantId);
  const [row] = await fx.adminDb
    .select({ mark: tenantRegister.zitadelOrgId, accountId: tenantRegister.accountId })
    .from(tenantRegister)
    .where(mine);
  if (!row?.mark.startsWith('pending:')) throw new Error('the tenant holds no sign-up mark');
  await fx.adminDb
    .update(tenantRegister)
    .set({ zitadelOrgId: row.mark.replace('pending:', 'erased:') })
    .where(mine);
  const [live] = await fx.adminDb
    .select({ tenantId: tenantRegister.tenantId })
    .from(tenantRegister)
    .where(
      and(
        eq(tenantRegister.accountId, row.accountId),
        ne(tenantRegister.tenantId, tenantId),
        notLike(tenantRegister.zitadelOrgId, 'erased:%')
      )
    )
    .limit(1);
  if (live !== undefined) return;
  await fx.adminDb
    .update(account)
    .set({ identityOrgId: sql`'erased:' || ${account.accountId}::text` })
    .where(and(eq(account.accountId, row.accountId), like(account.identityOrgId, 'pending:%')));
}

/**
 * Links a tenant a test registered directly to a trial of its own, as the database links a
 * sign-up to the prospect's live demo: an approval promotes that trial. Returns the trial's id.
 * A test of the link itself goes through the production writers instead (`signUpFromTrial`).
 */
export async function linkTrial(fx: Fixture, tenantId: string): Promise<string> {
  const { demoId } = await new ProspectDb(fx.prospect).submit(trialRequest(`trial-${tenantId}`));
  await fx.adminDb
    .update(tenantRegister)
    .set({ demoId })
    .where(eq(tenantRegister.tenantId, tenantId));
  return demoId;
}

/**
 * Brings a trial to LIVE in `slot`, as the lifecycle worker does: the hold can be written only for a
 * LIVE or EXTENDED demo (migration 0040), so a test that presses for an upgrade needs one.
 */
export async function makeLive(fx: Fixture, demoId: string, slot: number): Promise<void> {
  const provisioner = new ProvisionerDb(fx.provisioner);
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.bindSlot(demoId, slot);
  await provisioner.transition(demoId, 'LIVE');
}

/** A trial linked to a tenant, and LIVE in `slot`. Returns the trial's id. */
export async function liveTrialOf(fx: Fixture, tenantId: string, slot: number): Promise<string> {
  const demoId = await linkTrial(fx, tenantId);
  await makeLive(fx, demoId, slot);
  return demoId;
}

/** Makes the fixture's demo slot what a prospect is after signing up: a `REAL` tenant with a trial. */
export async function afterSignUp(fx: Fixture, tenantId: string): Promise<string> {
  await fx.adminDb
    .update(tenantRegister)
    .set({ kind: 'REAL' })
    .where(eq(tenantRegister.tenantId, tenantId));
  return linkTrial(fx, tenantId);
}

export const trialRequest = (verifiedSubject: string) => ({
  verifiedSubject,
  verifiedAddress: `${randomUUID()}@example.invalid`,
  publicationName: 'PUBLICATION_NAME',
  newToGhost: false,
  outletType: 'local-news',
  consentWording: 'CONSENT_CONTACT_WORDING',
  explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
});

/**
 * A customer made the way the product makes one, with nothing handed in: the prospect's login
 * records the request, the lifecycle worker's login brings the demo to LIVE in `slot` (and on to
 * EXTENDED, if asked), and the same verified subject signs up under `name`. The link between the
 * two is the database's own.
 */
export async function signUpFromTrial(
  fx: Fixture,
  slot: number,
  name: string,
  subject = `subject-${randomUUID()}`,
  trial: 'LIVE' | 'EXTENDED' = 'LIVE'
): Promise<{
  readonly tenantId: string;
  readonly demoId: string;
  readonly label: string;
  /** The person's own sign-in: what they signed up as, and sign in to the portal as. */
  readonly subject: string;
}> {
  const prospect = new ProspectDb(fx.prospect);
  const provisioner = new ProvisionerDb(fx.provisioner);
  const { demoId } = await prospect.submit(trialRequest(subject));
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const label = await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.bindSlot(demoId, slot);
  await provisioner.transition(demoId, 'LIVE');
  if (trial === 'EXTENDED') await provisioner.extend(demoId);
  await prospect.signUp(subject, name);
  const [row] = await fx.adminDb
    .select({ tenantId: tenantRegister.tenantId, demoId: tenantRegister.demoId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantName, name));
  if (row === undefined || row.demoId !== demoId) {
    throw new Error('the sign-up was not linked to its trial');
  }
  return { tenantId: row.tenantId, demoId, label, subject };
}

/** The deepest message in an error's cause chain: the database's own, under the ORM's wrapper. */
export function rootMessage(error: unknown): string {
  let current = error as { message?: string; cause?: unknown };
  while (typeof current.cause === 'object' && current.cause !== null) {
    current = current.cause as { message?: string; cause?: unknown };
  }
  return current.message ?? String(error);
}

/** The error a promise rejects with; fails the test if it resolves. */
export async function rejection(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  throw new Error('the call was not refused');
}

/** The test server's URL for `database`, as `user` when given, with no password in it. */
export function testUrl(database: string, user?: string): string {
  if (ADMIN_URL === undefined) {
    throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  if (user !== undefined) {
    url.username = user;
    url.password = '';
  }
  return url.toString();
}

/** A pool on the test server; a login's password is passed raw, never in a URL. */
export function testPool(database: string, user?: string, password?: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ ...connectionOptions(testUrl(database, user), password), max });
  // A closing socket can still report an error after `end()` resolves.
  pool.on('error', () => undefined);
  return pool;
}

const FIXTURE_MIGRATIONS = fileURLToPath(new URL('./drizzle/', import.meta.url));

/** An empty database on the test server, for a test that builds its own schema state. The caller drops it. */
export async function createDatabase(admin: pg.Pool, name: string): Promise<void> {
  await admin.query(`CREATE DATABASE "${name}"`);
}

/** Retries: `Pool.end()` resolves before the server has seen every socket close. */
export async function dropDatabase(admin: pg.Pool, name: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/**
 * A fresh database on the cluster named by PORTAL_TEST_DATABASE_URL, built by
 * the provisioning command, holding two tenants in the register. A missing
 * URL fails the suite rather than skipping it: isolation proven against
 * nothing is not proven.
 */
export async function createFixture(): Promise<Fixture> {
  const database = FIXTURE_DATABASE;
  const bootstrap = testPool('postgres', undefined, undefined, 1);
  // A fixture left behind by an interrupted run would make the command refuse.
  await dropDatabase(bootstrap, database);
  for (const login of [
    TENANT_LOGIN,
    OWNER_LOGIN,
    PROVISIONER_LOGIN,
    PROSPECT_LOGIN,
    CONTROLLER_LOGIN,
    DOCUMENTS_READER_LOGIN,
    PROVISIONING_API_LOGIN,
    MIGRATOR_LOGIN,
    DUAL_LOGIN,
  ]) {
    await bootstrap.query(`DROP ROLE IF EXISTS "${login}"`);
  }
  // The database under test is the one the provisioning command builds: the
  // roles, the migrations, the grants and the two logins all come from it, so
  // the isolation suite proves what an operator would get, not a second copy.
  await provisionPortal({
    adminUrl: testUrl('postgres'),
    migratorUrl: '',
    database,
    tenantLogin: TENANT_LOGIN,
    tenantPassword: LOGIN_PASSWORD,
    ownerLogin: OWNER_LOGIN,
    ownerPassword: LOGIN_PASSWORD,
    provisionerLogin: PROVISIONER_LOGIN,
    provisionerPassword: LOGIN_PASSWORD,
    prospectLogin: PROSPECT_LOGIN,
    prospectPassword: LOGIN_PASSWORD,
    controllerLogin: CONTROLLER_LOGIN,
    controllerPassword: LOGIN_PASSWORD,
    documentsReaderLogin: DOCUMENTS_READER_LOGIN,
    documentsReaderPassword: LOGIN_PASSWORD,
    provisioningApiLogin: PROVISIONING_API_LOGIN,
    provisioningApiPassword: LOGIN_PASSWORD,
    migratorLogin: MIGRATOR_LOGIN,
    migratorPassword: LOGIN_PASSWORD,
  });
  // Test-only additions after the command has run: a login holding both roles
  // that bypasses row-level policies and, unlike the command's logins,
  // inherits them (role.test.ts shows what it could read without the switch),
  // and the fixture tables with their grants.
  await bootstrap.query(
    `CREATE ROLE "${DUAL_LOGIN}" LOGIN INHERIT BYPASSRLS PASSWORD '${scramVerifier(LOGIN_PASSWORD)}'`
  );
  await bootstrap.query(`GRANT CONNECT ON DATABASE "${database}" TO "${DUAL_LOGIN}"`);

  const admin = testPool(database);
  await migrateSchema(admin, {
    migrationsFolder: FIXTURE_MIGRATIONS,
    migrationsTable: '__fixture_migrations',
  });
  await admin.query('GRANT USAGE ON SCHEMA portal_test TO portal_tenant, portal_owner');
  await admin.query('GRANT SELECT, INSERT ON portal_test.note TO portal_tenant');
  await admin.query('GRANT SELECT ON portal_test.leaky TO portal_tenant');
  await admin.query('GRANT SELECT ON portal_test.note, portal_test.leaky TO portal_owner');
  await admin.query(
    `GRANT portal_tenant, portal_owner, portal_provisioner, portal_prospect, portal_controller, portal_documents_reader TO "${DUAL_LOGIN}"`
  );

  const adminDb = connect(admin);
  const accountA = await newAccount(adminDb, ORG_A);
  const accountB = await newAccount(adminDb, ORG_B);
  await adminDb.insert(tenantRegister).values([
    // Tenant A is a real tenant and tenant B is a demo slot.
    { tenantId: TENANT_A, zitadelOrgId: ORG_A, kind: 'REAL', accountId: accountA },
    { tenantId: TENANT_B, zitadelOrgId: ORG_B, kind: 'DEMO', accountId: accountB },
  ]);

  const tenant = testPool(database, TENANT_LOGIN, LOGIN_PASSWORD, 1);
  const owner = testPool(database, OWNER_LOGIN, LOGIN_PASSWORD);
  const provisioner = testPool(database, PROVISIONER_LOGIN, LOGIN_PASSWORD);
  const prospect = testPool(database, PROSPECT_LOGIN, LOGIN_PASSWORD);
  const controller = testPool(database, CONTROLLER_LOGIN, LOGIN_PASSWORD);
  const documentsReader = testPool(database, DOCUMENTS_READER_LOGIN, LOGIN_PASSWORD);
  const provisioningApi = testPool(database, PROVISIONING_API_LOGIN, LOGIN_PASSWORD);
  const dual = testPool(database, DUAL_LOGIN, LOGIN_PASSWORD, 1);
  return {
    admin,
    adminDb,
    tenant,
    owner,
    provisioner,
    prospect,
    controller,
    documentsReader,
    provisioningApi,
    dual,
    async close() {
      await Promise.all([
        tenant.end(),
        owner.end(),
        provisioner.end(),
        prospect.end(),
        controller.end(),
        documentsReader.end(),
        provisioningApi.end(),
        dual.end(),
        admin.end(),
      ]);
      await dropDatabase(bootstrap, database);
      // The portal roles are shared by the whole cluster, and the provisioning
      // command refuses a portal role held by a login it did not make, so a
      // fixture's logins go with its database.
      for (const login of [
        TENANT_LOGIN,
        OWNER_LOGIN,
        PROVISIONER_LOGIN,
        PROSPECT_LOGIN,
        CONTROLLER_LOGIN,
        DOCUMENTS_READER_LOGIN,
        PROVISIONING_API_LOGIN,
        MIGRATOR_LOGIN,
        DUAL_LOGIN,
      ]) {
        await bootstrap.query(`DROP ROLE IF EXISTS "${login}"`);
      }
      await bootstrap.end();
    },
  };
}
