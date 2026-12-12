import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { recordPlacement } from '../src/placement/recordPlacement.js';

// The recorder against the real owner role and the real register: a report goes in, and what the
// register holds comes out.
let fixture: Fixture;
let owner: OwnerDb;
let counter = 300;

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
}, 60000);

afterAll(async () => {
  await fixture.close();
});

async function placed(host: string, slot: number, name?: string): Promise<string> {
  counter += 1;
  const tenantId = `dddddddd-0000-4000-8000-${String(counter).padStart(12, '0')}`;
  await owner.registerTenant({
    tenantId,
    zitadelOrgId: `rec-org-${String(counter)}`,
    kind: 'REAL',
    tenantName: name ?? `rec-site-${String(counter)}`,
  });
  await owner.setPlacement(tenantId, { ring: 'entry', host, slot }, 'test');
  return tenantId;
}

const record = async (text: string) => {
  const lines: string[] = [];
  const summary = await recordPlacement({ sink: owner, report: text, log: (l) => lines.push(l) });
  return { summary, lines };
};
const report = (tenants: object[]): string => JSON.stringify({ version: 1, tenants });

describe('a placement report written through the owner role', () => {
  it('fills a placed tenant’s port and uid, and a second run finds them equal and writes nothing', async () => {
    const tenantId = await placed('rec-host-a', 1);
    const text = report([{ tenantId, slot: 'rec-host-a-1', port: 40000, uid: 30000 }]);

    expect((await record(text)).summary).toMatchObject({ accepted: true, recorded: 1 });
    expect(await owner.provisioningFactsOf(tenantId)).toMatchObject({
      appHostPort: 40000,
      appHostUid: 30000,
    });
    const history = (await owner.historyOf(tenantId)).length;

    expect((await record(text)).summary).toMatchObject({ recorded: 0, unchanged: 1 });
    expect((await owner.historyOf(tenantId)).length).toBe(history);
  });

  it('records the estate’s first tenant under its own name, which the report carries as its slot', async () => {
    const tenantId = await placed('rec-host-b', 0, 'demo-tenant');
    const result = await record(
      report([{ tenantId, slot: 'demo-tenant', port: 40004, uid: 30001 }])
    );
    expect(result.summary).toMatchObject({ recorded: 1, refused: 0 });
    expect(await owner.listPlacedTenants()).toContainEqual({
      slug: 'demo-tenant',
      host: 'rec-host-b',
      port: 40004,
    });
  });

  it('leaves a tenant the register does not hold yet as a skip, which does not fail the run', async () => {
    const unknown = 'dddddddd-0000-4000-8000-0000000000ff';
    const known = await placed('rec-host-g', 1);
    const { summary, lines } = await record(
      report([
        { tenantId: unknown, slot: 'demo-tenant', port: 40020, uid: 30010 },
        { tenantId: known, slot: 'rec-host-g-1', port: 40024, uid: 30011 },
      ])
    );
    expect(summary).toMatchObject({ recorded: 1, skipped: 1, refused: 0, failed: 0 });
    expect(lines).toContain('placement: entry 1 skipped TENANT_UNKNOWN: not in the register yet');
  });

  it('refuses a tenant that is not placed, one placed elsewhere and one whose number differs; each changes nothing', async () => {
    counter += 1;
    const unplaced = `dddddddd-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    await owner.registerTenant({
      tenantId: unplaced,
      zitadelOrgId: `rec-org-${String(counter)}`,
      kind: 'REAL',
      tenantName: `rec-site-${String(counter)}`,
    });
    const elsewhere = await placed('rec-host-c', 1);
    const recorded = await placed('rec-host-d', 1);
    await record(report([{ tenantId: recorded, slot: 'rec-host-d-1', port: 40008, uid: 30002 }]));

    const { summary, lines } = await record(
      report([
        { tenantId: unplaced, slot: 'rec-host-c-1', port: 40012, uid: 30003 },
        { tenantId: elsewhere, slot: 'rec-host-d-1', port: 40012, uid: 30003 },
        { tenantId: recorded, slot: 'rec-host-d-1', port: 40016, uid: 30002 },
      ])
    );
    expect(summary).toMatchObject({ recorded: 0, refused: 3 });
    expect(lines.filter((l) => l.startsWith('placement: entry'))).toEqual([
      'placement: entry 1 refused TENANT_NOT_PLACED',
      'placement: entry 2 refused SLOT_DIFFERS',
      'placement: entry 3 refused PORT_DIFFERS',
    ]);
    expect((await owner.settingsOf(unplaced))?.placement.host).toBeNull();
    expect(await owner.provisioningFactsOf(elsewhere)).toMatchObject({ appHostPort: null });
    expect(await owner.provisioningFactsOf(recorded)).toMatchObject({ appHostPort: 40008 });
  });

  it('a report that omits a tenant removes nothing', async () => {
    const tenantId = await placed('rec-host-e', 1);
    await record(report([{ tenantId, slot: 'rec-host-e-1', port: 40020, uid: 30004 }]));
    await record(report([]));
    expect(await owner.provisioningFactsOf(tenantId)).toMatchObject({
      appHostPort: 40020,
      appHostUid: 30004,
    });
    expect((await owner.settingsOf(tenantId))?.placement).toEqual({
      ring: 'entry',
      host: 'rec-host-e',
      slot: 1,
    });
  });

  it('a recorder stopped after the first of two tenants leaves the second for the next run, and the first as it was', async () => {
    const first = await placed('rec-host-f', 1);
    const second = await placed('rec-host-f', 2);
    const text = report([
      { tenantId: first, slot: 'rec-host-f-1', port: 40024, uid: 30005 },
      { tenantId: second, slot: 'rec-host-f-2', port: 40028, uid: 30006 },
    ]);
    let calls = 0;
    const stopped = await recordPlacement({
      sink: {
        recordClaim: async (claim) => {
          calls += 1;
          if (calls === 2) throw new Error('KILLED');
          return owner.recordClaim(claim);
        },
      },
      report: text,
      log: () => undefined,
    });
    expect(stopped).toMatchObject({ recorded: 1, failed: 1 });
    expect(await owner.provisioningFactsOf(second)).toMatchObject({
      appHostPort: null,
      appHostUid: null,
    });

    expect((await record(text)).summary).toMatchObject({ recorded: 1, unchanged: 1, failed: 0 });
    expect(await owner.provisioningFactsOf(second)).toMatchObject({
      appHostPort: 40028,
      appHostUid: 30006,
    });
  });
});
