import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoStateEvent } from '../src/schema.js';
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
