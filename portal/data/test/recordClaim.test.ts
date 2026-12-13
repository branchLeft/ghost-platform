import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CLAIM_RECORDER_LABEL,
  ClaimRefused,
  ESTATE_FIRST_TENANT_NAME,
  type ClaimRefusal,
} from '../src/claimRecord.js';
import { PLACEMENT_LOCK_KEY } from '../src/estatePlacement.js';
import { OwnerDb } from '../src/owner/index.js';
import {
  FIXTURE_DATABASE,
  LOGIN_PASSWORD,
  OWNER_LOGIN,
  TENANT_B,
  createFixture,
  testPool,
  type Fixture,
} from './helpers.js';

// What an app host claimed for a tenant, recorded in the register by the one path that may:
// it fills an empty port and uid, finds an equal one, or refuses. It never touches the placement.

let fx: Fixture;
let owner: OwnerDb;
let counter = 200;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

const tenantIdOf = (n: number): string => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;
const freshHost = (): string => {
  counter += 1;
  return `claim-host-${String(counter)}`;
};

/** A real tenant, placed at `host` and `slot`; returns its id and its register name. */
async function placed(
  host: string,
  slot: number,
  tenantName?: string
): Promise<{ tenantId: string; name: string }> {
  counter += 1;
  const tenantId = tenantIdOf(counter);
  const name = tenantName ?? `claim-site-${String(counter)}`;
  await owner.registerTenant({
    tenantId,
    zitadelOrgId: `claim-org-${String(counter)}`,
    kind: 'REAL',
    tenantName: name,
  });
  await owner.setPlacement(tenantId, { ring: 'entry', host, slot }, 'test');
  return { tenantId, name };
}

const claimOf = (tenantId: string, slotName: string, port = 40000, uid = 30000) => ({
  tenantId,
  slotName,
  port,
  uid,
});

async function refusalOf(attempt: Promise<unknown>): Promise<ClaimRefusal> {
  const error = await attempt.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ClaimRefused);
  return (error as ClaimRefused).code;
}

const facts = async (tenantId: string) => {
  const f = await owner.provisioningFactsOf(tenantId);
  return { port: f?.appHostPort, uid: f?.appHostUid };
};

describe('recording a host claim', () => {
  it('fills an empty port and uid, and touches nothing else', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const before = await owner.settingsOf(tenantId);
    const historyBefore = (await owner.historyOf(tenantId)).length;

    expect(await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40004, 30001))).toBe('recorded');

    expect(await facts(tenantId)).toEqual({ port: 40004, uid: 30001 });
    expect(await owner.settingsOf(tenantId)).toEqual(before);
    const added = (await owner.historyOf(tenantId)).slice(historyBefore);
    expect(added.map((h) => h.field).sort()).toEqual(['app_host_port', 'app_host_uid']);
    expect(added.every((h) => h.changedBy === CLAIM_RECORDER_LABEL)).toBe(true);
  });

  it('finds the same claim already there and writes nothing', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40008, 30002));
    const history = (await owner.historyOf(tenantId)).length;
    expect(await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40008, 30002))).toBe('unchanged');
    expect((await owner.historyOf(tenantId)).length).toBe(history);
  });

  it('refuses a different port or uid, and writes nothing, not even the half that was empty', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40012, 30003));
    const history = (await owner.historyOf(tenantId)).length;

    expect(await refusalOf(owner.recordClaim(claimOf(tenantId, `${host}-1`, 40016, 30003)))).toBe(
      'PORT_DIFFERS'
    );
    expect(await refusalOf(owner.recordClaim(claimOf(tenantId, `${host}-1`, 40012, 30004)))).toBe(
      'UID_DIFFERS'
    );
    expect(await facts(tenantId)).toEqual({ port: 40012, uid: 30003 });

    // A register with only the uid set: a claim with another uid does not fill the port either.
    const half = await placed(host, 2);
    await owner.setProvisioningFacts(half.tenantId, { appHostUid: 30010 }, 'test');
    expect(
      await refusalOf(owner.recordClaim(claimOf(half.tenantId, `${host}-2`, 40020, 30011)))
    ).toBe('UID_DIFFERS');
    expect(await facts(half.tenantId)).toEqual({ port: null, uid: 30010 });
    expect((await owner.historyOf(tenantId)).length).toBe(history);
  });

  it('fills the one that is empty when the other is already equal', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    await owner.setProvisioningFacts(tenantId, { appHostUid: 30020 }, 'test');
    expect(await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40024, 30020))).toBe('recorded');
    expect(await facts(tenantId)).toEqual({ port: 40024, uid: 30020 });
  });
});

describe('a claim never creates, moves or removes a placement', () => {
  it('refuses a tenant with no row, one with no place, and a demo slot, and creates nothing', async () => {
    const host = freshHost();
    expect(await refusalOf(owner.recordClaim(claimOf(tenantIdOf(9999), `${host}-1`)))).toBe(
      'TENANT_UNKNOWN'
    );

    counter += 1;
    const unplaced = tenantIdOf(counter);
    await owner.registerTenant({
      tenantId: unplaced,
      zitadelOrgId: `claim-org-${String(counter)}`,
      kind: 'REAL',
      tenantName: `claim-site-${String(counter)}`,
    });
    expect(await refusalOf(owner.recordClaim(claimOf(unplaced, `${host}-1`)))).toBe(
      'TENANT_NOT_PLACED'
    );
    expect((await owner.settingsOf(unplaced))?.placement).toEqual({
      ring: null,
      host: null,
      slot: null,
    });
    expect(await facts(unplaced)).toEqual({ port: null, uid: null });

    expect(await refusalOf(owner.recordClaim(claimOf(TENANT_B, `${host}-1`)))).toBe(
      'TENANT_NOT_REAL'
    );
  });

  it('refuses a slot whose name is not the placement’s, so another tenant’s claim cannot be written here', async () => {
    const host = freshHost();
    const mine = await placed(host, 1);
    const theirs = await placed(host, 2);
    expect(await refusalOf(owner.recordClaim(claimOf(mine.tenantId, `${host}-2`)))).toBe(
      'SLOT_DIFFERS'
    );
    expect(await refusalOf(owner.recordClaim(claimOf(mine.tenantId, `other-host-1`)))).toBe(
      'SLOT_DIFFERS'
    );
    expect(await facts(mine.tenantId)).toEqual({ port: null, uid: null });
    expect(await facts(theirs.tenantId)).toEqual({ port: null, uid: null });
  });

  it('takes the estate’s first tenant’s own name at slot 0: it was named before slots were', async () => {
    const host = freshHost();
    const first = await placed(host, 0, ESTATE_FIRST_TENANT_NAME);
    expect(await owner.recordClaim(claimOf(first.tenantId, first.name, 40000, 30000))).toBe(
      'recorded'
    );
    expect(await owner.recordClaim(claimOf(first.tenantId, `${host}-0`, 40000, 30000))).toBe(
      'unchanged'
    );
  });

  it('takes no other tenant’s own name, at slot 0 or anywhere else', async () => {
    const host = freshHost();
    const notDemo = await placed(host, 0, 'not-the-demo');
    expect(await refusalOf(owner.recordClaim(claimOf(notDemo.tenantId, notDemo.name)))).toBe(
      'SLOT_DIFFERS'
    );
    expect(await facts(notDemo.tenantId)).toEqual({ port: null, uid: null });
    const customer = await placed(host, 1);
    expect(await refusalOf(owner.recordClaim(claimOf(customer.tenantId, customer.name)))).toBe(
      'SLOT_DIFFERS'
    );
    // The name is not enough on its own: the first tenant is at slot 0.
    const hostB = freshHost();
    const misplaced = await placed(hostB, 2, ESTATE_FIRST_TENANT_NAME + '-2');
    expect(
      await refusalOf(owner.recordClaim(claimOf(misplaced.tenantId, ESTATE_FIRST_TENANT_NAME)))
    ).toBe('SLOT_DIFFERS');
  });

  it('leaves host, slot and ring as they were after every outcome', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 3);
    const placement = (await owner.settingsOf(tenantId))?.placement;
    const placementRows = async (): Promise<number> =>
      (await owner.historyOf(tenantId)).filter((h) => ['host', 'slot', 'ring'].includes(h.field))
        .length;
    const placementRowsBefore = await placementRows();
    await owner.recordClaim(claimOf(tenantId, `${host}-3`, 40028, 30030));
    await refusalOf(owner.recordClaim(claimOf(tenantId, `${host}-3`, 40032, 30030)));
    await refusalOf(owner.recordClaim(claimOf(tenantId, `${host}-4`, 40028, 30030)));
    expect((await owner.settingsOf(tenantId))?.placement).toEqual(placement);
    expect(await placementRows()).toBe(placementRowsBefore);
  });

  it('refuses a port another slot on the host already holds', async () => {
    const host = freshHost();
    const a = await placed(host, 1);
    const b = await placed(host, 2);
    await owner.recordClaim(claimOf(a.tenantId, `${host}-1`, 40036, 30040));
    expect(await refusalOf(owner.recordClaim(claimOf(b.tenantId, `${host}-2`, 40036, 30041)))).toBe(
      'VALUE_TAKEN'
    );
    expect(await refusalOf(owner.recordClaim(claimOf(b.tenantId, `${host}-2`, 40040, 30040)))).toBe(
      'VALUE_TAKEN'
    );
    expect(await facts(b.tenantId)).toEqual({ port: null, uid: null });
  });
});

describe('a claim that is not the shape the host’s allocator makes', () => {
  it.each([
    ['a port not the first of a block', { port: 40001 }],
    ['a port below the host’s range', { port: 8101 }],
    ['a port past the last block', { port: 41000 }],
    ['a port that is not whole', { port: 40000.5 }],
    ['a uid below the range', { uid: 29999 }],
    ['a uid above the range', { uid: 31000 }],
    ['a slot name with a slash', { slotName: '../x' }],
    ['a slot name with a space', { slotName: 'a b' }],
    ['a slot name that is empty', { slotName: '' }],
    ['a tenant id that is not a uuid', { tenantId: 'not-a-uuid' }],
  ])('refuses %s as VALUE_INVALID', async (_name, change) => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const good = claimOf(tenantId, `${host}-1`, 40044, 30050);
    expect(await refusalOf(owner.recordClaim({ ...good, ...change }))).toBe('VALUE_INVALID');
    expect(await facts(tenantId)).toEqual({ port: null, uid: null });
  });

  it('refuses an extra field and a missing one', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const good = claimOf(tenantId, `${host}-1`, 40044, 30050);
    expect(await refusalOf(owner.recordClaim({ ...good, host: 'x' } as never))).toBe(
      'VALUE_INVALID'
    );
    const { uid: _uid, ...missing } = good;
    expect(await refusalOf(owner.recordClaim(missing as never))).toBe('VALUE_INVALID');
  });
});

/** Holds the placement lock in a transaction of its own until `release` is called. */
async function holdPlacementLock(): Promise<{ release: () => Promise<void> }> {
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let taken!: () => void;
  const held = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const transaction = drizzle(fx.owner).transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${PLACEMENT_LOCK_KEY}::bigint)`);
    taken();
    await gate;
  });
  await held;
  return {
    release: async () => {
      letGo();
      await transaction;
    },
  };
}

const pending = async (work: Promise<unknown>): Promise<boolean> => {
  const state = await Promise.race([
    work.then(
      () => 'done',
      () => 'done'
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 400)),
  ]);
  return state === 'waiting';
};

describe('the placement lock', () => {
  it('is the lock every placement takes: a recorder waits behind a placement and goes on when it ends', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const lock = await holdPlacementLock();
    const recording = owner.recordClaim(claimOf(tenantId, `${host}-1`, 40048, 30060));
    expect(await pending(recording)).toBe(true);
    expect(await facts(tenantId)).toEqual({ port: null, uid: null });
    await lock.release();
    expect(await recording).toBe('recorded');
    expect(await facts(tenantId)).toEqual({ port: 40048, uid: 30060 });
  });
});

describe('two recorders at once', () => {
  it('with different ports for one tenant: one wins, the other is refused, and the winner’s value stands', async () => {
    // Many tenants at once, so that a recorder that reads and then writes without a lock loses a
    // round to the other within the run, not once in a thousand.
    const host = freshHost();
    const tenants = await Promise.all(Array.from({ length: 24 }, (_, i) => placed(host, i + 1)));
    const rounds = await Promise.all(
      tenants.map(async ({ tenantId }, i) => {
        const settled = await Promise.allSettled([
          owner.recordClaim(
            claimOf(tenantId, `${host}-${String(i + 1)}`, 40500 + 8 * i, 30500 + i)
          ),
          owner.recordClaim(
            claimOf(tenantId, `${host}-${String(i + 1)}`, 40504 + 8 * i, 30500 + i)
          ),
        ]);
        return { tenantId, settled, first: 40500 + 8 * i, second: 40504 + 8 * i };
      })
    );
    for (const { tenantId, settled, first, second } of rounds) {
      const won = settled.filter((s) => s.status === 'fulfilled');
      const lost = settled.filter((s) => s.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(((lost[0] as PromiseRejectedResult).reason as ClaimRefused).code).toBe('PORT_DIFFERS');
      expect((await facts(tenantId)).port).toBe(
        settled[0]?.status === 'fulfilled' ? first : second
      );
    }
  });

  it('with the same claim: one records and the other finds it, and the history has one change per column', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const before = (await owner.historyOf(tenantId)).length;
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        owner.recordClaim(claimOf(tenantId, `${host}-1`, 40060, 30080))
      )
    );
    expect(outcomes.filter((o) => o === 'recorded')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'unchanged')).toHaveLength(5);
    expect((await owner.historyOf(tenantId)).length - before).toBe(2);
  });
});

describe('a recorder stopped halfway', () => {
  it('leaves neither column set, and the next run records both', async () => {
    const host = freshHost();
    const { tenantId } = await placed(host, 1);
    const lock = await holdPlacementLock();
    // A pool of its own for the recorder that will be killed: the loss of its session is the point.
    const doomed = testPool(FIXTURE_DATABASE, OWNER_LOGIN, LOGIN_PASSWORD, 1);
    doomed.on('connect', (client) => client.on('error', () => undefined));
    const recording = new OwnerDb(doomed).recordClaim(claimOf(tenantId, `${host}-1`, 40064, 30090));
    recording.catch(() => undefined);
    const outcome = recording.then(
      () => 'finished',
      () => 'stopped'
    );
    expect(await pending(recording)).toBe(true);

    // The recorder's own session is killed while it waits: the process died mid-run.
    const killed = await drizzle(fx.admin).execute(
      sql`SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'
          AND query LIKE '%pg_advisory_xact_lock%' AND pid <> pg_backend_pid()`
    );
    expect(killed.rows.length).toBeGreaterThan(0);
    expect(await outcome).toBe('stopped');
    expect(await facts(tenantId)).toEqual({ port: null, uid: null });

    await lock.release();
    await doomed.end().catch(() => undefined);
    expect(await owner.recordClaim(claimOf(tenantId, `${host}-1`, 40064, 30090))).toBe('recorded');
    expect(await facts(tenantId)).toEqual({ port: 40064, uid: 30090 });
  });
});
