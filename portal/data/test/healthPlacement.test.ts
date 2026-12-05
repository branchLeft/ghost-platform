import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import { tenantRegister } from '../src/schema.js';
import { TENANT_A, TENANT_B, createFixture, newAccount, type Fixture } from './helpers.js';
import { nameTenant } from './supportAccessAdmin.js';

// The health collector's read of the register: which tenants the portal places on
// a host, and the first port each one's app host claimed. It goes through the real
// owner role, the one login the console container already holds, and returns a
// name, a host and a port, nothing else.
let fixture: Fixture;
let owner: OwnerDb;

const NO_PORT = '33333333-3333-4333-8333-333333333333';
const UNNAMED = '44444444-4444-4444-8444-444444444444';
const DEMO_SLOT = '55555555-5555-4555-8555-555555555555';
const SECOND_REAL = '66666666-6666-4666-8666-666666666666';
const NO_HOST = '77777777-7777-4777-8777-777777777777';

const placeOn = (tenantId: string, host: string, slot: number, port: number): Promise<unknown> =>
  owner
    .setPlacement(tenantId, { ring: 'entry', host, slot }, 'rob')
    .then(() => owner.setProvisioningFacts(tenantId, { appHostPort: port }, 'rob'));

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  const account = await newAccount(fixture.adminDb, 'org-placement-extra');
  const base = { accountId: account, kind: 'REAL' } as const;
  await fixture.adminDb.insert(tenantRegister).values([
    // Named and placed but with no claimed port: not addressable, so not read.
    { ...base, tenantId: NO_PORT, zitadelOrgId: 'org-c', tenantName: 'placeholder-charlie' },
    // Placed with a port but no name: nothing a host reports can reach it, so it is not read.
    { ...base, tenantId: UNNAMED, zitadelOrgId: 'org-d' },
    { ...base, tenantId: SECOND_REAL, zitadelOrgId: 'org-f', tenantName: 'placeholder-bravo' },
    // Named, with a port but no host: not read.
    { ...base, tenantId: NO_HOST, zitadelOrgId: 'org-g', tenantName: 'placeholder-golf' },
    // A demo slot is placed, and answers on a socket ops1 cannot reach: not read.
    {
      tenantId: DEMO_SLOT,
      zitadelOrgId: 'org-e',
      accountId: account,
      kind: 'DEMO',
    },
  ]);
  await nameTenant(fixture, TENANT_A, 'placeholder-alpha');
  // The fixture's second tenant is a demo slot. Even given a name, a placement and a
  // port it is not read: the kind decides, not the name.
  await nameTenant(fixture, TENANT_B, 'placeholder-demo');
  await placeOn(TENANT_B, 'demo1', 1, 9302);
  await placeOn(DEMO_SLOT, 'demo1', 0, 9300);
  await placeOn(UNNAMED, 'app-t1', 7, 9330);
  await owner.setPlacement(NO_PORT, { ring: 'entry', host: 'app-t1', slot: 5 }, 'rob');
  await owner.setProvisioningFacts(NO_HOST, { appHostPort: 9340 }, 'rob');
  await placeOn(SECOND_REAL, 'app-t1', 2, 9303);
  await placeOn(TENANT_A, 'app-t1', 0, 9300);
});

afterAll(async () => {
  await fixture.close();
});

describe('the tenants the portal places on a host', () => {
  it('lists each real, named, placed tenant with a claimed port by name, host and port, and nothing else', async () => {
    const placed = await owner.listPlacedTenants();
    expect(placed).toEqual([
      { slug: 'placeholder-alpha', host: 'app-t1', port: 9300 },
      { slug: 'placeholder-bravo', host: 'app-t1', port: 9303 },
    ]);
    // The read carries no id, organisation, slot, setting or address.
    for (const entry of placed) expect(Object.keys(entry).sort()).toEqual(['host', 'port', 'slug']);
  });

  it('leaves out a tenant with no port, no host or no name, and a demo slot, even a named one', async () => {
    const slugs = (await owner.listPlacedTenants()).map((entry) => entry.slug);
    expect(slugs).toEqual(['placeholder-alpha', 'placeholder-bravo']);
    expect(slugs).not.toContain('placeholder-charlie');
    expect(slugs).not.toContain('placeholder-golf');
    expect(slugs).not.toContain('placeholder-demo');
  });

  it('reads a tenant once its port is claimed, with nothing else done, and stops reading one whose port is cleared', async () => {
    await owner.setProvisioningFacts(NO_PORT, { appHostPort: 9306 }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => entry.slug)).toEqual([
      'placeholder-alpha',
      'placeholder-bravo',
      'placeholder-charlie',
    ]);
    await owner.setProvisioningFacts(NO_PORT, { appHostPort: null }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => entry.slug)).toEqual([
      'placeholder-alpha',
      'placeholder-bravo',
    ]);
  });

  it('stops reading a tenant whose placement is cleared', async () => {
    await owner.setPlacement(SECOND_REAL, { ring: null, host: null, slot: null }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => entry.slug)).toEqual([
      'placeholder-alpha',
    ]);
    await owner.setPlacement(SECOND_REAL, { ring: 'entry', host: 'app-t1', slot: 2 }, 'rob');
  });

  it('orders by host and port, so a run is the same however the register was written', async () => {
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t2', slot: 0 }, 'rob');
    expect((await owner.listPlacedTenants()).map((entry) => `${entry.host}/${entry.port}`)).toEqual(
      ['app-t1/9303', 'app-t2/9300']
    );
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 0 }, 'rob');
  });
});
