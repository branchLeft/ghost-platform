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
});
