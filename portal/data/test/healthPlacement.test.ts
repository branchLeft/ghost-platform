import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import { tenantRegister } from '../src/schema.js';
import { TENANT_A, TENANT_B, createFixture, newAccount, type Fixture } from './helpers.js';
import { nameTenant } from './supportAccessAdmin.js';

// The health collector's read of the register: which tenants the portal places on
// a host, and where. It goes through the real owner role, the one login the
// console container already holds, and returns a name, a host and a slot, nothing else.
let fixture: Fixture;
let owner: OwnerDb;

const UNPLACED_REAL = '33333333-3333-4333-8333-333333333333';
const UNNAMED_REAL = '44444444-4444-4444-8444-444444444444';
const DEMO_SLOT = '55555555-5555-4555-8555-555555555555';
const SECOND_REAL = '66666666-6666-4666-8666-666666666666';

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  const account = await newAccount(fixture.adminDb, 'org-placement-extra');
  await fixture.adminDb.insert(tenantRegister).values([
    // Named but placed nowhere: not read.
    {
      tenantId: UNPLACED_REAL,
      zitadelOrgId: 'org-c',
      accountId: account,
      kind: 'REAL',
      tenantName: 'placeholder-charlie',
    },
    // Placed but with no name: nothing a host reports can reach it, so it is not read.
    {
      tenantId: UNNAMED_REAL,
      zitadelOrgId: 'org-d',
      accountId: account,
      kind: 'REAL',
      ring: 'entry',
      host: 'app-t1',
      slot: 7,
    },
    {
      tenantId: SECOND_REAL,
      zitadelOrgId: 'org-f',
      accountId: account,
      kind: 'REAL',
      tenantName: 'placeholder-bravo',
    },
    // A demo slot is placed, and answers on a socket ops1 cannot reach: not read.
    {
      tenantId: DEMO_SLOT,
      zitadelOrgId: 'org-e',
      accountId: account,
      kind: 'DEMO',
      ring: 'demos',
      host: 'demo1',
      slot: 0,
    },
  ]);
  await nameTenant(fixture, TENANT_A, 'placeholder-alpha');
  // The fixture's second tenant is a demo slot. Even given a name and a placement it is not read:
  // the kind decides, not the name.
  await nameTenant(fixture, TENANT_B, 'placeholder-demo');
  await owner.setPlacement(TENANT_B, { ring: 'demos', host: 'demo1', slot: 1 }, 'rob');
  await owner.setPlacement(SECOND_REAL, { ring: 'entry', host: 'app-t1', slot: 2 }, 'rob');
  await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 0 }, 'rob');
});

afterAll(async () => {
  await fixture.close();
});

describe('the tenants the portal places on a host', () => {
  it('lists each real, named, placed tenant by name, host and slot, and nothing else', async () => {
    const placed = await owner.listPlacedTenants();
    expect(placed).toEqual([
      { slug: 'placeholder-alpha', host: 'app-t1', slot: 0 },
      { slug: 'placeholder-bravo', host: 'app-t1', slot: 2 },
    ]);
    // The read carries no id, organisation, setting or address.
    for (const entry of placed) expect(Object.keys(entry).sort()).toEqual(['host', 'slot', 'slug']);
  });

  it('leaves out a tenant with no placement, one with no name and a demo slot, even a named one', async () => {
    const slugs = (await owner.listPlacedTenants()).map((entry) => entry.slug);
    expect(slugs).toEqual(['placeholder-alpha', 'placeholder-bravo']);
    expect(slugs).not.toContain('placeholder-charlie');
    expect(slugs).not.toContain('placeholder-demo');
  });

  it('reads a tenant the portal places next, with nothing else done, and stops reading one whose placement is cleared', async () => {
    await owner.setPlacement(UNPLACED_REAL, { ring: 'entry', host: 'app-t1', slot: 5 }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => entry.slug)).toEqual([
      'placeholder-alpha',
      'placeholder-bravo',
      'placeholder-charlie',
    ]);
    await owner.setPlacement(UNPLACED_REAL, { ring: null, host: null, slot: null }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => entry.slug)).toEqual([
      'placeholder-alpha',
      'placeholder-bravo',
    ]);
  });

  it('orders by host and slot, so a run is the same however the register was written', async () => {
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t2', slot: 0 }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => `${entry.host}/${entry.slot}`)).toEqual(
      ['app-t1/2', 'app-t2/0']
    );
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 0 }, 'rob');
  });
});
