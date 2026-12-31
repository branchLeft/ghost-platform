import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { count, isNotNull } from 'drizzle-orm';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, enterRole } from '../src/db.js';
import { migrateSchema } from '../src/migrate.js';
import { demoRequest, moveApproval, tenantRegister } from '../src/schema.js';
import {
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  createDatabase,
  createFixture,
  dropDatabase,
  newAccount,
  testPool,
  type Fixture,
} from './helpers.js';

// Migration 0032 runs twice without harm, and over a database that holds today's kind of
// data: tenants, a demo's binding, and none of the new tables or the new columns yet.
//
// "Today's database" is built by the real migrator over a copy of the migrations folder whose
// journal stops before 0032 (every migration from 0032 on is cut), into a database of its own;
// then the real migrator runs over the full folder. No DDL is written here.

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 300000);

afterAll(async () => {
  await fx.close();
});

const MIGRATIONS = fileURLToPath(new URL('../drizzle/', import.meta.url));
const MIGRATION_TAG = '0032_controller_fact';
const statements = readFileSync(join(MIGRATIONS, `${MIGRATION_TAG}.sql`), 'utf8')
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.length > 0);

/** Runs the migration file's own statements again, as the file is written. */
async function apply(): Promise<void> {
  for (const statement of statements) await fx.admin.query(statement);
}

/**
 * The grant migration 0055, which is later than 0032, gives the provisioner on move_approval.
 * Running 0032 again drops and recreates that table, and with it that grant, so the test applies
 * 0055's grant on the table again after 0032 and before it compares the grants.
 */
const LATER_GRANTS = readFileSync(join(MIGRATIONS, '0055_demo_reminder.sql'), 'utf8')
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.includes('GRANT') && part.includes('ON "portal"."move_approval"'));

/**
 * A copy of the migrations folder whose journal stops just before 0032: the journal is cut at
 * 0032, and every migration file from 0032 on is removed from the copy.
 */
function migrationsBefore0032(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pre0032-'));
  cpSync(MIGRATIONS, dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.sql') && name >= `${MIGRATION_TAG}.sql`) rmSync(join(dir, name));
  }
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === MIGRATION_TAG)
  );
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

/** Every column privilege of the four logins' roles on the tables the migration touches, as the server says. */
async function grantsSnapshot(): Promise<string[]> {
  const { rows } = await fx.admin.query(
    `SELECT grantee || ' ' || table_name || '.' || column_name || ':' || privilege_type AS g
       FROM information_schema.column_privileges
      WHERE table_schema = 'portal'
        AND table_name IN ('move_approval', 'controller_fact', 'tenant_register', 'demo_slot_binding', 'hostname_register')
        AND grantee IN ('portal_owner', 'portal_controller', 'portal_provisioner', 'portal_tenant', 'portal_prospect')
      ORDER BY 1`
  );
  return rows.map((row) => String(row['g']));
}

class Rollback extends Error {}

/**
 * The register as the migrations before 0032 left it: the columns this test writes or reads, and
 * none of the columns 0032 adds. The shipped table has those, so the ORM would name them in every insert.
 */
const oldTenantRegister = pgSchema('portal').table('tenant_register', {
  tenantId: uuid('tenant_id').primaryKey(),
  zitadelOrgId: text('zitadel_org_id').notNull(),
  kind: text('kind').notNull(),
  accountId: uuid('account_id').notNull(),
});

describe('migration 0032', () => {
  it('run again changes nothing: the same grants, the same rows', async () => {
    const before = await grantsSnapshot();
    const [tenantsBefore] = await fx.adminDb.select({ n: count() }).from(tenantRegister);
    await apply();
    await apply();
    for (const statement of LATER_GRANTS) await fx.admin.query(statement);
    expect(await grantsSnapshot()).toEqual(before);
    const [tenantsAfter] = await fx.adminDb.select({ n: count() }).from(tenantRegister);
    expect(tenantsAfter).toEqual(tenantsBefore);
  });

  it("applies over a database holding today's data, and leaves every old row as it was", async () => {
    const preDatabase = `portal_fixture_pre0032_${randomUUID().slice(0, 8)}`;
    await createDatabase(fx.admin, preDatabase);
    const pre = testPool(preDatabase, undefined, undefined, 2);
    const preMigrations = migrationsBefore0032();
    try {
      // Today's database: every migration before 0032, and none of the new tables or the new column.
      await migrateSchema(pre, {
        migrationsFolder: preMigrations,
        migrationsTable: '__pre0032_migrations',
      });
      const db = connect(pre);
      const extra = randomUUID();
      const accountA = await newAccount(db, ORG_A);
      const accountB = await newAccount(db, ORG_B);
      const accountExtra = await newAccount(db, `org-${extra}`);
      await db.insert(oldTenantRegister).values([
        { tenantId: TENANT_A, zitadelOrgId: ORG_A, kind: 'REAL', accountId: accountA },
        { tenantId: TENANT_B, zitadelOrgId: ORG_B, kind: 'DEMO', accountId: accountB },
        { tenantId: extra, zitadelOrgId: `org-${extra}`, kind: 'REAL', accountId: accountExtra },
      ]);
      const oldColumns = {
        tenantId: oldTenantRegister.tenantId,
        kind: oldTenantRegister.kind,
        zitadelOrgId: oldTenantRegister.zitadelOrgId,
      };
      const before = await db
        .select(oldColumns)
        .from(oldTenantRegister)
        .orderBy(oldTenantRegister.tenantId);
      expect(before.length).toBeGreaterThanOrEqual(3);

      // The real migrator, over the full folder: applies 0032 and what follows it.
      await migrateSchema(pre, { migrationsTable: '__pre0032_migrations' });

      const after = await db
        .select(oldColumns)
        .from(oldTenantRegister)
        .orderBy(oldTenantRegister.tenantId);
      expect(after).toEqual(before);
      const [promotions] = await db
        .select({ n: count() })
        .from(tenantRegister)
        .where(isNotNull(tenantRegister.promotionId));
      expect(promotions).toEqual({ n: 0 });
      // Both seeded tenants of the fixture are still there, and the owner can approve for one.
      expect(after.map((row) => row.tenantId)).toEqual(
        expect.arrayContaining([TENANT_A, TENANT_B])
      );
    } finally {
      await pre.end();
      await dropDatabase(fx.admin, preDatabase);
      rmSync(preMigrations, { recursive: true, force: true });
    }

    // The tenant came from a demo; an approval names that demo and no other. Schema-level grants
    // come from provisioning, not the migrations, so the owner's insert runs on the provisioned
    // fixture, which holds the same schema as the migrated database above.
    const extraTenant = randomUUID();
    const demo = randomUUID();
    const accountDemo = await newAccount(fx.adminDb, `org-${extraTenant}`);
    await fx.adminDb.insert(demoRequest).values({
      demoId: demo,
      verifiedSubject: demo,
      verifiedAddress: `${demo}@example.invalid`,
      publicationName: 'PUBLICATION_NAME',
      newToGhost: false,
      outletType: 'local-news',
      consentWording: 'CONSENT_CONTACT_WORDING',
      explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
    });
    await fx.adminDb.insert(tenantRegister).values({
      tenantId: extraTenant,
      zitadelOrgId: `org-${extraTenant}`,
      kind: 'REAL',
      accountId: accountDemo,
      demoId: demo,
    });
    try {
      await fx.adminDb.transaction(async (tx) => {
        await enterRole(tx, 'portal_owner');
        await tx.insert(moveApproval).values({
          approvalId: randomUUID(),
          requestId: randomUUID(),
          tenantId: extraTenant,
          demoId: demo,
          consentId: randomUUID(),
          consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
          consentWordingVersion: 'w',
          approvedAt: new Date('2026-12-21T10:00:00Z'),
          expiresAt: new Date('2026-12-22T10:00:00Z'),
          state: 'live',
        });
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
});
