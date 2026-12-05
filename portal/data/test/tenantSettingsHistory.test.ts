import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import {
  DemoHasNoTierError,
  HISTORY_FIELDS,
  InvalidTenantSettingError,
  OwnerDb,
  PLACEMENT_RINGS,
  PlacementTakenError,
  SettingTenantNotRegisteredError,
  type HistoryEntry,
} from '../src/owner/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import * as schema from '../src/schema.js';
import { bind, enterRole } from '../src/db.js';
import {
  TENANT_A,
  TENANT_B,
  createFixture,
  rejection,
  rootMessage,
  type Fixture,
} from './helpers.js';

const scopeA = bindTenant(TENANT_A);
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const TENANT_LOGIN = 'portal_test_tenant_login';
const OWNER_LOGIN = 'portal_test_owner_login';

let fixture: Fixture;
let owner: OwnerDb;
let tenant: TenantDb;

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  tenant = new TenantDb(fixture.tenant);
});

afterAll(async () => {
  await fixture.close();
});

/** What the history holds for a tenant, read as the database's owner, oldest first. */
const stored = async (tenantId: string) =>
  fixture.adminDb
    .select()
    .from(schema.tenantHistory)
    .where(eq(schema.tenantHistory.tenantId, tenantId))
    .orderBy(asc(schema.tenantHistory.changedAt), asc(schema.tenantHistory.historyId));

/** The rows a change adds: the history after, less what was there before. */
async function added(tenantId: string, change: () => Promise<unknown>) {
  const before = (await stored(tenantId)).length;
  await change();
  return (await stored(tenantId)).slice(before);
}

/** What a tenant's row holds from the start: the federation switch is off and the three controller switches carry their defaults. */
const STARTING_PAIRS = [
  ['federation_enabled', null, 'false'],
  ['mail_enabled', null, 'true'],
  ['backups_enabled', null, 'true'],
  ['media_mode', null, 'gateway'],
].sort();

const pairs = (
  rows: readonly { field: string; oldValue: string | null; newValue: string | null }[]
) => rows.map((r) => [r.field, r.oldValue, r.newValue]);

describe('the register holds settings and placement', () => {
  it('starts every tenant unset, and the history starts from the state the register had', async () => {
    const settings = await owner.settingsOf(TENANT_A);
    expect(settings).toEqual({
      tenantId: TENANT_A,
      tier: null,
      limits: { storageMb: null, monthlyMail: null, memoryMb: null },
      mailIdentity: null,
      federationEnabled: false,
      placement: { ring: null, host: null, slot: null },
    });
    // Only a field that holds a value is recorded from unset: the federation switch is off, not unset.
    expect(pairs(await stored(TENANT_A)).sort()).toEqual(STARTING_PAIRS);
    expect(await owner.settingsOf(UNKNOWN)).toBeNull();
  });

  it('the owner sets a tier, the three limits, a mail identity and a placement', async () => {
    const tierRows = await added(TENANT_A, () => owner.setTier(TENANT_A, 'PROFESSIONAL', 'rob'));
    expect(pairs(tierRows)).toEqual([['tier', null, 'PROFESSIONAL']]);

    const limitRows = await added(TENANT_A, () =>
      owner.setLimits(TENANT_A, { storageMb: 20480, monthlyMail: 100000, memoryMb: 512 }, 'rob')
    );
    expect(pairs(limitRows).sort()).toEqual(
      [
        ['limit_storage_mb', null, '20480'],
        ['limit_monthly_mail', null, '100000'],
        ['limit_memory_mb', null, '512'],
      ].sort()
    );

    const mailRows = await added(TENANT_A, () =>
      owner.setMailIdentity(TENANT_A, { domain: 'mail.example.org', dkimSelector: 's1' }, 'rob')
    );
    expect(pairs(mailRows).sort()).toEqual(
      [
        ['mail_domain', null, 'mail.example.org'],
        ['mail_dkim_selector', null, 's1'],
      ].sort()
    );

    const placementRows = await added(TENANT_A, () =>
      owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 3 }, 'rob')
    );
    expect(pairs(placementRows).sort()).toEqual(
      [
        ['ring', null, 'entry'],
        ['host', null, 'app-t1'],
        ['slot', null, '3'],
      ].sort()
    );

    const factsRows = await added(TENANT_A, () =>
      owner.setProvisioningFacts(
        TENANT_A,
        {
          appHostPort: 3101,
          appHostUid: 20003,
          stateFolder: 'Kq3vTt9sZpX1',
          mediaFolder: 'Lw8mHn2bYcR5',
          mediaBucket: 'media-bucket-1',
          imageDigest: `sha256:${'a'.repeat(64)}`,
          mailEnabled: false,
          backupsEnabled: false,
          mediaMode: 's3',
        },
        'rob'
      )
    );
    expect(pairs(factsRows).sort()).toEqual(
      [
        ['app_host_port', null, '3101'],
        ['app_host_uid', null, '20003'],
        ['state_folder', null, 'Kq3vTt9sZpX1'],
        ['media_folder', null, 'Lw8mHn2bYcR5'],
        ['media_bucket', null, 'media-bucket-1'],
        ['image_digest', null, `sha256:${'a'.repeat(64)}`],
        ['mail_enabled', 'true', 'false'],
        ['backups_enabled', 'true', 'false'],
        ['media_mode', 'gateway', 's3'],
      ].sort()
    );

    expect(await owner.settingsOf(TENANT_A)).toMatchObject({
      tier: 'PROFESSIONAL',
      limits: { storageMb: 20480, monthlyMail: 100000, memoryMb: 512 },
      mailIdentity: { domain: 'mail.example.org', dkimSelector: 's1' },
      placement: { ring: 'entry', host: 'app-t1', slot: 3 },
    });
  });

  it('a change records old and new, who the caller said and the login it came through', async () => {
    const rows = await added(TENANT_A, () => owner.setTier(TENANT_A, 'ESSENTIAL', 'someone-else'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: TENANT_A,
      field: 'tier',
      oldValue: 'PROFESSIONAL',
      newValue: 'ESSENTIAL',
      changedBy: 'someone-else',
      changedByLogin: OWNER_LOGIN,
    });
    expect(rows[0]!.changedAt).toBeInstanceOf(Date);
  });

  it('setting a value to what it already is records nothing', async () => {
    const rows = await added(TENANT_A, () => owner.setTier(TENANT_A, 'ESSENTIAL', 'rob'));
    expect(rows).toEqual([]);
  });

  it('clearing a setting is a change, new value unset', async () => {
    const rows = await added(TENANT_A, () => owner.setMailIdentity(TENANT_A, null, 'rob'));
    expect(pairs(rows).sort()).toEqual(
      [
        ['mail_domain', 'mail.example.org', null],
        ['mail_dkim_selector', 's1', null],
      ].sort()
    );
  });
});

describe('every change path writes the history', () => {
  it('the tenant’s own federation switch writes a row, under the label it gave and its own login', async () => {
    const rows = await added(TENANT_A, () =>
      tenant.saveFederation(scopeA, { enabled: true, updatedBy: 'admin-a' }, new Date())
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      field: 'federation_enabled',
      oldValue: 'false',
      newValue: 'true',
      changedBy: 'admin-a',
      changedByLogin: TENANT_LOGIN,
    });
  });

  it('a statement typed by hand, with no label bound, is recorded too', async () => {
    const rows = await added(TENANT_A, () =>
      fixture.adminDb
        .update(schema.tenantRegister)
        .set({ ring: 'professional' })
        .where(eq(schema.tenantRegister.tenantId, TENANT_A))
    );
    expect(pairs(rows)).toEqual([['ring', 'entry', 'professional']]);
    expect(rows[0]!.changedBy).toBeNull();
  });

  it('registering a tenant records the fields it starts with, under the registration label', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const rows = await added(id, () =>
      owner.registerTenant({
        tenantId: id,
        zitadelOrgId: 'org-c',
        kind: 'REAL',
        tenantName: 'tenant-c',
      })
    );
    expect(pairs(rows).sort()).toEqual(STARTING_PAIRS);
    expect(rows[0]).toMatchObject({ changedBy: 'registration', changedByLogin: OWNER_LOGIN });
  });

  it('a change and its history stand or fall together', async () => {
    const before = await stored(TENANT_A);
    await rejection(
      owner.run(async (tx) => {
        await tx
          .update(schema.tenantRegister)
          .set({ limitStorageMb: 1 })
          .where(eq(schema.tenantRegister.tenantId, TENANT_A));
        throw new Error('the unit of work fails after the change');
      })
    );
    expect(await stored(TENANT_A)).toEqual(before);
    expect((await owner.settingsOf(TENANT_A))?.limits.storageMb).toBe(20480);
  });

  it('a history write that fails fails the change, and nothing is left behind', async () => {
    const client = await fixture.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'ALTER TABLE portal.tenant_history ADD CONSTRAINT refuse_all CHECK (false) NOT VALID'
      );
      const error = await rejection(
        client.query(
          "UPDATE portal.tenant_register SET tier = 'PROFESSIONAL' WHERE tenant_id = $1",
          [TENANT_A]
        )
      );
      expect(rootMessage(error)).toMatch(/refuse_all/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect((await owner.settingsOf(TENANT_A))?.tier).toBe('ESSENTIAL');
  });

  it('every field the history names has a path that writes it', async () => {
    const seen = new Set((await stored(TENANT_A)).map((r) => r.field));
    // The federation, tier, limit, mail, placement and controller-fact rows above together name each field.
    expect([...seen].sort()).toEqual([...HISTORY_FIELDS].sort());
  });

  // The sabotage proof. The guard is the trigger: without it a change leaves no
  // history. The same check runs twice in one transaction that is rolled back:
  // red with the trigger dropped, green with it as shipped. Dropping the
  // trigger from migration 0022 in a scratch run turns the tests above red the
  // same way.
  it('SABOTAGE: with the trigger dropped a change leaves no history; as shipped it does', async () => {
    const leavesHistory = async (client: import('pg').PoolClient, tier: string) => {
      const [{ n: before }] = (
        await client.query(
          'SELECT count(*)::int AS n FROM portal.tenant_history WHERE tenant_id = $1',
          [TENANT_A]
        )
      ).rows;
      await client.query('UPDATE portal.tenant_register SET tier = $2 WHERE tenant_id = $1', [
        TENANT_A,
        tier,
      ]);
      const [{ n: after }] = (
        await client.query(
          'SELECT count(*)::int AS n FROM portal.tenant_history WHERE tenant_id = $1',
          [TENANT_A]
        )
      ).rows;
      return after > before;
    };
    const client = await fixture.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('DROP TRIGGER tenant_register_history ON portal.tenant_register');
      expect(await leavesHistory(client, 'PROFESSIONAL')).toBe(false);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      expect(await leavesHistory(client, 'PROFESSIONAL')).toBe(true);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});

describe('the tenant role cannot write or alter history', () => {
  const asTenant = async (statement: string) =>
    rejection(
      fixture.adminDb.transaction(async (tx) => {
        await enterRole(tx, 'portal_tenant');
        await bind(tx, 'portal.tenant_id', TENANT_A);
        await tx.execute(sql.raw(statement));
      })
    );

  it.each([
    [
      'insert a row',
      `INSERT INTO portal.tenant_history (tenant_id, field, new_value, changed_by_login) VALUES ('${TENANT_A}', 'tier', 'PROFESSIONAL', 'x')`,
    ],
    ['update a row', "UPDATE portal.tenant_history SET new_value = 'x'"],
    ['delete a row', 'DELETE FROM portal.tenant_history'],
    ['truncate the table', 'TRUNCATE portal.tenant_history'],
    ['read it', 'SELECT * FROM portal.tenant_history'],
  ])('is refused when it tries to %s', async (_label, statement) => {
    expect(rootMessage(await asTenant(statement))).toMatch(
      /permission denied for table tenant_history/
    );
  });

  it('cannot change its own tier, limits, mail identity or placement', async () => {
    for (const column of ['tier', 'limit_storage_mb', 'mail_domain', 'ring', 'host', 'slot']) {
      const value = column === 'slot' || column === 'limit_storage_mb' ? '5' : "'x'";
      const message = rootMessage(
        await asTenant(`UPDATE portal.tenant_register SET ${column} = ${value}`)
      );
      expect(message).toMatch(/permission denied for table tenant_register/);
    }
  });

  it('cannot reach the trigger function directly', async () => {
    expect(rootMessage(await asTenant('SELECT portal.record_tenant_register_history()'))).toMatch(
      /permission denied for function record_tenant_register_history/
    );
  });
});

describe('the owner role reads history and cannot write it', () => {
  it.each([
    [
      'insert',
      `INSERT INTO portal.tenant_history (tenant_id, field, new_value, changed_by_login) VALUES ('${TENANT_A}', 'tier', 'ESSENTIAL', 'x')`,
    ],
    ['update', "UPDATE portal.tenant_history SET new_value = 'x'"],
    ['delete', 'DELETE FROM portal.tenant_history'],
  ])('is refused to %s a row', async (_label, statement) => {
    const error = await rejection(owner.run((tx) => tx.execute(sql.raw(statement))));
    expect(rootMessage(error)).toMatch(/permission denied for table tenant_history/);
  });

  it('the console reads one tenant’s history, oldest first, and no other tenant’s', async () => {
    const history: HistoryEntry[] = await owner.historyOf(TENANT_A);
    expect(history.length).toBeGreaterThan(5);
    const times = history.map((h) => h.changedAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(history[0]).toMatchObject({ oldValue: null });
    expect(history.map((h) => h.field)).toContain('tier');
    expect(await owner.historyOf(TENANT_B)).toHaveLength(STARTING_PAIRS.length);
    expect(await owner.historyOf(UNKNOWN)).toEqual([]);
  });
});

describe('what the register refuses', () => {
  it('a demo slot holds no tier', async () => {
    expect(await rejection(owner.setTier(TENANT_B, 'ESSENTIAL', 'rob'))).toBeInstanceOf(
      DemoHasNoTierError
    );
    expect((await owner.settingsOf(TENANT_B))?.tier).toBeNull();
  });

  it('two tenants cannot hold one host and slot', async () => {
    await owner.setPlacement(TENANT_B, { ring: 'demos', host: 'demo1', slot: 0 }, 'rob');
    const error = await rejection(
      owner.setPlacement(TENANT_A, { ring: 'demos', host: 'demo1', slot: 0 }, 'rob')
    );
    expect(error).toBeInstanceOf(PlacementTakenError);
    expect((await owner.settingsOf(TENANT_A))?.placement.host).toBe('app-t1');
  });

  it('a tenant that is not registered is refused and nothing is written', async () => {
    expect(await rejection(owner.setTier(UNKNOWN, 'ESSENTIAL', 'rob'))).toBeInstanceOf(
      SettingTenantNotRegisteredError
    );
  });

  it.each([
    ['a tier outside the list', () => owner.setTier(TENANT_A, 'essential', 'rob')],
    [
      'a negative limit',
      () => owner.setLimits(TENANT_A, { storageMb: -1, monthlyMail: null, memoryMb: null }, 'rob'),
    ],
    [
      'a zero memory limit',
      () => owner.setLimits(TENANT_A, { storageMb: null, monthlyMail: null, memoryMb: 0 }, 'rob'),
    ],
    [
      'a fractional limit',
      () => owner.setLimits(TENANT_A, { storageMb: 1.5, monthlyMail: null, memoryMb: null }, 'rob'),
    ],
    [
      'a mail domain with a path',
      () => owner.setMailIdentity(TENANT_A, { domain: 'a.example/x', dkimSelector: 's1' }, 'rob'),
    ],
    [
      'a DKIM selector with a dot',
      () =>
        owner.setMailIdentity(TENANT_A, { domain: 'a.example.org', dkimSelector: 's.1' }, 'rob'),
    ],
    [
      'a ring outside the list',
      () => owner.setPlacement(TENANT_A, { ring: 'first' as never, host: null, slot: null }, 'rob'),
    ],
    [
      'a host without a slot',
      () => owner.setPlacement(TENANT_A, { ring: null, host: 'app-t1', slot: null }, 'rob'),
    ],
    [
      'a host with capitals',
      () => owner.setPlacement(TENANT_A, { ring: null, host: 'App', slot: 1 }, 'rob'),
    ],
    [
      'a negative slot',
      () => owner.setPlacement(TENANT_A, { ring: null, host: 'app-t1', slot: -1 }, 'rob'),
    ],
    ['an empty author', () => owner.setTier(TENANT_A, 'ESSENTIAL', '  ')],
  ])('the code refuses %s before a statement runs', async (_label, attempt) => {
    const before = await stored(TENANT_A);
    expect(await rejection(attempt())).toBeInstanceOf(InvalidTenantSettingError);
    expect(await stored(TENANT_A)).toEqual(before);
  });

  it.each([
    [
      'a host with no slot',
      "UPDATE portal.tenant_register SET host = 'app-t9', slot = NULL WHERE tenant_id = $1",
      /tenant_register_placement_shape/,
    ],
    [
      'a mail domain with no selector',
      "UPDATE portal.tenant_register SET mail_domain = 'a.example.org', mail_dkim_selector = NULL WHERE tenant_id = $1",
      /tenant_register_mail_identity_shape/,
    ],
    [
      'a tier outside the list',
      "UPDATE portal.tenant_register SET tier = 'FREE' WHERE tenant_id = $1",
      /tenant_register_tier_known/,
    ],
    [
      'a ring outside the list',
      "UPDATE portal.tenant_register SET ring = 'canary' WHERE tenant_id = $1",
      /tenant_register_ring_known/,
    ],
    [
      'a zero storage limit',
      'UPDATE portal.tenant_register SET limit_storage_mb = 0 WHERE tenant_id = $1',
      /tenant_register_limit_storage_positive/,
    ],
  ])(
    'the database refuses %s, to a statement that skips the code',
    async (_label, statement, pattern) => {
      const error = await rejection(fixture.admin.query(statement, [TENANT_A]));
      expect(rootMessage(error)).toMatch(pattern);
    }
  );
});

describe('the lists that must not drift', () => {
  it('the rings are the ring controller’s, in its order', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../services/ring-controller/src/rings.ts', import.meta.url)),
      'utf8'
    );
    const match = /RING_ORDER = Object\.freeze\(\[([^\]]*)\]/.exec(source);
    expect(match).not.toBeNull();
    const controllerRings = [...match![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(controllerRings).toEqual([...PLACEMENT_RINGS]);
  });
});
