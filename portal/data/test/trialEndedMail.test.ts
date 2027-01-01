import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from '../src/prospect/index.js';
import { eq } from 'drizzle-orm';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoOpenTerm, demoStateEvent, demoUpgradeHold, tenantRegister } from '../src/schema.js';
import { createFixture, trialRequest, type Fixture } from './helpers.js';

// The ended-trial sweep's candidate read and once-per-end-date claim, against a real database
// built by the repository's migrations, run as the worker's login (a member of portal_provisioner
// alone), as in production.

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

const DAY = 24 * 60 * 60 * 1000;

/** A trial request, then LIVE with its term ending at `leaseEndsAt`, as the lifecycle leaves it. */
async function liveWithTermEndingAt(leaseEndsAt: Date): Promise<string> {
  const { demoId } = await new ProspectDb(fx.prospect).submit(
    trialRequest(`ended-${randomUUID()}`)
  );
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const issued = new Date(leaseEndsAt.getTime() - 7 * DAY);
  await fx.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 3,
    previousSequence: 2,
    fromState: 'CLAIMED',
    toState: 'PROVISIONING',
    leaseIssuedAt: issued,
    leaseEndsAt,
    recordedAt: issued,
  });
  await provisioner.transition(demoId, 'LIVE');
  return demoId;
}

describe('ProvisionerDb.endedCandidates', () => {
  it('runs as the provisioner without a permission error', async () => {
    const candidates = await provisioner.endedCandidates();
    expect(Array.isArray(candidates)).toBe(true);
  });

  it('reports a LIVE term that has not passed as not passed', async () => {
    const demoId = await liveWithTermEndingAt(new Date(Date.now() + 60 * 60 * 1000));
    const found = (await provisioner.endedCandidates()).find((c) => c.demoId === demoId);
    expect(found?.termPassed).toBe(false);
  });

  it('reports a LIVE term whose end passed a day ago as passed', async () => {
    const end = new Date(Date.now() - DAY);
    const demoId = await liveWithTermEndingAt(end);
    const found = (await provisioner.endedCandidates()).find((c) => c.demoId === demoId);
    expect(found?.termPassed).toBe(true);
    expect(found?.endsAt.getTime()).toBe(end.getTime());
  });

  it('reports a LIVE term that ended minutes ago as not passed: it runs to the end of its London day', async () => {
    // Fails only in the first minutes after London midnight, when the day has just turned over.
    const demoId = await liveWithTermEndingAt(new Date(Date.now() - 5 * 60 * 1000));
    const found = (await provisioner.endedCandidates()).find((c) => c.demoId === demoId);
    expect(found?.termPassed).toBe(false);
  });

  it('keeps a trial the reaper has purged in the candidates, with its last term end', async () => {
    const end = new Date(Date.now() - DAY);
    const demoId = await liveWithTermEndingAt(end);
    const issued = new Date(end.getTime() - 7 * DAY);
    // LIVE is sequence 4 (written by the transition above): EXPIRING, then PURGED, follow it.
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 5,
      previousSequence: 4,
      fromState: 'LIVE',
      toState: 'EXPIRING',
      leaseIssuedAt: issued,
      leaseEndsAt: end,
    });
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 6,
      previousSequence: 5,
      fromState: 'EXPIRING',
      toState: 'PURGED',
      // The table carries the term's lease on a purged row too, as the reaper's transition does.
      leaseIssuedAt: issued,
      leaseEndsAt: end,
    });
    const found = (await provisioner.endedCandidates()).find((c) => c.demoId === demoId);
    expect(found).toBeDefined();
    expect(found?.endsAt.getTime()).toBe(end.getTime());
    expect(found?.termPassed).toBe(true);
  });
});

describe('ProvisionerDb.claimEndedMail', () => {
  it('records the ended mail once per demo and end date, and a release lets the next pass retry', async () => {
    const { demoId } = await new ProspectDb(fx.prospect).submit(trialRequest('ended-mail-claim'));
    const endsAt = new Date('2026-12-19T12:00:00.000Z');
    expect(await provisioner.claimEndedMail(demoId, endsAt)).toBe(true);
    expect(await provisioner.claimEndedMail(demoId, endsAt)).toBe(false);
    await provisioner.releaseEndedMail(demoId, endsAt);
    expect(await provisioner.claimEndedMail(demoId, endsAt)).toBe(true);
    // A later end date is a new claim.
    expect(await provisioner.claimEndedMail(demoId, new Date('2027-01-19T12:00:00.000Z'))).toBe(
      true
    );
  });
});

/** A tenant's LIVE trial whose term ended a day ago, with the sign-up linked to it. */
async function passedTenantTrial(name: string): Promise<{ tenantId: string; demoId: string }> {
  const subject = `ended-tenant-${randomUUID()}`;
  const prospect = new ProspectDb(fx.prospect);
  const { demoId } = await prospect.submit(trialRequest(subject));
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const end = new Date(Date.now() - DAY);
  const issued = new Date(end.getTime() - 7 * DAY);
  await fx.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 3,
    previousSequence: 2,
    fromState: 'CLAIMED',
    toState: 'PROVISIONING',
    leaseIssuedAt: issued,
    leaseEndsAt: end,
    recordedAt: issued,
  });
  await provisioner.transition(demoId, 'LIVE');
  await prospect.signUp(subject, name);
  const [row] = await fx.adminDb
    .select({ tenantId: tenantRegister.tenantId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantName, name));
  if (row === undefined) throw new Error('the sign-up was not linked to its trial');
  return { tenantId: row.tenantId, demoId };
}

async function openHoldOn(tenantId: string, demoId: string): Promise<string> {
  const holdId = randomUUID();
  await fx.adminDb.insert(demoUpgradeHold).values({
    holdEventId: holdId,
    holdId,
    demoId,
    tenantId,
    kind: 'held',
    reason: null,
  });
  return holdId;
}

async function releaseHoldOn(tenantId: string, demoId: string, holdId: string): Promise<void> {
  await fx.adminDb.insert(demoUpgradeHold).values({
    holdEventId: randomUUID(),
    holdId,
    demoId,
    tenantId,
    kind: 'released',
    reason: 'controller-not-recorded',
  });
}

const candidateOf = async (demoId: string) =>
  (await provisioner.endedCandidates()).find((c) => c.demoId === demoId);

describe('ProvisionerDb.endedCandidates: an open upgrade hold', () => {
  it('leaves out a passed trial with an open hold, and lists it again once the hold is released', async () => {
    const name = `ended-hold-${randomUUID().slice(0, 8)}`;
    const { tenantId, demoId } = await passedTenantTrial(name);
    expect((await candidateOf(demoId))?.termPassed).toBe(true);
    const holdId = await openHoldOn(tenantId, demoId);
    expect(await candidateOf(demoId)).toBeUndefined();
    await releaseHoldOn(tenantId, demoId, holdId);
    expect((await candidateOf(demoId))?.termPassed).toBe(true);
  });
});

describe('ProvisionerDb.endedCandidates: a trial with no end date', () => {
  it('still offers a trial the customer ended: its last slot-holding state is EXPIRING, not LIVE', async () => {
    const end = new Date(Date.now() - DAY);
    const demoId = await liveWithTermEndingAt(end);
    await fx.adminDb.insert(demoOpenTerm).values({ demoId });
    const issued = new Date(end.getTime() - 7 * DAY);
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 5,
      previousSequence: 4,
      fromState: 'LIVE',
      toState: 'EXPIRING',
      leaseIssuedAt: issued,
      leaseEndsAt: end,
    });
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 6,
      previousSequence: 5,
      fromState: 'EXPIRING',
      toState: 'PURGED',
      leaseIssuedAt: issued,
      leaseEndsAt: end,
    });
    const found = await candidateOf(demoId);
    expect(found).toBeDefined();
    expect(found?.noEndDate).toBe(false);
  });

  it('leaves a LIVE trial with no end date out of the candidates', async () => {
    const demoId = await liveWithTermEndingAt(new Date(Date.now() - DAY));
    await fx.adminDb.insert(demoOpenTerm).values({ demoId });
    const found = await candidateOf(demoId);
    expect(found?.noEndDate).toBe(true);
  });
});

describe('ProvisionerDb.endedCandidates: the PURGED window', () => {
  it('leaves out a trial the reaper purged longer ago than the window', async () => {
    const end = new Date(Date.now() - 60 * DAY);
    const demoId = await liveWithTermEndingAt(end);
    const issued = new Date(end.getTime() - 7 * DAY);
    const purgedAt = new Date(Date.now() - 60 * DAY);
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 5,
      previousSequence: 4,
      fromState: 'LIVE',
      toState: 'EXPIRING',
      leaseIssuedAt: issued,
      leaseEndsAt: end,
      recordedAt: purgedAt,
    });
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 6,
      previousSequence: 5,
      fromState: 'EXPIRING',
      toState: 'PURGED',
      leaseIssuedAt: issued,
      leaseEndsAt: end,
      recordedAt: purgedAt,
    });
    expect(await candidateOf(demoId)).toBeUndefined();
  });
});
