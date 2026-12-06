import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bind } from '../src/db.js';
import { EndRefusedError, ExtensionRefusedError } from '../src/demoLifecycle.js';
import { NoDemoToEndError, ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoEndRequest, demoStateEvent } from '../src/schema.js';
import { refusal, storedEventRows } from './demoHelpers.js';
import { createFixture, type Fixture } from './helpers.js';

// The prospect's request to end their own demo now, and the worker's end of it.
// The control case: with no request on record the worker moves nothing, and a
// prospect can end only the demo their own address holds.

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

const PERMISSION_DENIED = '42501';

/** A prospect with a recorded request whose demo is LIVE; returns its address and demo id. */
async function liveDemo(): Promise<{ address: string; demoId: string }> {
  const address = `prospect-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return { address, demoId };
}

async function storedEnds(demoId: string): Promise<unknown[]> {
  return fx.adminDb.select().from(demoEndRequest).where(eq(demoEndRequest.demoId, demoId));
}

describe('a prospect ends their own demo', () => {
  it('records the request for the address own demo and nothing about the term', async () => {
    const { address, demoId } = await liveDemo();
    const history = await provisioner.history(demoId);
    expect(await prospect.requestEnd(address)).toEqual({ demoId });
    expect(await storedEnds(demoId)).toHaveLength(1);
    expect(await provisioner.history(demoId)).toEqual(history);
  });

  it('is the same asked twice: one row, no error', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestEnd(address);
    await expect(prospect.requestEnd(address)).resolves.toEqual({ demoId });
    expect(await storedEnds(demoId)).toHaveLength(1);
  });

  it('is refused for an address with no demo request', async () => {
    await expect(prospect.requestEnd(`nobody-${randomUUID()}@example.test`)).rejects.toThrow(
      NoDemoToEndError
    );
  });

  it('moves the worker to EXPIRING with the end of the term at now and the issue time carried', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestEnd(address);
    expect(await provisioner.endRequested()).toContain(demoId);
    const event = await provisioner.endAtRequest(demoId);
    expect(event).toMatchObject({ fromState: 'LIVE', toState: 'EXPIRING' });
    const rows = await storedEventRows(fx.adminDb, demoId);
    const live = rows[rows.length - 2]!;
    const expiring = rows[rows.length - 1]!;
    expect(expiring.lease_issued_at).toBe(live.lease_issued_at);
    // The end is the database's clock at the write: the row's own record time.
    expect(expiring.lease_ends_at).toBe(expiring.recorded_at);
    expect(new Date(expiring.lease_ends_at!).getTime()).toBeLessThan(
      new Date(live.lease_ends_at!).getTime()
    );
    // The reaper's own query now finds it: the term has passed and it holds a slot.
    expect((await provisioner.expiredTerms()).map((row) => row.demoId)).toContain(demoId);
    expect(await provisioner.endRequested()).not.toContain(demoId);
  });

  it('ends an EXTENDED demo too, and never moves a past end later', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestExtension(address, {
      stillEvaluating: 'EVALUATING_ANSWER',
      audienceSize: 'audience-small',
      chargesReaders: false,
      moveWhen: 'move-soon',
      consent: true,
      consentWording: 'EXTENSION_CONSENT_WORDING',
    });
    await provisioner.grantExtension(demoId);
    await prospect.requestEnd(address);
    const event = await provisioner.endAtRequest(demoId);
    expect(event).toMatchObject({ fromState: 'EXTENDED', toState: 'EXPIRING' });
    // Planted: a LIVE demo whose own end is already behind it keeps that end.
    const stale = await liveDemo();
    await fx.adminDb.execute(
      sql`UPDATE portal.demo_state_event SET lease_ends_at = now() - interval '1 hour', lease_issued_at = now() - interval '2 hours' WHERE demo_id = ${stale.demoId} AND sequence = (SELECT max(sequence) FROM portal.demo_state_event WHERE demo_id = ${stale.demoId})`
    );
    await prospect.requestEnd(stale.address);
    await provisioner.endAtRequest(stale.demoId);
    const rows = await storedEventRows(fx.adminDb, stale.demoId);
    const live = rows[rows.length - 2]!;
    const expiring = rows[rows.length - 1]!;
    expect(expiring.lease_ends_at).toBe(live.lease_ends_at);
  });
});

describe('the control case: no request on record, nothing moves', () => {
  it('refuses the worker for a demo nobody asked to end, and writes nothing', async () => {
    const { demoId } = await liveDemo();
    const history = await provisioner.history(demoId);
    const refused = await provisioner.endAtRequest(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EndRefusedError);
    expect((refused as EndRefusedError).reason).toBe('request');
    expect(await provisioner.history(demoId)).toEqual(history);
    expect(await provisioner.endRequested()).not.toContain(demoId);
  });

  it('refuses the worker outside LIVE and EXTENDED even with a request on record', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestEnd(address);
    await provisioner.transition(demoId, 'EXPIRING');
    const refused = await provisioner.endAtRequest(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EndRefusedError);
    expect((refused as EndRefusedError).reason).toBe('state');
  });

  it('does not extend a demo the prospect asked to end', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestExtension(address, {
      stillEvaluating: 'EVALUATING_ANSWER',
      audienceSize: 'audience-small',
      chargesReaders: false,
      moveWhen: 'move-soon',
      consent: true,
      consentWording: 'EXTENSION_CONSENT_WORDING',
    });
    await prospect.requestEnd(address);
    await provisioner.endAtRequest(demoId);
    const refused = await provisioner.grantExtension(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExtensionRefusedError);
    expect((refused as ExtensionRefusedError).reason).toBe('ended');
  });
});

describe('what the roles may do with the table', () => {
  it('lets the front door file an end only for the demo of the address its transaction bound', async () => {
    const mine = await liveDemo();
    const theirs = await liveDemo();
    const denied = await refusal(
      prospect.run(async (tx) => {
        await bind(tx, 'portal.prospect_address', mine.address);
        await tx.insert(demoEndRequest).values({ demoId: theirs.demoId });
      })
    );
    expect(denied?.code).toBe(PERMISSION_DENIED);
    expect(await storedEnds(theirs.demoId)).toEqual([]);
  });

  it('refuses a front-door insert with nothing bound', async () => {
    const { demoId } = await liveDemo();
    const denied = await refusal(
      prospect.run((tx) => tx.insert(demoEndRequest).values({ demoId }))
    );
    expect(denied?.code).toBe(PERMISSION_DENIED);
    expect(await storedEnds(demoId)).toEqual([]);
  });

  it('gives the front door no read, update or delete of the requests', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestEnd(address);
    const read = await refusal(prospect.run((tx) => tx.select().from(demoEndRequest)));
    expect(read?.code).toBe(PERMISSION_DENIED);
    const update = await refusal(
      prospect.run((tx) =>
        tx
          .update(demoEndRequest)
          .set({ requestedAt: new Date() })
          .where(eq(demoEndRequest.demoId, demoId))
      )
    );
    expect(update?.code).toBe(PERMISSION_DENIED);
    const removal = await refusal(
      prospect.run((tx) => tx.delete(demoEndRequest).where(eq(demoEndRequest.demoId, demoId)))
    );
    expect(removal?.code).toBe(PERMISSION_DENIED);
  });

  it('gives the lifecycle worker a read and no write of the requests', async () => {
    const { address, demoId } = await liveDemo();
    await prospect.requestEnd(address);
    const read = await provisioner.run((tx) => tx.select().from(demoEndRequest));
    expect(read.some((row) => row.demoId === demoId)).toBe(true);
    const insert = await refusal(
      provisioner.run((tx) => tx.insert(demoEndRequest).values({ demoId: randomUUID() }))
    );
    expect(insert?.code).toBe(PERMISSION_DENIED);
    const removal = await refusal(
      provisioner.run((tx) => tx.delete(demoEndRequest).where(eq(demoEndRequest.demoId, demoId)))
    );
    expect(removal?.code).toBe(PERMISSION_DENIED);
  });

  it('leaves the table the only place a request is recorded: the event history gains no row until the worker acts', async () => {
    const { address, demoId } = await liveDemo();
    const before = await fx.adminDb
      .select()
      .from(demoStateEvent)
      .where(eq(demoStateEvent.demoId, demoId));
    await prospect.requestEnd(address);
    const after = await fx.adminDb
      .select()
      .from(demoStateEvent)
      .where(eq(demoStateEvent.demoId, demoId));
    expect(after).toHaveLength(before.length);
  });
});
