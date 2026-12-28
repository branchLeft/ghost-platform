import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoStateEvent } from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// The reaper's read: the demos whose term has passed while they hold a slot.
// The term end is the database's clock, never a caller's, so the tests plant
// one backdated term (the table keeps a term seven days from its row time, so
// the planted row starts eight days back) and leave the rest on a live term.
let fx: Fixture;
let provisioner: ProvisionerDb;

const DAY = 24 * 3600 * 1000;

beforeEach(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  await fx.close();
});

/** A demo at CLAIMED, the way the admission step leaves it. */
async function claimed(): Promise<string> {
  const demoId = randomUUID();
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  return demoId;
}

/** A demo whose PROVISIONING term started `daysAgo` days ago, then LIVE. */
async function liveWithTermStartedDaysAgo(daysAgo: number): Promise<string> {
  const demoId = await claimed();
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
  return demoId;
}

/** A demo provisioned now, so its term is live. */
async function liveInTerm(): Promise<string> {
  const demoId = await claimed();
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return demoId;
}

describe('the demos whose term has passed', () => {
  it('lists a LIVE demo whose term ended, in its current state', async () => {
    const expired = await liveWithTermStartedDaysAgo(8);
    const found = await provisioner.expiredTerms();
    expect(found).toContainEqual({ demoId: expired, state: 'LIVE' });
  });

  it('does not list a demo still in its term', async () => {
    const inTerm = await liveInTerm();
    const found = await provisioner.expiredTerms();
    expect(found.map((row) => row.demoId)).not.toContain(inTerm);
  });

  it('stops listing a demo once it is PURGED', async () => {
    const expired = await liveWithTermStartedDaysAgo(8);
    await provisioner.transition(expired, 'EXPIRING');
    await provisioner.transition(expired, 'PURGED');
    const found = await provisioner.expiredTerms();
    expect(found.map((row) => row.demoId)).not.toContain(expired);
  });

  it('leaves a PROMOTING demo alone: not listed, and expireIfDue writes nothing', async () => {
    const promoting = await liveWithTermStartedDaysAgo(8);
    await provisioner.transition(promoting, 'PROMOTING');
    const found = await provisioner.expiredTerms();
    expect(found.map((row) => row.demoId)).not.toContain(promoting);
    const before = (await provisioner.history(promoting)).length;
    expect(await provisioner.expireIfDue(promoting)).toBe(false);
    expect(await provisioner.history(promoting)).toHaveLength(before);
    expect((await provisioner.currentState(promoting))?.toState).toBe('PROMOTING');
  });

  it('expireIfDue moves a passed-term LIVE demo to EXPIRING', async () => {
    const expired = await liveWithTermStartedDaysAgo(8);
    expect(await provisioner.expireIfDue(expired)).toBe(true);
    expect((await provisioner.currentState(expired))?.toState).toBe('EXPIRING');
  });

  it('expireIfDue refuses a demo extended after the list was read, and writes nothing', async () => {
    const expired = await liveWithTermStartedDaysAgo(8);
    const listed = await provisioner.expiredTerms();
    expect(listed.map((row) => row.demoId)).toContain(expired);
    await provisioner.extend(expired);
    const before = (await provisioner.history(expired)).length;
    expect(await provisioner.expireIfDue(expired)).toBe(false);
    expect(await provisioner.history(expired)).toHaveLength(before);
    expect((await provisioner.currentState(expired))?.toState).toBe('EXTENDED');
  });

  it('exclusive lets one sweep run at a time and releases the guard afterwards', async () => {
    const work = () => new Promise<string>((resolve) => setTimeout(() => resolve('ran'), 100));
    const [first, second] = await Promise.all([
      provisioner.exclusive(work),
      provisioner.exclusive(work),
    ]);
    expect([first, second].filter((r) => r === undefined)).toHaveLength(1);
    expect(await provisioner.exclusive(async () => 'again')).toBe('again');
  });

  it('expireIfDue refuses a demo still in its term', async () => {
    const inTerm = await liveInTerm();
    expect(await provisioner.expireIfDue(inTerm)).toBe(false);
    expect((await provisioner.currentState(inTerm))?.toState).toBe('LIVE');
  });
});
