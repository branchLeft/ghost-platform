import { count, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NoPlacementCapacityError, type EstateSettings } from '../src/estatePlacement.js';
import { EntryRefusedError, OwnerDb, PLACEMENT_LOCK_KEY } from '../src/owner/index.js';
import type { TenantEntry } from '../src/registerPlacement.js';
import { account, tenantRegister } from '../src/schema.js';
import { TENANT_A, createFixture, linkTrial, type Fixture, seedApproval } from './helpers.js';
import { holdTransaction, type HeldTransaction } from './heldTransaction.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// `OwnerDb.registerAndPlace` against the real owner role and the real table: the row and its
// placement are one transaction under the placement advisory lock, so the lock another writer of a
// placement takes excludes it, a refusal leaves nothing behind, and each control is proven by
// sabotage on the committed source.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
});
afterAll(async () => {
  cleanupSabotageTmp();
  await fx.close();
});

let counter = 0;
/** A fresh tenant's entry: its own id, name, organisation and host, so tests do not meet. */
function entry(change: Partial<TenantEntry> = {}): TenantEntry {
  counter += 1;
  const n = String(counter);
  return {
    tenantId: `${n.padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
    name: `entry-${n}`,
    publicationName: `Entry ${n} Gazette`,
    kind: 'REAL',
    identityOrgId: `none:entry-${n}`,
    placement: { ring: 'slot-0', host: `app-e${n}`, slot: 0 },
    ...change,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the placement lock on its own session, as another writer of a placement would. */
async function holdingTheLock<T>(whileHeld: () => Promise<T>): Promise<T> {
  const held = await holdTransaction(fx.adminDb, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);
  });
  try {
    return await whileHeld();
  } finally {
    await held.end('commit');
  }
}

/**
 * Starts a call while another session holds the lock, waits a moment, and says whether the call
 * had finished by then. The lock is released afterwards and the call is allowed to finish.
 */
async function settledWhileLocked(
  call: (db: OwnerDb) => Promise<unknown>,
  db: OwnerDb
): Promise<boolean> {
  let settled = false;
  let finished: Promise<unknown> = Promise.resolve();
  const finishedWhileHeld = await holdingTheLock(async () => {
    finished = call(db).finally(() => {
      settled = true;
    });
    await sleep(700);
    return settled;
  });
  await finished;
  return finishedWhileHeld;
}

describe('registerAndPlace takes the placement lock', () => {
  it('and waits for another holder of it, then writes', async () => {
    const one = entry();
    const settled = await settledWhileLocked((db) => db.registerAndPlace(one, 'test'), owner);
    expect(settled).toBe(false);
    expect(await owner.settingsOf(one.tenantId)).toMatchObject({
      placement: one.placement,
    });
  });

  it('RED: a copy without the lock finishes while another holds it; GREEN: the shipped one waits', async () => {
    const broken = await importSabotaged<{ OwnerDb: typeof OwnerDb }>(
      'owner/index.ts',
      'await tx.execute(sql`select pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);',
      ''
    );
    const copy = new broken.OwnerDb(fx.owner);
    const finishedWhileHeld = await settledWhileLocked(
      (db) => db.registerAndPlace(entry(), 'test'),
      copy
    );
    expect(finishedWhileHeld).toBe(true);
    const shipped = await settledWhileLocked((db) => db.registerAndPlace(entry(), 'test'), owner);
    expect(shipped).toBe(false);
  });
});

describe('the placement lock is the allocation lock, from one place', () => {
  it('is the key approveAndPlace takes: both read it from estatePlacement', async () => {
    const { PLACEMENT_LOCK_KEY: defined } = await import('../src/estatePlacement.js');
    expect(PLACEMENT_LOCK_KEY).toBe(defined);
  });
});

const ESTATE = (host: string, perHostLimit: number): EstateSettings => ({
  hosts: [host],
  perHostLimit,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'c'.repeat(64)}`,
  mediaMode: 'gateway',
});

/** A real tenant with a register row and no place, and an approval to place it. */
async function waitingForAPlace(): Promise<{
  tenantId: string;
  approval: { approvalId: string; tenantId: string; approvedAt: string; scopes: string[] };
}> {
  // A customer, not a no-sign-in tenant: the approval is refused for one with no way in and no payment.
  const one = entry();
  await owner.registerTenant({
    tenantId: one.tenantId,
    zitadelOrgId: `org-${one.name}`,
    kind: 'REAL',
    tenantName: one.name,
  });
  await owner.markPaid(one.tenantId, `INV-${one.name}`);
  await linkTrial(fx, one.tenantId);
  return {
    tenantId: one.tenantId,
    approval: {
      approvalId: `${one.tenantId.slice(0, 8)}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
      tenantId: one.tenantId,
      approvedAt: '2026-12-12T10:00:00.000Z',
      scopes: ['setup', 'web-address', 'first-deploy'],
    },
  };
}

const occupied = async (host: string): Promise<number> => {
  const [row] = await fx.adminDb
    .select({ n: count() })
    .from(tenantRegister)
    .where(eq(tenantRegister.host, host));
  return row?.n ?? 0;
};

/**
 * An allocation and a registration, each started while the register is closed to writes, so both
 * have counted the host before either has written. Then the register is opened. Without the lock
 * both count one place left and both take it; with it, the second waits and counts again.
 */
async function lastPlaceContested(
  registrar: OwnerDb,
  host: string
): Promise<{ allocation: string; registration: string }> {
  const occupant = entry({ placement: { ring: 'entry', host, slot: 1 } });
  await owner.registerAndPlace(occupant, 'test');
  const waiting = await waitingForAPlace();
  const registering = entry({ placement: { ring: 'slot-0', host, slot: 0 } });
  const settle = <T>(call: Promise<T>): Promise<string> =>
    call.then(
      (done) => (typeof done === 'string' ? done : 'placed'),
      (error: unknown) =>
        error instanceof EntryRefusedError
          ? error.reason
          : error instanceof NoPlacementCapacityError
            ? 'NoPlacementCapacityError'
            : `RAW ${String(error)}`
    );
  let closed: HeldTransaction | undefined;
  try {
    closed = await holdTransaction(fx.adminDb, async (tx) => {
      await tx.execute(sql`lock table ${tenantRegister} in share row exclusive mode`);
    });
    const allocating = settle(owner.approveAndPlace(waiting.approval, ESTATE(host, 2)));
    const registering_ = settle(registrar.registerAndPlace(registering, 'test', 2));
    await sleep(800);
    await closed.end('commit');
    closed = undefined;
    return { allocation: await allocating, registration: await registering_ };
  } finally {
    await closed?.end('rollback');
  }
}

describe('an allocation and a registration at once, on a host with one place left', () => {
  it('GREEN: exactly one takes the place and the host is never over its limit', async () => {
    const host = 'app-last';
    const result = await lastPlaceContested(owner, host);
    expect(await occupied(host)).toBe(2);
    expect(
      [result.allocation, result.registration].filter((r) => r === 'placed' || r === 'created')
    ).toHaveLength(1);
    expect([result.allocation, result.registration]).toContainEqual(
      expect.stringMatching(/^(NoPlacementCapacityError|PLACEMENT_FULL)$/)
    );
  }, 30000);

  it('RED: a registration without the lock takes the place the allocation took, one over the limit', async () => {
    const broken = await importSabotaged<{ OwnerDb: typeof OwnerDb }>(
      'owner/index.ts',
      'await tx.execute(sql`select pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);',
      ''
    );
    const host = 'app-over';
    const result = await lastPlaceContested(new broken.OwnerDb(fx.owner), host);
    expect(await occupied(host)).toBe(3);
    expect(result.registration).toBe('created');
  }, 30000);
});

describe('registerAndPlace respects the estate per-host limit', () => {
  it('refuses a tenant for a full host, and leaves no row; places it where there is room', async () => {
    const host = 'app-full';
    await owner.registerAndPlace(entry({ placement: { ring: 'entry', host, slot: 1 } }), 'test');
    const turnedAway = entry({ placement: { ring: 'slot-0', host, slot: 0 } });
    await expect(owner.registerAndPlace(turnedAway, 'test', 1)).rejects.toThrow('PLACEMENT_FULL');
    expect(await owner.registrationOf(turnedAway.tenantId)).toBeNull();
    await expect(owner.registerAndPlace(turnedAway, 'test', 2)).resolves.toBe('created');
  });

  it('does not count the tenant itself when it is repeated or placed after its row', async () => {
    const host = 'app-self';
    const one = entry({ placement: { ring: 'slot-0', host, slot: 0 } });
    await owner.registerAndPlace(one, 'test', 1);
    await expect(owner.registerAndPlace(one, 'test', 1)).resolves.toBe('unchanged');
  });

  it('refuses a limit that is not a positive whole number', async () => {
    for (const bad of [0, -1, 1.5]) {
      await expect(owner.registerAndPlace(entry(), 'test', bad)).rejects.toThrow();
    }
  });
});

describe('registerAndPlace writes the row and its placement as one', () => {
  it('a new tenant has its row and placement in one insert, with one history label', async () => {
    const one = entry();
    expect(await owner.registerAndPlace(one, 'register-entry')).toBe('created');
    const changes = await owner.historyOf(one.tenantId);
    expect(changes.filter((c) => ['ring', 'host', 'slot'].includes(c.field))).not.toHaveLength(0);
    expect(changes.every((c) => c.changedBy === 'register-entry')).toBe(true);
  });

  it('an entry that differs is refused with a fixed reason and nothing is written', async () => {
    const one = entry();
    await owner.registerAndPlace(one, 'test');
    const before = await owner.historyOf(one.tenantId);
    for (const [change, reason] of [
      [{ name: 'someone-else' }, 'ENTRY_DIFFERS'],
      [{ kind: 'DEMO' as const }, 'ENTRY_DIFFERS'],
      [{ identityOrgId: 'none:other' }, 'ENTRY_DIFFERS'],
      [{ placement: { ...one.placement, slot: 3 } }, 'PLACEMENT_DIFFERS'],
    ] as const) {
      const refused = await owner.registerAndPlace({ ...one, ...change }, 'test').catch((e) => e);
      expect(refused).toBeInstanceOf(EntryRefusedError);
      expect((refused as EntryRefusedError).reason).toBe(reason);
    }
    expect(await owner.historyOf(one.tenantId)).toEqual(before);
  });

  it('RED: a copy that does not compare the name accepts a different one; GREEN: the shipped refuses', async () => {
    const broken = await importSabotaged<{ OwnerDb: typeof OwnerDb }>(
      'owner/index.ts',
      'row.tenantName !== name',
      'false'
    );
    const one = entry();
    await owner.registerAndPlace(one, 'test');
    const copy = new broken.OwnerDb(fx.owner);
    await expect(copy.registerAndPlace({ ...one, name: 'someone-else' }, 'test')).resolves.toBe(
      'unchanged'
    );
    await expect(owner.registerAndPlace({ ...one, name: 'someone-else' }, 'test')).rejects.toThrow(
      'ENTRY_DIFFERS'
    );
  });

  it('a placement another tenant holds is refused and takes the new row back with it', async () => {
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-held', slot: 4 }, 'test');
    const one = entry({ placement: { ring: 'slot-0', host: 'app-held', slot: 4 } });
    await expect(owner.registerAndPlace(one, 'test')).rejects.toThrow('PLACEMENT_TAKEN');
    expect(await owner.registrationOf(one.tenantId)).toBeNull();
    const accounts = await fx.adminDb
      .select({ id: account.accountId })
      .from(account)
      .where(eq(account.identityOrgId, one.identityOrgId));
    expect(accounts).toHaveLength(0);
  });

  it('a placement is refused if invalid before any statement runs', async () => {
    const bad = entry({ placement: { ring: 'slot-0', host: 'App T1', slot: 0 } });
    await expect(owner.registerAndPlace(bad, 'test')).rejects.toThrow();
    expect(await owner.registrationOf(bad.tenantId)).toBeNull();
  });
});

describe('a row that sign-up made is never overwritten', () => {
  async function signedUp(): Promise<TenantEntry> {
    const made = entry({ placement: { ring: 'entry', host: 'app-signup', slot: 3 } });
    const one = { ...made, identityOrgId: `org-${made.name}` };
    await owner.registerTenant({
      tenantId: one.tenantId,
      zitadelOrgId: one.identityOrgId,
      kind: 'REAL',
      tenantName: one.name,
    });
    await owner.markPaid(one.tenantId, `INV-${one.name}`);
    await linkTrial(fx, one.tenantId);
    return one;
  }

  it('one the approval placed keeps its place against an entry that names another', async () => {
    const one = await signedUp();
    const approval = {
      approvalId: `${one.tenantId.slice(0, 8)}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
      tenantId: one.tenantId,
      approvedAt: '2026-12-12T10:00:00.000Z',
      scopes: ['setup', 'web-address', 'first-deploy'],
    };
    const placed = await owner.approveAndPlace(approval, ESTATE('app-signup', 4));
    const before = await owner.settingsOf(one.tenantId);
    expect(placed.placement).not.toBeNull();
    await expect(owner.registerAndPlace(one, 'test')).rejects.toThrow('PLACEMENT_DIFFERS');
    expect(await owner.settingsOf(one.tenantId)).toEqual(before);
  });

  it('one that has left is not given a place by an entry', async () => {
    const one = await signedUp();
    await seedApproval(owner, {
      approvalId: `${one.tenantId.slice(0, 8)}-cccc-4ccc-8ccc-cccccccccccc`,
      tenantId: one.tenantId,
      approvedAt: '2026-12-12T11:00:00.000Z',
      scopes: ['departure'],
    });
    await expect(owner.registerAndPlace(one, 'test')).rejects.toThrow('TENANT_LEFT');
    expect((await owner.settingsOf(one.tenantId))?.placement.host ?? null).toBeNull();
  });

  it('one that holds a host-less register row with other details is refused, not edited', async () => {
    const one = await signedUp();
    const other = { ...one, name: `${one.name}-x` };
    await expect(owner.registerAndPlace(other, 'test')).rejects.toThrow('ENTRY_DIFFERS');
    expect((await owner.registrationOf(one.tenantId))?.tenantName).toBe(one.name);
  });
});
