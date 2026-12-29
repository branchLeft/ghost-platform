import { desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readDatabaseError } from '../src/databaseError.js';
import type pg from 'pg';
import { bind, connect, enterRole, type PortalRole, type Tx } from '../src/db.js';
import { LEASE_DAYS } from '../src/demoStates.js';
import { ProspectDb } from '../src/prospect/index.js';
import { demoStateEvent, hostnameRegister } from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// A signed-in customer reads the state, the lease end and the address of their own demo, and of
// no other customer's (migration 0046). The policy, not the query, does the choosing. Each case
// runs against real Postgres as the front door's role, and every statement goes through the ORM.
// The red case for the policies (a condition dropped so that every demo is read) is the M46 tamper
// entries in closedWorldFixtures.ts: the clean check refuses the altered policy, then restores it.

let fx: Fixture;
let prospect: ProspectDb;
let idA = '';
let idB = '';

const ADDRESS_A = 'customer-a@example.invalid';
const ADDRESS_B = 'customer-b@example.invalid';
const LABEL_A = 'a2a2a2a2a2a2a2a2a2a2';
const LABEL_B = 'b2b2b2b2b2b2b2b2b2b2';
const RECORDED = new Date('2026-12-01T09:00:00Z');
const LEASE_ENDS = new Date(RECORDED.getTime() + LEASE_DAYS * 24 * 60 * 60 * 1000);
const PERMISSION_DENIED = '42501';

function request(verifiedAddress: string, publicationName: string) {
  return {
    verifiedSubject: `subject-of-${verifiedAddress}`,
    verifiedAddress,
    publicationName,
    newToGhost: true,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  };
}

/** Three events for a demo, written as the admin login: VERIFIED, CLAIMED, then PROVISIONING with a lease. */
async function seedEvents(demoId: string): Promise<void> {
  await fx.adminDb.insert(demoStateEvent).values([
    {
      demoId,
      sequence: 1,
      previousSequence: null,
      fromState: null,
      toState: 'VERIFIED',
      leaseIssuedAt: null,
      leaseEndsAt: null,
      extensionDays: 0,
      recordedAt: RECORDED,
    },
    {
      demoId,
      sequence: 2,
      previousSequence: 1,
      fromState: 'VERIFIED',
      toState: 'CLAIMED',
      leaseIssuedAt: null,
      leaseEndsAt: null,
      extensionDays: 0,
      recordedAt: RECORDED,
    },
    {
      demoId,
      sequence: 3,
      previousSequence: 2,
      fromState: 'CLAIMED',
      toState: 'PROVISIONING',
      leaseIssuedAt: RECORDED,
      leaseEndsAt: LEASE_ENDS,
      extensionDays: 0,
      recordedAt: RECORDED,
    },
  ]);
}

async function seedLabel(demoId: string, label: string): Promise<void> {
  await fx.adminDb.insert(hostnameRegister).values({ label, demoId });
}

/** Runs `work` as the front door with `address` bound, or with nothing bound when null. */
function asCustomer<T>(address: string | null, work: (tx: Tx) => Promise<T>): Promise<T> {
  return prospect.run(async (tx) => {
    if (address !== null) await bind(tx, 'portal.prospect_address', address);
    return work(tx);
  });
}

/** The newest state event a customer can read for a demo: state and lease end. */
function newestState(tx: Tx, demoId: string) {
  return tx
    .select({ toState: demoStateEvent.toState, leaseEndsAt: demoStateEvent.leaseEndsAt })
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId))
    .orderBy(desc(demoStateEvent.sequence))
    .limit(1);
}

function labelOf(tx: Tx, demoId: string) {
  return tx
    .select({ label: hostnameRegister.label })
    .from(hostnameRegister)
    .where(eq(hostnameRegister.demoId, demoId));
}

async function codeOf(work: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return readDatabaseError(error)?.code;
  }
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  idA = (await prospect.submit(request(ADDRESS_A, 'NAME_OF_A'))).demoId;
  idB = (await prospect.submit(request(ADDRESS_B, 'NAME_OF_B'))).demoId;
  await seedEvents(idA);
  await seedEvents(idB);
  await seedLabel(idA, LABEL_A);
  await seedLabel(idB, LABEL_B);
}, 300000);

afterAll(async () => {
  await fx.close();
});

describe('a customer reads their own demo', () => {
  it('reads the state, the lease end and the address of the demo of the bound address', async () => {
    const state = await asCustomer(ADDRESS_A, (tx) => newestState(tx, idA));
    expect(state).toEqual([{ toState: 'PROVISIONING', leaseEndsAt: LEASE_ENDS }]);
    const label = await asCustomer(ADDRESS_A, (tx) => labelOf(tx, idA));
    expect(label).toEqual([{ label: LABEL_A }]);
  });

  it('reads nothing of another customer’s demo, by id or in a statement with no filter', async () => {
    expect(await asCustomer(ADDRESS_A, (tx) => newestState(tx, idB))).toEqual([]);
    expect(await asCustomer(ADDRESS_A, (tx) => labelOf(tx, idB))).toEqual([]);
    const allEvents = await asCustomer(ADDRESS_A, (tx) =>
      tx.select({ demoId: demoStateEvent.demoId }).from(demoStateEvent)
    );
    expect(new Set(allEvents.map((r) => r.demoId))).toEqual(new Set([idA]));
    const allLabels = await asCustomer(ADDRESS_A, (tx) =>
      tx.select({ label: hostnameRegister.label }).from(hostnameRegister)
    );
    expect(allLabels).toEqual([{ label: LABEL_A }]);
  });

  it('reads nothing when no address is bound, and nothing for an unknown one', async () => {
    expect(await asCustomer(null, (tx) => newestState(tx, idA))).toEqual([]);
    expect(await asCustomer(null, (tx) => labelOf(tx, idA))).toEqual([]);
    expect(await asCustomer('nobody@example.invalid', (tx) => labelOf(tx, idA))).toEqual([]);
  });
});

describe('a customer cannot write, and reads only the columns it is given', () => {
  it('is refused an update and a delete of its own label', async () => {
    const updated = await codeOf(() =>
      asCustomer(ADDRESS_A, (tx) =>
        tx.update(hostnameRegister).set({ label: hostnameRegister.label })
      )
    );
    expect(updated).toBe(PERMISSION_DENIED);
    const deleted = await codeOf(() => asCustomer(ADDRESS_A, (tx) => tx.delete(demoStateEvent)));
    expect(deleted).toBe(PERMISSION_DENIED);
  });

  it('is refused a new state event', async () => {
    const inserted = await codeOf(() =>
      asCustomer(ADDRESS_A, (tx) =>
        tx
          .insert(demoStateEvent)
          .values({ demoId: idA, sequence: 4, toState: 'LIVE', extensionDays: 0 })
      )
    );
    expect(inserted).toBe(PERMISSION_DENIED);
  });

  it('is refused a column it was not given, such as the time an event was recorded', async () => {
    const read = await codeOf(() =>
      asCustomer(ADDRESS_A, (tx) =>
        tx.select({ recordedAt: demoStateEvent.recordedAt }).from(demoStateEvent).limit(1)
      )
    );
    expect(read).toBe(PERMISSION_DENIED);
  });
});

describe('the other readers of the label keep the read they had (row security is on)', () => {
  /** Runs `work` in a transaction that has taken `role` on `pool`. */
  function asRole<T>(pool: pg.Pool, role: PortalRole, work: (tx: Tx) => Promise<T>): Promise<T> {
    return connect(pool).transaction(async (tx) => {
      await enterRole(tx, role);
      return work(tx);
    });
  }

  const labelsOfEveryDemo = (tx: Tx) =>
    tx
      .select({ demoId: hostnameRegister.demoId, label: hostnameRegister.label })
      .from(hostnameRegister);

  it('lets the controller read the label and demo id of every demo, as it did before', async () => {
    const rows = await asRole(fx.controller, 'portal_controller', labelsOfEveryDemo);
    expect(rows).toEqual(
      expect.arrayContaining([
        { demoId: idA, label: LABEL_A },
        { demoId: idB, label: LABEL_B },
      ])
    );
  });

  it('lets the provisioning API read the label and demo id of every demo, as it did before', async () => {
    const rows = await asRole(fx.provisioningApi, 'portal_provisioning_api', labelsOfEveryDemo);
    expect(rows).toEqual(
      expect.arrayContaining([
        { demoId: idA, label: LABEL_A },
        { demoId: idB, label: LABEL_B },
      ])
    );
  });
});
