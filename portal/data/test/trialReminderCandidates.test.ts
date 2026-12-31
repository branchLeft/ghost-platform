import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The reminder sweep's read and claim, against a real database built by the repository's
// migrations, run as the worker's login (a member of portal_provisioner alone), as in production.
// The candidate read names portal.move_approval.state, which the provisioner must be granted.

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

describe('ProvisionerDb.reminderCandidates', () => {
  it('runs as the provisioner without a permission error', async () => {
    const candidates = await provisioner.reminderCandidates();
    expect(Array.isArray(candidates)).toBe(true);
  });
});
