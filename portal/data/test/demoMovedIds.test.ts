import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SLOT_COUNT } from '../src/demoStates.js';
import { OwnerDb } from '../src/owner/index.js';
import { moveApproval } from '../src/schema.js';
import { createFixture, signUpFromTrial, type Fixture } from './helpers.js';

// The owner console's read of which trials have a move approval, under the owner role: a trial
// whose tenant has an approval, live or ended, is in the set; one without, is not.

let fx: Fixture;
let owner: OwnerDb;
let nextSlot = 0;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

async function approve(tenantId: string, demoId: string, end: boolean): Promise<void> {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const approvalId = randomUUID();
  await fx.adminDb.insert(moveApproval).values({
    approvalId,
    requestId: randomUUID(),
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date(now.getTime() - 60_000),
    consentWordingVersion: 'v1',
    approvedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    signature: null,
    state: 'live',
  });
  // An approval is written live and ended later, as the owner's writer does.
  if (end) {
    await fx.adminDb
      .update(moveApproval)
      .set({ state: 'ended' })
      .where(eq(moveApproval.approvalId, approvalId));
  }
}

describe('the owner role reads which trials have a move approval', () => {
  it('lists a live-approved and an ended-approved trial, and no trial without an approval', async () => {
    const plain = await signUpFromTrial(fx, nextSlot++ % SLOT_COUNT, 'moved-plain');
    const live = await signUpFromTrial(fx, nextSlot++ % SLOT_COUNT, 'moved-live');
    const ended = await signUpFromTrial(fx, nextSlot++ % SLOT_COUNT, 'moved-ended');
    await approve(live.tenantId, live.demoId, false);
    await approve(ended.tenantId, ended.demoId, true);

    const moved = await owner.movedDemoIds();
    expect(moved.has(live.demoId), 'a live move approval must make its trial not stoppable').toBe(
      true
    );
    expect(
      moved.has(ended.demoId),
      'an ended move approval must make its trial not stoppable'
    ).toBe(true);
    expect(moved.has(plain.demoId), 'a trial with no move approval must stay stoppable').toBe(
      false
    );
  });
});
