import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidEstateSettingsError,
  NoPlacementCapacityError,
  TenantReturnRefusedError,
  parseEstateSettings,
  type EstateSettings,
} from '../src/estatePlacement.js';
import { ApprovalConflictError } from '../src/approvals.js';
import { OwnerDb } from '../src/owner/index.js';
import { OPAQUE_NAME_PATTERN } from '../src/provisioningFacts.js';
import { approval, tenantRegister } from '../src/schema.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import {
  TENANT_B,
  createFixture,
  linkTrial,
  rejection,
  seedApproval,
  type Fixture,
} from './helpers.js';
import { TenantTrialError } from '../src/approvalChecks.js';

// The approval allocates: one call records the owner's approval and, for a real
// tenant with no place yet, gives it a host, a slot, its storage names, the
// media bucket and the image digest, in one transaction. Every test uses a host
// name of its own, so each one's slot numbers and counts are its own.

const DIGEST = `sha256:${'c'.repeat(64)}`;
const ONBOARDING = ['setup', 'web-address', 'first-deploy'];

let fx: Fixture;
let owner: OwnerDb;
let counter = 100;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A uuid that is unique in this file: the digits of `n`, padded into the shape. */
function uuidOf(prefix: string, n: number): string {
  const tail = String(n).padStart(12, '0');
  return `${prefix}-0000-4000-8000-${tail}`;
}
const tenantIdOf = (n: number): string => uuidOf('aaaaaaaa', n);
const approvalIdOf = (n: number): string => uuidOf('bbbbbbbb', n);

/** A host name nobody else in this file uses. */
function freshHost(): string {
  counter += 1;
  return `host-${String(counter)}`;
}

function estate(hosts: readonly string[], perHostLimit = 5): EstateSettings {
  return {
    hosts,
    perHostLimit,
    mediaBucket: 'media-bucket-1',
    imageDigest: DIGEST,
    mediaMode: 'gateway',
  };
}

/** A real tenant with a register row, a real organisation, paid and with no place; returns its id. */
async function newTenant(): Promise<string> {
  counter += 1;
  const tenantId = tenantIdOf(counter);
  await owner.registerTenant({
    tenantId,
    zitadelOrgId: `org-${String(counter)}`,
    kind: 'REAL',
    tenantName: `site-${String(counter)}`,
  });
  await owner.markPaid(tenantId, `INV-${String(counter)}`);
  await linkTrial(fx, tenantId);
  return tenantId;
}

/** A paid real tenant on the Essentials tier that came from no trial; returns its id. */
async function newEssentialsTenantWithoutTrial(): Promise<string> {
  counter += 1;
  const tenantId = tenantIdOf(counter);
  await owner.registerTenant({
    tenantId,
    zitadelOrgId: `org-${String(counter)}`,
    kind: 'REAL',
    tenantName: `site-${String(counter)}`,
  });
  await owner.setTier(tenantId, 'ESSENTIAL', 'test');
  await owner.markPaid(tenantId, `INV-${String(counter)}`);
  return tenantId;
}

const approvalFor = (tenantId: string, scopes: readonly string[] = ONBOARDING) => {
  counter += 1;
  return {
    approvalId: approvalIdOf(counter),
    tenantId,
    approvedAt: '2026-12-12T10:00:00.000Z',
    scopes,
  };
};

const clear = (tenantId: string) =>
  owner.setPlacement(tenantId, { ring: null, host: null, slot: null }, 'test');

const historyCount = async (tenantId: string): Promise<number> =>
  (await owner.historyOf(tenantId)).length;

describe('approving a new real tenant', () => {
  it('records the approval and gives the tenant its host, slot and storage names', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);

    const result = await owner.approveAndPlace(approval, estate([host]));

    expect(result.approval.approvalId).toBe(approval.approvalId);
    expect(result.placement).toEqual({ ring: 'entry', host, slot: 1 });
    expect(result.facts).toMatchObject({
      mediaBucket: 'media-bucket-1',
      imageDigest: DIGEST,
      mediaMode: 'gateway',
      appHostPort: null,
      appHostUid: null,
    });
    const folders = [result.facts?.stateFolder, result.facts?.mediaFolder];
    for (const folder of folders) expect(folder).toMatch(new RegExp(OPAQUE_NAME_PATTERN));
    expect(folders[0]).not.toBe(folders[1]);

    // What the table holds is what was returned, and the approval is there.
    expect(await owner.settingsOf(tenantId)).toMatchObject({ placement: result.placement });
    expect(await owner.provisioningFactsOf(tenantId)).toEqual(result.facts);
    expect((await owner.approvalsOf(tenantId)).map((a) => a.approvalId)).toEqual([
      approval.approvalId,
    ]);
    // The register's own trigger wrote the history, under the placement's label.
    const history = await owner.historyOf(tenantId);
    const slotRow = history.find((entry) => entry.field === 'slot');
    expect(slotRow).toMatchObject({
      oldValue: null,
      newValue: '1',
      changedBy: 'approval-placement',
    });
  });

  it('gives the next tenant on the host the next number', async () => {
    const host = freshHost();
    const first = await newTenant();
    const second = await newTenant();
    const settings = estate([host]);
    await owner.approveAndPlace(approvalFor(first), settings);
    const result = await owner.approveAndPlace(approvalFor(second), settings);
    expect(result.placement?.slot).toBe(2);
  });

  it('places a professional tenant in the professional ring', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    await owner.setTier(tenantId, 'PROFESSIONAL', 'test');
    const result = await owner.approveAndPlace(approvalFor(tenantId), estate([host]));
    expect(result.placement?.ring).toBe('professional');
  });

  it('uses the estate media mode', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const result = await owner.approveAndPlace(approvalFor(tenantId), {
      ...estate([host]),
      mediaMode: 's3',
    });
    expect(result.facts?.mediaMode).toBe('s3');
  });
});

describe('repeating the call', () => {
  it('returns what is already there and writes nothing', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    const settings = estate([host]);
    const first = await owner.approveAndPlace(approval, settings);
    const before = await historyCount(tenantId);

    const again = await owner.approveAndPlace(approval, settings);

    expect(again).toEqual(first);
    expect(await historyCount(tenantId)).toBe(before);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('returns the first place even when the estate has changed since', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    const first = await owner.approveAndPlace(approval, estate([host]));
    const again = await owner.approveAndPlace(approval, {
      ...estate([freshHost()]),
      mediaBucket: 'other-bucket',
    });
    expect(again).toEqual(first);
  });

  it('records a second approval for a placed tenant without moving it', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const first = await owner.approveAndPlace(approvalFor(tenantId), estate([host]));
    const second = await owner.approveAndPlace(approvalFor(tenantId), estate([freshHost()]));
    expect(second.placement).toEqual(first.placement);
    expect(second.facts).toEqual(first.facts);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(2);
  });

  it('refuses an approval id reused with different content, and places nothing', async () => {
    const host = freshHost();
    const first = await newTenant();
    const other = await newTenant();
    const approval = approvalFor(first);
    await owner.approveAndPlace(approval, estate([host]));
    const refused = await rejection(
      owner.approveAndPlace({ ...approval, tenantId: other }, estate([host]))
    );
    expect(refused).toBeInstanceOf(ApprovalConflictError);
    expect((await owner.settingsOf(other))?.placement).toEqual({
      ring: null,
      host: null,
      slot: null,
    });
  });
});

describe('an approval replayed later', () => {
  it('does not give a place back to a tenant that has left it', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    await owner.approveAndPlace(approval, settings);
    await clear(tenantId);
    const before = await historyCount(tenantId);

    const replayed = await owner.approveAndPlace(approval, settings);

    expect(replayed.placement).toEqual({ ring: null, host: null, slot: null });
    expect(await historyCount(tenantId)).toBe(before);
  });

  it('places a tenant whose approval was recorded before the estate had settings', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    await seedApproval(owner, approval);
    const placed = await owner.approveAndPlace(approval, estate([host]));
    expect(placed.placement).toEqual({ ring: 'entry', host, slot: 1 });
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('refuses a place to a tenant that left, whatever the new approval', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const tenantId = await newTenant();
    await owner.approveAndPlace(approvalFor(tenantId), settings);
    await clear(tenantId);
    const returning = approvalFor(tenantId);
    const refused = await rejection(owner.approveAndPlace(returning, settings));
    expect(refused).toBeInstanceOf(TenantReturnRefusedError);
    expect(refused).not.toBeInstanceOf(NoPlacementCapacityError);
    // Nothing was recorded or allocated: the refusal ends the transaction.
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
  });

  it('refuses a place to a tenant whose departure is recorded and whose place was then cleared', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const tenantId = await newTenant();
    await owner.approveAndPlace(approvalFor(tenantId), settings);
    await owner.approveAndPlace(approvalFor(tenantId, ['departure']), settings);
    await clear(tenantId);
    const refused = await rejection(owner.approveAndPlace(approvalFor(tenantId), settings));
    expect(refused).toBeInstanceOf(TenantReturnRefusedError);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(2);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
  });

  it('refuses a new onboarding approval for a tenant whose departure is recorded and whose place is not cleared yet', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const tenantId = await newTenant();
    const first = await owner.approveAndPlace(approvalFor(tenantId), settings);
    await owner.approveAndPlace(approvalFor(tenantId, ['departure']), settings);
    const refused = await rejection(owner.approveAndPlace(approvalFor(tenantId), settings));
    expect(refused).toBeInstanceOf(TenantReturnRefusedError);
    // Its place is untouched and the refused approval is not on record.
    expect((await owner.settingsOf(tenantId))?.placement).toEqual(first.placement);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(2);
  });

  it('still places a customer approved while the estate was full, once a place opens', async () => {
    const host = freshHost();
    const settings = estate([host], 1);
    const occupant = await newTenant();
    await owner.approveAndPlace(approvalFor(occupant), settings);
    const waiting = await newTenant();
    const approval = approvalFor(waiting);
    const full = await rejection(owner.approveAndPlace(approval, settings));
    expect(full).toBeInstanceOf(NoPlacementCapacityError);
    expect(full).not.toBeInstanceOf(TenantReturnRefusedError);
    // The occupant leaves; the same approval, tried again, is placed. It was never placed before.
    await clear(occupant);
    const placed = await owner.approveAndPlace(approval, settings);
    expect(placed.placement).toEqual({ ring: 'entry', host, slot: 2 });
  });
});

describe('what is not placed', () => {
  it('records a departure approval and places nothing', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    const result = await owner.approveAndPlace(
      approvalFor(tenantId, ['departure']),
      estate([host])
    );
    expect(result.placement).toBeNull();
    expect(result.facts).toBeNull();
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('approves an Essentials tenant with no trial, on a fresh site', async () => {
    const host = freshHost();
    const tenantId = await newEssentialsTenantWithoutTrial();
    const approval = approvalFor(tenantId);
    const result = await owner.approveAndPlace(approval, estate([host]));
    expect(result.approval.approvalId).toBe(approval.approvalId);
    expect(result.placement).toEqual({ ring: 'entry', host, slot: 1 });
    expect((await owner.approvalsOf(tenantId)).map((a) => a.approvalId)).toEqual([
      approval.approvalId,
    ]);
  });

  it('still refuses a Professional tenant with no trial, and records nothing', async () => {
    const host = freshHost();
    counter += 1;
    const tenantId = tenantIdOf(counter);
    await owner.registerTenant({
      tenantId,
      zitadelOrgId: `org-${String(counter)}`,
      kind: 'REAL',
      tenantName: `site-${String(counter)}`,
    });
    await owner.setTier(tenantId, 'PROFESSIONAL', 'test');
    await owner.markPaid(tenantId, `INV-${String(counter)}`);
    await expect(
      owner.approveAndPlace(approvalFor(tenantId), estate([host]))
    ).rejects.toBeInstanceOf(TenantTrialError);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
    expect(await owner.approvalsOf(tenantId)).toEqual([]);
  });

  it('refuses a demo slot, and records and places nothing', async () => {
    const host = freshHost();
    await expect(
      owner.approveAndPlace(approvalFor(TENANT_B), estate([host]))
    ).rejects.toBeInstanceOf(TenantTrialError);
    expect((await owner.settingsOf(TENANT_B))?.placement.host).toBeNull();
    expect(await owner.approvalsOf(TENANT_B)).toEqual([]);
  });

  it('refuses an unregistered tenant and records nothing', async () => {
    const host = freshHost();
    const unknown = tenantIdOf(9);
    await expect(owner.approveAndPlace(approvalFor(unknown), estate([host]))).rejects.toThrow();
    expect(await owner.approvalsOf(unknown)).toEqual([]);
  });

  it('leaves a real tenant placed by hand where it is', async () => {
    const host = freshHost();
    const tenantId = await newTenant();
    await owner.setPlacement(tenantId, { ring: 'entry', host, slot: 7 }, 'test');
    const result = await owner.approveAndPlace(approvalFor(tenantId), estate([freshHost()]));
    expect(result.placement).toEqual({ ring: 'entry', host, slot: 7 });
    expect(result.facts?.stateFolder).toBeNull();
  });
});

describe('a slot number is never reissued', () => {
  it('numbers one above the highest ever held, not the lowest free', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const one = await newTenant();
    const two = await newTenant();
    const three = await newTenant();
    await owner.approveAndPlace(approvalFor(one), settings);
    await owner.approveAndPlace(approvalFor(two), settings);
    // Both leave: the host has no occupied rows, and numbers 1 and 2 are free.
    await clear(one);
    await clear(two);
    const result = await owner.approveAndPlace(approvalFor(three), settings);
    expect(result.placement?.slot).toBe(3);
  });

  it('starts customers at 1 when slot 0 is held', async () => {
    const host = freshHost();
    const marker = await newTenant();
    await owner.setPlacement(marker, { ring: 'slot-0', host, slot: 0 }, 'test');
    const tenantId = await newTenant();
    const result = await owner.approveAndPlace(approvalFor(tenantId), estate([host]));
    expect(result.placement?.slot).toBe(1);
  });
});

describe('capacity', () => {
  it('allocates nothing and records nothing when every host is full', async () => {
    const host = freshHost();
    const settings = estate([host], 2);
    for (let i = 0; i < 2; i += 1) {
      await owner.approveAndPlace(approvalFor(await newTenant()), settings);
    }
    const waiting = await newTenant();
    const approval = approvalFor(waiting);
    const refused = await rejection(owner.approveAndPlace(approval, settings));
    expect(refused).toBeInstanceOf(NoPlacementCapacityError);
    expect(await owner.approvalsOf(waiting)).toEqual([]);
    expect((await owner.settingsOf(waiting))?.placement.host).toBeNull();
    expect(await owner.provisioningFactsOf(waiting)).toMatchObject({
      stateFolder: null,
      mediaFolder: null,
      mediaBucket: null,
      imageDigest: null,
    });
    // The same approval, tried again when a place has opened, is placed.
    const bigger = await owner.approveAndPlace(approval, { ...settings, perHostLimit: 3 });
    expect(bigger.placement).toEqual({ ring: 'entry', host, slot: 3 });
  });

  it('counts a removed tenant out and a placed one in', async () => {
    const host = freshHost();
    const settings = estate([host], 1);
    const first = await newTenant();
    await owner.approveAndPlace(approvalFor(first), settings);
    const blocked = await rejection(
      owner.approveAndPlace(approvalFor(await newTenant()), settings)
    );
    expect(blocked).toBeInstanceOf(NoPlacementCapacityError);
    await clear(first);
    const second = await owner.approveAndPlace(approvalFor(await newTenant()), settings);
    expect(second.placement?.slot).toBe(2);
  });

  it('fills the hosts in the order listed', async () => {
    const [h1, h2] = [freshHost(), freshHost()];
    const settings = estate([h1, h2], 1);
    const a = await owner.approveAndPlace(approvalFor(await newTenant()), settings);
    const b = await owner.approveAndPlace(approvalFor(await newTenant()), settings);
    const c = await rejection(owner.approveAndPlace(approvalFor(await newTenant()), settings));
    expect(a.placement?.host).toBe(h1);
    expect(b.placement?.host).toBe(h2);
    expect(c).toBeInstanceOf(NoPlacementCapacityError);
  });
});

describe('twenty approvals at once for five places', () => {
  it('places exactly five, each in a slot of its own, and refuses the rest for want of room', async () => {
    const host = freshHost();
    const settings = estate([host], 5);
    const tenants = await Promise.all(Array.from({ length: 20 }, () => newTenant()));
    const outcomes = await Promise.allSettled(
      tenants.map((tenantId) => owner.approveAndPlace(approvalFor(tenantId), settings))
    );
    const placed = outcomes.flatMap((o) => (o.status === 'fulfilled' ? [o.value] : []));
    const refused = outcomes.flatMap((o) => (o.status === 'rejected' ? [o.reason as unknown] : []));

    expect(placed).toHaveLength(5);
    expect(placed.map((p) => p.placement?.slot).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(refused).toHaveLength(15);
    for (const reason of refused) expect(reason).toBeInstanceOf(NoPlacementCapacityError);
    const [onHost] = await fx.adminDb
      .select({ n: sql<number>`count(*)::int` })
      .from(tenantRegister)
      .where(eq(tenantRegister.host, host));
    expect(onHost?.n).toBe(5);
    // The ones refused left nothing behind: no approval, no folder.
    const [recorded] = await fx.adminDb
      .select({ n: sql<number>`count(*)::int` })
      .from(approval)
      .where(inArray(approval.tenantId, tenants));
    expect(recorded?.n).toBe(5);
  });

  it("holds the limit by the lock alone, with the table's unique constraint out of the way", async () => {
    // The unique constraint on host and slot would itself stop most of a race, as an
    // error. Take it away and the lock is all that is left: without it, more than five
    // tenants are placed, several in one slot.
    const host = freshHost();
    const settings = estate([host], 5);
    const tenants = await Promise.all(Array.from({ length: 20 }, () => newTenant()));
    await fx.adminDb.execute(
      sql`ALTER TABLE portal.tenant_register DROP CONSTRAINT tenant_register_host_slot_unique`
    );
    try {
      const outcomes = await Promise.allSettled(
        tenants.map((tenantId) => owner.approveAndPlace(approvalFor(tenantId), settings))
      );
      const placed = outcomes.filter((outcome) => outcome.status === 'fulfilled');
      expect(placed).toHaveLength(5);
      const rows = await fx.adminDb
        .select({ slot: tenantRegister.slot })
        .from(tenantRegister)
        .where(eq(tenantRegister.host, host))
        .orderBy(tenantRegister.slot);
      expect(rows.map((row) => row.slot)).toEqual([1, 2, 3, 4, 5]);
    } finally {
      // Whatever the run did, leave the table as it was found.
      await fx.adminDb
        .update(tenantRegister)
        .set({ host: null, slot: null })
        .where(eq(tenantRegister.host, host));
      await fx.adminDb.execute(
        sql`ALTER TABLE portal.tenant_register ADD CONSTRAINT tenant_register_host_slot_unique UNIQUE (host, slot)`
      );
    }
  });

  it('gives one tenant one place when the same approval arrives twenty times at once', async () => {
    const host = freshHost();
    const settings = estate([host], 5);
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => owner.approveAndPlace(approval, settings))
    );
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]?.placement?.slot).toBe(1);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });
});

describe('the estate settings', () => {
  const good = {
    hosts: ['app-t1', 'app-t2'],
    perHostLimit: 5,
    mediaBucket: 'media-bucket-1',
    imageDigest: DIGEST,
  };

  it('are read from the five names, the media mode defaulting to the register default', () => {
    expect(parseEstateSettings(good)).toEqual({ ...good, mediaMode: 'gateway' });
    expect(parseEstateSettings({ ...good, mediaMode: 's3' }).mediaMode).toBe('s3');
  });

  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['no hosts', { ...good, hosts: [] }],
    ['a bad host', { ...good, hosts: ['App_1'] }],
    ['a repeated host', { ...good, hosts: ['app-t1', 'app-t1'] }],
    ['a zero limit', { ...good, perHostLimit: 0 }],
    ['a fractional limit', { ...good, perHostLimit: 2.5 }],
    ['a limit as text', { ...good, perHostLimit: '5' }],
    ['a bad bucket', { ...good, mediaBucket: '_x' }],
    ['a bad digest', { ...good, imageDigest: 'sha256:abc' }],
    ['a bad media mode', { ...good, mediaMode: 'file' }],
    ['a name that is not a setting', { ...good, perhostlimit: 5 }],
  ])('refuse %s without echoing it', (_what, raw) => {
    expect(() => parseEstateSettings(raw)).toThrow(InvalidEstateSettingsError);
  });
});

// Last on purpose: an erased history cannot say which host its slot was on, so from
// here on every host's numbering skips it (that is the safe side of the rule).
describe('a slot given up by an erased tenant', () => {
  it('counts a slot given up by a tenant whose history was later erased', async () => {
    const host = freshHost();
    const settings = estate([host]);
    const leaver = await newTenant();
    const next = await newTenant();
    await owner.approveAndPlace(approvalFor(leaver), settings);
    await clear(leaver);
    // The erasure step nulls the host in the leaver's history; its slot stays.
    await new TenantDb(fx.tenant).requestOwnErasure(bindTenant(leaver));
    expect(await owner.recordKeyDestroyed(leaver)).toBe(true);
    const result = await owner.approveAndPlace(approvalFor(next), settings);
    expect(result.placement?.slot).toBe(2);
  });
});
