import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrialNotRunningError } from '../src/demoLifecycle.js';
import { bind, connect, enterRole } from '../src/db.js';
import { OwnerDb } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoOpenTerm, demoStateEvent } from '../src/schema.js';
import { lockDemoHold } from '../src/upgradeHold.js';
import { refusal, waitForLockWait } from './demoHelpers.js';
import { holdTransaction } from './heldTransaction.js';
import { createFixture, trialRequest, type Fixture } from './helpers.js';

// A trial the owner gave no end date: the reaper's reads leave it, every other
// trial expires as before, and the owner's stop still ends it.

let fx: Fixture;
let owner: OwnerDb;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

const DAY = 24 * 3600 * 1000;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A LIVE trial whose term began `daysAgo` days ago; the table keeps a term seven days long. */
async function liveStartedDaysAgo(
  daysAgo: number,
  withLabel = false
): Promise<{ demoId: string; address: string }> {
  const address = `${randomUUID()}@example.test`;
  const request = { ...trialRequest(`subject-${address}`), verifiedAddress: address };
  const { demoId } = await prospect.submit(request);
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  if (withLabel) await provisioner.allocateHostname(demoId);
  const issued = new Date(Date.now() - daysAgo * DAY);
  await fx.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 3,
    previousSequence: 2,
    fromState: 'CLAIMED',
    toState: 'PROVISIONING',
    leaseIssuedAt: issued,
    leaseEndsAt: new Date(issued.getTime() + 7 * DAY),
    recordedAt: issued,
  });
  await provisioner.transition(demoId, 'LIVE');
  return { demoId, address };
}

const dueIds = async (): Promise<string[]> =>
  (await provisioner.expiredTerms()).map((row) => row.demoId);

const flagRows = (demoId: string) =>
  fx.adminDb.select().from(demoOpenTerm).where(eq(demoOpenTerm.demoId, demoId));

describe('a trial with no end date', () => {
  it('is neither listed nor expired past its term, while an unflagged one still is', async () => {
    const kept = (await liveStartedDaysAgo(8)).demoId;
    const other = (await liveStartedDaysAgo(8)).demoId;
    await owner.giveNoEndDate(kept);

    expect(await dueIds()).not.toContain(kept);
    expect(await dueIds()).toContain(other);
    const before = (await provisioner.history(kept)).length;
    expect(await provisioner.expireIfDue(kept)).toBe(false);
    expect(await provisioner.history(kept)).toHaveLength(before);
    expect((await provisioner.currentState(kept))?.toState).toBe('LIVE');
    expect(await provisioner.expireIfDue(other)).toBe(true);
    expect((await provisioner.currentState(other))?.toState).toBe('EXPIRING');
  });

  it('stays when it is EXTENDED and past the extended end', async () => {
    const { demoId } = await liveStartedDaysAgo(15);
    await provisioner.extend(demoId);
    expect(await dueIds()).toContain(demoId);
    await owner.giveNoEndDate(demoId);
    expect(await dueIds()).not.toContain(demoId);
    expect(await provisioner.expireIfDue(demoId)).toBe(false);
  });

  it('is still ended by the owner’s stop', async () => {
    const { demoId } = await liveStartedDaysAgo(8);
    await provisioner.bindSlot(demoId, 0);
    await owner.giveNoEndDate(demoId);
    await owner.requestDemoStop(demoId);
    expect(await provisioner.stopRequested()).toContain(demoId);
    expect(await provisioner.claimStop(demoId, '0')).toBe(true);
    await provisioner.markKilled(demoId);
    expect((await provisioner.currentState(demoId))?.toState).toBe('KILLED');
  });

  it('is still ended when its own customer asks to end it', async () => {
    const { demoId, address } = await liveStartedDaysAgo(1);
    await owner.giveNoEndDate(demoId);
    await prospect.requestEnd(address);
    await provisioner.endAtRequest(demoId);
    expect(await dueIds()).toContain(demoId);
    expect(await provisioner.expireIfDue(demoId)).toBe(true);
  });

  it('is given once, however often it is asked', async () => {
    const { demoId } = await liveStartedDaysAgo(1);
    await owner.giveNoEndDate(demoId);
    await owner.giveNoEndDate(demoId);
    expect(await flagRows(demoId)).toHaveLength(1);
    expect(await owner.noEndDateDemoIds()).toContain(demoId);
  });

  it('is refused for a trial that is ending, and for one never begun', async () => {
    const { demoId } = await liveStartedDaysAgo(8);
    await provisioner.expireIfDue(demoId);
    await expect(owner.giveNoEndDate(demoId)).rejects.toBeInstanceOf(TrialNotRunningError);
    await expect(owner.giveNoEndDate(randomUUID())).rejects.toBeInstanceOf(TrialNotRunningError);
    expect(await flagRows(demoId)).toHaveLength(0);
  });

  it('cannot be written by the front door or the reaper’s own login', async () => {
    const { demoId } = await liveStartedDaysAgo(1);
    for (const pool of [fx.prospect, fx.provisioner]) {
      await expect(
        pool.query('insert into portal.demo_open_term (demo_id) values ($1)', [demoId])
      ).rejects.toThrow(/permission denied/);
    }
    expect(await flagRows(demoId)).toHaveLength(0);
  });

  it('is seen by an expiry that started while it was being written', async () => {
    const { demoId } = await liveStartedDaysAgo(8);
    const held = await holdTransaction(fx.adminDb, async (tx) => {
      await lockDemoHold(tx, demoId);
      await tx.insert(demoOpenTerm).values({ demoId });
    });
    const expiry = provisioner.expireIfDue(demoId);
    await waitForLockWait(fx.adminDb);
    await held.end('commit');
    expect(await expiry).toBe(false);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
  });

  it('cannot be altered or removed by the owner’s login', async () => {
    const { demoId } = await liveStartedDaysAgo(1);
    await owner.giveNoEndDate(demoId);
    const removed = await refusal(
      owner.run((tx) => tx.delete(demoOpenTerm).where(eq(demoOpenTerm.demoId, demoId)))
    );
    expect(removed?.code).toBe('42501');
  });
});

/** The demo ids a front-door session bound to `address` can read from the mark table. */
async function markRowsSeenBy(address: string | undefined): Promise<string[]> {
  const db = connect(fx.prospect);
  return db.transaction(async (tx) => {
    await enterRole(tx, 'portal_prospect');
    if (address !== undefined) await bind(tx, 'portal.prospect_address', address);
    const rows = await tx.select({ demoId: demoOpenTerm.demoId }).from(demoOpenTerm);
    return rows.map((row) => row.demoId).sort();
  });
}

describe('the front door reads its own no-end-date mark', () => {
  it('sees only the mark of its own trial, and nothing when nothing is bound', async () => {
    const mine = await liveStartedDaysAgo(1);
    const theirs = await liveStartedDaysAgo(1);
    await owner.giveNoEndDate(mine.demoId);
    await owner.giveNoEndDate(theirs.demoId);

    expect(await markRowsSeenBy(mine.address)).toEqual([mine.demoId]);
    expect(await markRowsSeenBy(theirs.address)).toEqual([theirs.demoId]);
    expect(await markRowsSeenBy(undefined)).toEqual([]);
  });

  it('shows a running trial with no end date a null end, and the stored end otherwise', async () => {
    const flagged = await liveStartedDaysAgo(1, true);
    const plain = await liveStartedDaysAgo(1, true);
    await owner.giveNoEndDate(flagged.demoId);

    const flaggedView = await prospect.ownTrial(flagged.address);
    const plainView = await prospect.ownTrial(plain.address);
    if (typeof flaggedView === 'string' || typeof plainView === 'string') {
      throw new Error('a started trial reads as not started');
    }
    expect(flaggedView?.endsAt).toBeNull();
    expect(plainView?.endsAt).toBeInstanceOf(Date);
  });

  it('shows the stored end once the customer has ended a flagged trial (EXPIRING)', async () => {
    const flagged = await liveStartedDaysAgo(1, true);
    await owner.giveNoEndDate(flagged.demoId);
    const current = await provisioner.currentState(flagged.demoId);
    if (current === undefined) throw new Error('the trial has no state');
    await fx.adminDb.insert(demoStateEvent).values({
      demoId: flagged.demoId,
      sequence: current.sequence + 1,
      previousSequence: current.sequence,
      fromState: 'LIVE',
      toState: 'EXPIRING',
      leaseIssuedAt: current.leaseIssuedAt,
      leaseEndsAt: current.leaseEndsAt,
      recordedAt: new Date(),
    });

    const view = await prospect.ownTrial(flagged.address);
    if (typeof view === 'string' || view === undefined) throw new Error('no trial view');
    expect(view.state).toBe('EXPIRING');
    expect(view.endsAt).toEqual(current.leaseEndsAt);
  });

  it('reads a request whose site has no lease yet as NOT_STARTED, and an address with no request as undefined', async () => {
    const address = `${randomUUID()}@example.test`;
    await prospect.submit({ ...trialRequest(`subject-${address}`), verifiedAddress: address });
    expect(await prospect.ownTrial(address)).toBe('NOT_STARTED');
    expect(await prospect.ownTrial(`${randomUUID()}@example.test`)).toBeUndefined();
  });
});
