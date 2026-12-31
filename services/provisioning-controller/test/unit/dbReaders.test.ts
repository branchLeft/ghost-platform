import { describe, expect, it } from 'vitest';
import {
  CONTROLLER_ROLE,
  DbApprovalLedger,
  DbRegisterReader,
  PortalDatabaseError,
  PortalDbReader,
  slotNameOf,
} from '../../src/index.js';
import { PROVISIONING_API_ROLE, readRegisterRows } from '../../src/dbReaders.js';
import { invalidFields } from '../../src/validate.js';
import { databaseError, FakePool } from '../support/fakePool.js';

const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const TENANT = '11111111-1111-4111-8111-111111111111';
const DIGEST = `sha256:${'b'.repeat(64)}`;

const approvalRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  approval_id: APPROVAL_ID,
  tenant_id: TENANT,
  approved_at: new Date('2026-12-04T10:00:00Z'),
  scopes: ['setup', 'web-address', 'first-deploy'],
  ...over,
});

const registerRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  tenant_id: TENANT,
  host: 'app1',
  slot: 3,
  state_folder: 'Kq3vTt9sZpX1',
  media_folder: 'media-opaque-91',
  media_bucket: 'bucket-opaque-1',
  image_digest: DIGEST,
  mail_enabled: true,
  backups_enabled: true,
  media_mode: 'gateway',
  hostnames: ['a.example.invalid'],
  tenant_name: 'demo-tenant',
  demo_id: null,
  publication_name: null,
  tagline: null,
  ...over,
});

const ledgerOver = (rows: Record<string, unknown>[]) => {
  const pool = new FakePool(() => rows);
  return { pool, ledger: new DbApprovalLedger(new PortalDbReader(pool)) };
};
const registerOver = (rows: Record<string, unknown>[]) => {
  const pool = new FakePool(() => rows);
  return { pool, register: new DbRegisterReader(new PortalDbReader(pool)) };
};

describe('PortalDbReader', () => {
  it('reads in one read-only transaction that drops to the controller role first, and gives the connection back', async () => {
    const { pool, ledger } = ledgerOver([approvalRow()]);
    await ledger.find(APPROVAL_ID);
    expect(pool.log).toEqual([
      'BEGIN READ ONLY',
      `SET LOCAL ROLE ${CONTROLLER_ROLE}`,
      expect.stringContaining('SELECT approval_id'),
      'COMMIT',
    ]);
    expect(pool.released).toEqual([undefined]);
  });

  it('is a PortalDatabaseError when the database cannot be reached, with the code and not the message', async () => {
    const pool = new FakePool(() => []);
    pool.failConnect = databaseError(
      'ECONNREFUSED',
      'connect ECONNREFUSED db.internal.example:5432'
    );
    const error = await new DbApprovalLedger(new PortalDbReader(pool))
      .find(APPROVAL_ID)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PortalDatabaseError);
    expect((error as PortalDatabaseError).code).toBe('ECONNREFUSED');
    expect((error as Error).message).not.toContain('db.internal.example');
  });

  it('rolls back and names only the SQLSTATE when a statement fails', async () => {
    const pool = new FakePool(() =>
      databaseError('42501', 'permission denied for column secret_column of relation account')
    );
    const error = (await new DbApprovalLedger(new PortalDbReader(pool))
      .find(APPROVAL_ID)
      .catch((e: unknown) => e)) as PortalDatabaseError;
    expect(error).toBeInstanceOf(PortalDatabaseError);
    expect(error.code).toBe('42501');
    expect(error.message).not.toContain('secret_column');
    expect(pool.log.at(-1)).toBe('ROLLBACK');
    expect(pool.released).toEqual([undefined]);
  });

  it('discards a connection it could not roll back', async () => {
    const pool = new FakePool(() => new Error('boom'));
    pool.failRollback = true;
    await expect(new DbApprovalLedger(new PortalDbReader(pool)).find(APPROVAL_ID)).rejects.toThrow(
      PortalDatabaseError
    );
    expect(pool.released).toHaveLength(1);
    expect(pool.released[0]).toBeInstanceOf(Error);
  });

  it('carries no code when the error has none, or one that is not a plain code', async () => {
    const odd = new FakePool(() =>
      Object.assign(new Error('x'), { code: 'has spaces and a message' })
    );
    const error = (await new DbApprovalLedger(new PortalDbReader(odd))
      .find(APPROVAL_ID)
      .catch((e: unknown) => e)) as PortalDatabaseError;
    expect(error.code).toBeUndefined();
    expect(error.message).toBe('The portal database could not be read: a read failed.');
  });
});

describe('DbApprovalLedger', () => {
  it('maps the row to the port’s approval, the time as ISO text', async () => {
    const { ledger } = ledgerOver([approvalRow()]);
    expect(await ledger.find(APPROVAL_ID)).toEqual({
      approvalId: APPROVAL_ID,
      tenantId: TENANT,
      approvedAt: '2026-12-04T10:00:00.000Z',
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
  });

  it('asks by the id alone, lower-cased, as a parameter and never in the statement', async () => {
    const { pool, ledger } = ledgerOver([]);
    expect(await ledger.find(APPROVAL_ID.toUpperCase())).toBeUndefined();
    expect(pool.values).toEqual([[APPROVAL_ID]]);
    expect(pool.log.some((s) => s.includes(APPROVAL_ID))).toBe(false);
  });

  it('answers undefined, without a query, for an id no approval can have', async () => {
    const { pool, ledger } = ledgerOver([approvalRow()]);
    for (const id of ['not-a-uuid', '', "'; DROP TABLE x; --"]) {
      expect(await ledger.find(id)).toBeUndefined();
    }
    expect(pool.log).toEqual([]);
  });

  it.each([
    ['an id that appears twice', [approvalRow(), approvalRow()]],
    ['a time that is not a time', [approvalRow({ approved_at: 'yesterday' })]],
    ['a time that is an invalid date', [approvalRow({ approved_at: new Date('nope') })]],
    ['a scope it does not know', [approvalRow({ scopes: ['setup', 'delete-everything'] })]],
    ['no scopes', [approvalRow({ scopes: [] })]],
    ['scopes that are not a list', [approvalRow({ scopes: 'setup' })]],
    ['a missing tenant', [approvalRow({ tenant_id: null })]],
    ['a missing id', [approvalRow({ approval_id: '' })]],
  ])('refuses %s rather than act on it', async (_label, rows) => {
    const { ledger } = ledgerOver(rows);
    await expect(ledger.find(APPROVAL_ID)).rejects.toThrow(PortalDatabaseError);
  });
});

describe('DbRegisterReader', () => {
  it('maps the row to the port’s entry, with the slot named from the placement', async () => {
    const { register } = registerOver([registerRow()]);
    const entry = await register.read(TENANT);
    expect(entry).toEqual({
      tenantId: TENANT,
      mediaFolder: 'media-opaque-91',
      stateFolder: 'Kq3vTt9sZpX1',
      mediaBucket: 'bucket-opaque-1',
      appHostSlot: 'app1-3',
      hostnames: ['a.example.invalid'],
      mail: true,
      backups: true,
      mediaMode: 'gateway',
      imageDigest: DIGEST,
      slug: 'demo-tenant',
    });
    expect(invalidFields(entry!)).toEqual([]);
    expect(entry?.slug).toBe('demo-tenant');
  });

  it('carries the switches as they are, and leaves the digest out when it is unset', async () => {
    const { register } = registerOver([
      registerRow({
        mail_enabled: false,
        backups_enabled: false,
        media_mode: 's3',
        image_digest: null,
      }),
    ]);
    const entry = await register.read(TENANT);
    expect(entry).toMatchObject({ mail: false, backups: false, mediaMode: 's3' });
    expect(entry).not.toHaveProperty('imageDigest');
  });

  it('lists the slugs of the paid tenants only, as a read of the tier and the name', async () => {
    const { pool, register } = registerOver([{ tenant_name: 'paid-site' }]);
    expect(await register.paidSlugs()).toEqual(['paid-site']);
    const statement = pool.log.find((s) => s.includes('tier')) ?? '';
    expect(statement).toMatch(/tenant_name/);
    expect(statement).toMatch(/tier IS NOT NULL/);
    expect(statement).not.toMatch(/\*/);
  });

  it('does not list a paid tenant whose departure is approved', async () => {
    const { pool, register } = registerOver([]);
    await register.paidSlugs();
    const statement = pool.log.find((s) => s.includes('tier')) ?? '';
    expect(statement).toMatch(
      /NOT EXISTS \(SELECT 1 FROM portal\.approval a\s+WHERE a\.tenant_id = r\.tenant_id AND 'departure' = ANY \(a\.scopes\)\)/
    );
  });

  it('takes the slug from the tenant name, leaves it out for a demo slot, and lets the controller’s check name a malformed one', async () => {
    const demo = registerOver([registerRow({ tenant_name: null })]);
    expect(await demo.register.read(TENANT)).not.toHaveProperty('slug');
    const odd = registerOver([registerRow({ tenant_name: 'Has Capitals' })]);
    expect(invalidFields((await odd.register.read(TENANT))!)).toEqual(['slug']);
  });

  it('takes the customer’s own words for their site as stored, and leaves each out when unset', async () => {
    const words = { publicationName: 'PLACEHOLDER Ñame', tagline: 'PLACEHOLDER “line”' };
    const both = registerOver([
      registerRow({ publication_name: words.publicationName, tagline: words.tagline }),
    ]);
    expect(await both.register.read(TENANT)).toMatchObject(words);
    const neither = await registerOver([registerRow()]).register.read(TENANT);
    expect(neither).not.toHaveProperty('publicationName');
    expect(neither).not.toHaveProperty('tagline');
  });

  it('turns an unset fact into the value the controller’s own check refuses, so the plan names the field', async () => {
    const { register } = registerOver([
      registerRow({
        host: null,
        slot: null,
        state_folder: null,
        media_folder: null,
        media_bucket: null,
        hostnames: [],
      }),
    ]);
    const entry = await register.read(TENANT);
    expect(invalidFields(entry!)).toEqual([
      'mediaFolder',
      'stateFolder',
      'mediaBucket',
      'appHostSlot',
    ]);
  });

  it('answers undefined for a tenant with no row, and without a query for an id that is not a uuid', async () => {
    const { pool, register } = registerOver([]);
    expect(await register.read(TENANT)).toBeUndefined();
    expect(await register.read('TENANT_ID_PLACEHOLDER')).toBeUndefined();
    expect(pool.values).toEqual([[TENANT]]);
  });

  it('reads only columns and tables the controller role holds', async () => {
    const { pool, register } = registerOver([]);
    await register.read(TENANT);
    const statement = pool.log.find((s) => s.includes('tenant_register')) ?? '';
    expect(statement).not.toMatch(/zitadel|account_id|SELECT \*|\br\.\*/);
    expect(statement).toContain('portal.connected_domain');
  });

  it('does not read the register’s port or uid: the host owns them, and the register holds a copy', async () => {
    const { pool, register } = registerOver([registerRow()]);
    const entry = await register.read(TENANT);
    const statement = pool.log.find((s) => s.includes('tenant_register')) ?? '';
    expect(statement).not.toMatch(/app_host_port|app_host_uid/);
    expect(entry).not.toHaveProperty('legacyPlacement');
  });

  it.each([
    ['a tenant that appears twice', [registerRow(), registerRow()]],
    ['a folder that is a number', [registerRow({ state_folder: 7 })]],
    ['a switch that is text', [registerRow({ mail_enabled: 'yes' })]],
    ['a backups switch that is null', [registerRow({ backups_enabled: null })]],
    ['a media mode it does not know', [registerRow({ media_mode: 'ftp' })]],
    ['a domain list that is not a list', [registerRow({ hostnames: 'a.example.invalid' })]],
    ['a domain that is not text', [registerRow({ hostnames: [1] })]],
    ['a host that is a number', [registerRow({ host: 4 })]],
    ['a slot that is text', [registerRow({ slot: 'three' })]],
    ['no tenant id', [registerRow({ tenant_id: null })]],
    ['a digest that is a number', [registerRow({ image_digest: 5 })]],
    ['a tenant name that is a number', [registerRow({ tenant_name: 5 })]],
    ['a publication name that is a number', [registerRow({ publication_name: 5 })]],
    ['a tagline that is a number', [registerRow({ tagline: 5 })]],
  ])('refuses %s rather than act on it', async (_label, rows) => {
    const { register } = registerOver(rows);
    await expect(register.read(TENANT)).rejects.toThrow(PortalDatabaseError);
  });
});

describe('the sites address of a real tenant without its own domain', () => {
  const SITES = 'demo-tenant.sites.publicpress.co.uk';

  it('gives a REAL tenant with no connected domain its address on the sites zone', async () => {
    const { register } = registerOver([registerRow({ kind: 'REAL', hostnames: [] })]);
    expect((await register.read(TENANT))?.hostnames).toEqual([SITES]);
  });

  it('keeps the own domain of a REAL tenant that has one, and gives no sites address', async () => {
    const own = 'news.example.invalid';
    const { register } = registerOver([registerRow({ kind: 'REAL', hostnames: [own] })]);
    expect((await register.read(TENANT))?.hostnames).toEqual([own]);
  });

  it.each([
    ['a DEMO slot with no domain', 'DEMO'],
    ['a kind the schema does not hold', 'TEST'],
  ])('keeps today’s names for %s', async (_label, kind) => {
    const { register } = registerOver([registerRow({ kind, hostnames: [] })]);
    expect((await register.read(TENANT))?.hostnames).toEqual([]);
  });

  it('gives a REAL tenant with no name no address, and lets the validator refuse it', async () => {
    const { register } = registerOver([
      registerRow({ kind: 'REAL', hostnames: [], tenant_name: null }),
    ]);
    expect((await register.read(TENANT))?.hostnames).toEqual([]);
  });

  it('reads the kind in the one register statement', async () => {
    const { pool, register } = registerOver([]);
    await register.read(TENANT);
    const statement = pool.log.find((s) => s.includes('tenant_register')) ?? '';
    expect(statement).toMatch(/r\.tenant_name, r\.kind,/);
  });
});

describe('slotNameOf', () => {
  it('is the host and the slot number, and empty for an unplaced tenant', () => {
    expect(slotNameOf('app1', 0)).toBe('app1-0');
    expect(slotNameOf(null, null)).toBe('');
    expect(slotNameOf('app1', null)).toBe('');
  });
});

describe('the register read the provisioning API admits tenants from', () => {
  it("is one fixed read-only statement as the API's own role, with no value in it", async () => {
    const pool = new FakePool(() => [
      { tenant_id: TENANT, kind: 'REAL', host: null, slot: null, demo_id: null },
    ]);
    const rows = await readRegisterRows(new PortalDbReader(pool, PROVISIONING_API_ROLE), 10_000);
    expect(rows).toHaveLength(1);
    expect(pool.log).toEqual([
      'BEGIN READ ONLY',
      'SET LOCAL ROLE portal_provisioning_api',
      expect.stringMatching(
        /^SELECT r\.tenant_id, r\.kind, r\.host, r\.slot, r\.demo_id FROM portal\.tenant_register r\s+ORDER BY r\.tenant_id LIMIT 10001$/
      ),
      'COMMIT',
    ]);
    expect(pool.values).toEqual([undefined]);
    expect(pool.log.join(' ')).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|ALTER|DROP)\b/);
    expect(pool.released).toEqual([undefined]);
  });

  it('refuses a limit that is not a positive whole number, before any statement', async () => {
    const pool = new FakePool(() => []);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await expect(readRegisterRows(new PortalDbReader(pool), limit)).rejects.toBeInstanceOf(
        PortalDatabaseError
      );
    }
    expect(pool.log).toEqual([]);
  });

  it('carries only a code when the database fails', async () => {
    const pool = new FakePool(() => databaseError('08006', 'host db.example.test is down'));
    const error = await readRegisterRows(new PortalDbReader(pool), 5).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PortalDatabaseError);
    expect((error as Error).message).not.toContain('db.example.test');
    expect(pool.log.at(-1)).toBe('ROLLBACK');
  });
});
