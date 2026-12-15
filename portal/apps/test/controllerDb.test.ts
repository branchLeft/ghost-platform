import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  CONTROLLER_LOGIN,
  FIXTURE_DATABASE,
  LOGIN_PASSWORD,
  TENANT_A,
  TENANT_B,
  type Fixture,
  createFixture,
  seedApproval,
} from '../../data/test/helpers.js';
import { openPortalPool } from '../../../services/provisioning-controller/src/dbConfig.js';
import {
  DbApprovalLedger,
  DbRegisterReader,
  PortalDatabaseError,
  PortalDbReader,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { planOnboarding } from '../../../services/provisioning-controller/src/planOnboarding.js';
import { invalidFields } from '../../../services/provisioning-controller/src/validate.js';
import { MUTANT_DIR, clearMutants } from './sourceSabotage.js';

// The controller's database adapter against the real portal database: the ledger and the
// register it reads through its two ports, as the controller's own login, on a database the
// provisioning command built. What it reads is what the owner's role wrote; what it may not read
// or write is refused by the role, and the adapter itself drops to that role whatever the login
// holds (proven by sabotage: a copy that does not drop is red on the same check).

const CONTROLLER_SRC = fileURLToPath(
  new URL('../../../services/provisioning-controller/src/', import.meta.url)
);
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const DEPARTURE_APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const DIGEST = `sha256:${'a'.repeat(64)}`;

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  clearMutants();
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app1', slot: 7 }, 'rob');
  await owner.setProvisioningFacts(
    TENANT_A,
    {
      appHostPort: 3101,
      appHostUid: 20003,
      stateFolder: 'Kq3vTt9sZpX1',
      mediaFolder: 'media-opaque-91',
      mediaBucket: 'bucket-opaque-1',
      imageDigest: DIGEST,
      mediaMode: 's3',
      mailEnabled: false,
    },
    'rob'
  );
  await seedApproval(owner, {
    approvalId: APPROVAL_ID,
    tenantId: TENANT_A,
    approvedAt: new Date('2026-12-04T10:00:00Z'),
    scopes: ['setup', 'web-address', 'first-deploy'],
  });
  await seedApproval(owner, {
    approvalId: DEPARTURE_APPROVAL_ID,
    tenantId: TENANT_A,
    approvedAt: new Date('2026-12-04T11:00:00Z'),
    scopes: ['departure'],
  });
  // The tenant's name is its slug. It is set at registration; the fixture names its real tenant here.
  await fx.admin.query(
    `UPDATE portal.tenant_register SET tenant_name = 'placeholder-alpha' WHERE tenant_id = $1`,
    [TENANT_A]
  );
  for (const fqdn of ['b-blog.example.org', 'a-blog.example.org']) {
    await fx.admin.query(
      `INSERT INTO portal.connected_domain (fqdn, tenant_id, connected_at) VALUES ($1, $2, now())`,
      [fqdn, TENANT_A]
    );
  }
}, 60000);

afterAll(async () => {
  await fx.close();
  clearMutants();
});

const reader = () => new PortalDbReader(fx.controller as unknown as SqlPool);

describe('the approval ledger reads the owner’s approvals as the controller’s login', () => {
  it('finds an approval with its tenant, time and scopes', async () => {
    expect(await new DbApprovalLedger(reader()).find(APPROVAL_ID)).toEqual({
      approvalId: APPROVAL_ID,
      tenantId: TENANT_A,
      approvedAt: '2026-12-04T10:00:00.000Z',
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
    expect((await new DbApprovalLedger(reader()).find(DEPARTURE_APPROVAL_ID))?.scopes).toEqual([
      'departure',
    ]);
  });

  it('answers undefined for an approval that is not on record, and for an id no approval can have', async () => {
    const ledger = new DbApprovalLedger(reader());
    expect(await ledger.find('66666666-6666-4666-8666-666666666666')).toBeUndefined();
    expect(await ledger.find('not-a-uuid')).toBeUndefined();
    expect(await ledger.find("x'; DROP TABLE portal.approval; --")).toBeUndefined();
  });

  it('reads the id however its hex is cased', async () => {
    expect(await new DbApprovalLedger(reader()).find(APPROVAL_ID.toUpperCase())).toBeDefined();
  });
});

describe('the register reader reads the controller’s facts and the connected domains', () => {
  it('returns the entry the plan takes, its names in order and its slot named from the placement', async () => {
    const entry = await new DbRegisterReader(reader()).read(TENANT_A);
    expect(entry).toEqual({
      tenantId: TENANT_A,
      mediaFolder: 'media-opaque-91',
      stateFolder: 'Kq3vTt9sZpX1',
      mediaBucket: 'bucket-opaque-1',
      appHostSlot: 'app1-7',
      hostnames: ['a-blog.example.org', 'b-blog.example.org'],
      mail: false,
      backups: true,
      mediaMode: 's3',
      imageDigest: DIGEST,
      slug: 'placeholder-alpha',
    });
    expect(invalidFields(entry!)).toEqual([]);
  });

  it('leaves an unset fact to the controller’s own check, which names it', async () => {
    const entry = await new DbRegisterReader(reader()).read(TENANT_B);
    expect(entry).toMatchObject({ tenantId: TENANT_B, appHostSlot: '', hostnames: [] });
    expect(entry).not.toHaveProperty('imageDigest');
    expect(entry).not.toHaveProperty('slug');
    expect(invalidFields(entry!)).toEqual(
      expect.arrayContaining(['mediaFolder', 'stateFolder', 'mediaBucket', 'appHostSlot'])
    );
    // The host's port and uid are not the register's to judge: the app host allocates them.
    expect(invalidFields(entry!)).not.toContain('appHostPort');
    expect(invalidFields(entry!)).not.toContain('appHostUid');
  });

  it('answers undefined for a tenant that is not registered and for an id that is not a uuid', async () => {
    const register = new DbRegisterReader(reader());
    expect(await register.read('77777777-7777-4777-8777-777777777777')).toBeUndefined();
    expect(await register.read('blog')).toBeUndefined();
  });
});

describe('a plan forms from database rows alone', () => {
  it('plans the onboarding from the approval and the register in the database, with no file read', async () => {
    const plan = await planOnboarding(APPROVAL_ID, {
      approvals: new DbApprovalLedger(reader()),
      register: new DbRegisterReader(reader()),
    });
    expect(plan.tenantId).toBe(TENANT_A);
    expect(plan.steps.length).toBeGreaterThan(0);
  });

  it('refuses a tenant whose facts are unset, naming the fields, as it does for a file entry', async () => {
    await seedApproval(owner, {
      approvalId: '88888888-8888-4888-8888-888888888888',
      tenantId: TENANT_B,
      approvedAt: new Date('2026-12-04T12:00:00Z'),
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
    await expect(
      planOnboarding('88888888-8888-4888-8888-888888888888', {
        approvals: new DbApprovalLedger(reader()),
        register: new DbRegisterReader(reader()),
      })
    ).rejects.toThrow(/mediaFolder.*appHostSlot/);
  });
});

describe('the pool the run configuration opens', () => {
  it('connects as the controller’s login from a password file and reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'controller-db-'));
    try {
      const passwordFile = join(dir, 'login');
      writeFileSync(passwordFile, `${LOGIN_PASSWORD}\n`);
      chmodSync(passwordFile, 0o600);
      const url = new URL(process.env['PORTAL_TEST_DATABASE_URL'] ?? '');
      const opened = await openPortalPool({
        host: url.hostname,
        port: Number(url.port),
        name: FIXTURE_DATABASE,
        user: CONTROLLER_LOGIN,
        passwordFile,
        tls: undefined,
      });
      try {
        const found = await new DbApprovalLedger(new PortalDbReader(opened.pool)).find(APPROVAL_ID);
        expect(found?.tenantId).toBe(TENANT_A);
      } finally {
        await opened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is refused a wrong password as a PortalDatabaseError that names no host and no password', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'controller-db-'));
    try {
      const passwordFile = join(dir, 'login');
      writeFileSync(passwordFile, 'not-the-password\n');
      chmodSync(passwordFile, 0o600);
      const url = new URL(process.env['PORTAL_TEST_DATABASE_URL'] ?? '');
      const opened = await openPortalPool({
        host: url.hostname,
        port: Number(url.port),
        name: FIXTURE_DATABASE,
        user: CONTROLLER_LOGIN,
        passwordFile,
        tls: undefined,
      });
      try {
        const error = await new DbApprovalLedger(new PortalDbReader(opened.pool))
          .find(APPROVAL_ID)
          .then(
            () => undefined,
            (e: unknown) => e
          );
        expect(error).toBeInstanceOf(PortalDatabaseError);
        const text = String((error as Error).message);
        expect(text).not.toContain('not-the-password');
        expect(text).not.toContain(url.hostname);
      } finally {
        await opened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The role boundary. The adapter's connection is made on a login that holds more than the
// controller role: all five portal roles, inheriting them and bypassing row-level policies. Every
// statement below must be refused through the adapter, because the adapter drops to
// `portal_controller` and reads in a read-only transaction. The sabotage is the adapter's own
// source with the one line that drops the role removed: the same check goes red.
const FORBIDDEN: readonly string[] = [
  `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES ('99999999-9999-4999-8999-999999999999', '${TENANT_A}', now(), ARRAY['setup'])`,
  `UPDATE portal.tenant_register SET app_host_port = 4000`,
  `DELETE FROM portal.approval`,
  'SELECT zitadel_org_id FROM portal.tenant_register',
  'SELECT account_id FROM portal.tenant_register',
  'SELECT * FROM portal.tenant_register',
  'SELECT * FROM portal.account',
  'SELECT connected_at FROM portal.connected_domain',
  'SELECT * FROM portal.tenant_billing',
];

type Read = <T>(work: (query: (text: string) => Promise<unknown>) => Promise<T>) => Promise<T>;

/** True when every forbidden statement is refused when run through `read`. */
async function boundaryHolds(read: Read): Promise<boolean> {
  for (const statement of FORBIDDEN) {
    try {
      await read((query) => query(statement));
      return false;
    } catch {
      // refused: the boundary held for this statement
    }
  }
  // And the reads the role does hold still work through the same path.
  await read((query) => query('SELECT approval_id FROM portal.approval LIMIT 1'));
  return true;
}

const dualPool = (): SqlPool => fx.dual as unknown as SqlPool;

describe('the adapter holds the role boundary whatever its login holds', () => {
  it('GREEN: through the adapter, a login holding every portal role is refused each forbidden statement', async () => {
    const adapter = new PortalDbReader(dualPool());
    expect(await boundaryHolds((work) => adapter.read(work))).toBe(true);
  });

  it('the login itself is not what holds it: the same statements run on the login directly succeed', async () => {
    const result = await fx.dual.query('SELECT zitadel_org_id FROM portal.tenant_register');
    expect(result.rows.length).toBeGreaterThan(0);
  });

  it('RED: an adapter that does not drop to the controller role is let through on the same check', async () => {
    const original = readFileSync(`${CONTROLLER_SRC}dbReaders.ts`, 'utf8');
    const drop = 'await session.query(`SET LOCAL ROLE ${CONTROLLER_ROLE}`);';
    expect(original.split(drop)).toHaveLength(2);
    const mutated = original
      .replace(drop, '')
      .replace(/from '\.\/([^']+)'/g, (_m, file: string) => `from '${CONTROLLER_SRC}${file}'`);
    const file = `${MUTANT_DIR}dbReadersNoRole.ts`;
    const { mkdirSync } = await import('node:fs');
    mkdirSync(MUTANT_DIR, { recursive: true });
    writeFileSync(file, mutated);
    const broken = (await import(/* @vite-ignore */ file)) as {
      PortalDbReader: typeof PortalDbReader;
    };
    const adapter = new broken.PortalDbReader(dualPool());
    expect(await boundaryHolds((work) => adapter.read(work))).toBe(false);
  });

  it('RED: with the read-only transaction removed, a write the role could make is let through', async () => {
    // The role itself holds no write; this shows the transaction is a second, separate wall:
    // on a login that may write, the adapter without it writes.
    const original = readFileSync(`${CONTROLLER_SRC}dbReaders.ts`, 'utf8');
    const readOnly = "await session.query('BEGIN READ ONLY');";
    expect(original.split(readOnly)).toHaveLength(2);
    const dropRole = 'await session.query(`SET LOCAL ROLE ${CONTROLLER_ROLE}`);';
    const mutated = original
      .replace(readOnly, "await session.query('BEGIN');")
      .replace(dropRole, 'await session.query(`SET LOCAL ROLE portal_owner`);')
      .replace(/from '\.\/([^']+)'/g, (_m, file: string) => `from '${CONTROLLER_SRC}${file}'`);
    const file = `${MUTANT_DIR}dbReadersWritable.ts`;
    const { mkdirSync } = await import('node:fs');
    mkdirSync(MUTANT_DIR, { recursive: true });
    writeFileSync(file, mutated);
    const broken = (await import(/* @vite-ignore */ file)) as {
      PortalDbReader: typeof PortalDbReader;
    };
    const adapter = new broken.PortalDbReader(dualPool());
    // As the owner role without a read-only transaction the forbidden write is accepted.
    await expect(
      adapter.read((query) =>
        query(
          `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES ('99999999-9999-4999-8999-999999999998', '${TENANT_A}', now(), ARRAY['setup'])`
        )
      )
    ).resolves.toBeDefined();
    // The real adapter refuses the same statement on the same login.
    await expect(
      new PortalDbReader(dualPool()).read((query) =>
        query(
          `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES ('99999999-9999-4999-8999-999999999997', '${TENANT_A}', now(), ARRAY['setup'])`
        )
      )
    ).rejects.toBeInstanceOf(PortalDatabaseError);
  });
});

describe('a failure is a PortalDatabaseError that names the SQLSTATE and nothing else', () => {
  it('names the SQLSTATE and never the database’s own message', async () => {
    const error = await reader()
      .read((query) => query('SELECT zitadel_org_id FROM portal.tenant_register'))
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(PortalDatabaseError);
    expect((error as PortalDatabaseError).code).toBe('42501');
    expect((error as Error).message).not.toContain('zitadel_org_id');
  });
});
