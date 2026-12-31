import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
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

describe('ProvisionerDb.endedCandidates', () => {
  it('runs as the provisioner without a permission error', async () => {
    const candidates = await provisioner.endedCandidates();
    expect(Array.isArray(candidates)).toBe(true);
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
