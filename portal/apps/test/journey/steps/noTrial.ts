/*
 * The tenant walked here is a demo slot. It came from no trial and nobody signed up as it, so it is
 * still refused. A paid sign-up with no trial is approved: it asked by signing up, and the owner's
 * queue offers it without any page of its own (`consoleSignupRequest.test.ts`).
 */

import { moveApproval } from '../../../../data/src/schema.js';
import type { JourneyContext, JourneyStep } from '../walk.js';
import { approvalQueue } from './console.js';

/**
 * The Essentials page signed in as a demo slot, which is not the alpha owner: the owner's refusal
 * sentence in place of the form. The trial is not read for a non-owner.
 */
export const noTrialPage: JourneyStep = {
  id: 'no-trial-essentials-page',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'Essentials', exact: true }).click();
    await pages.tenant.waitForURL(/\/essentials$/);
  },
  expect: ['Paid plans are not available until private beta. Reach out for more info.'],
  forbid: ['Keep my site'],
};

/** The owner's queue: the request is there, its Approve is off, and the reason is named. */
export const noTrialQueue: JourneyStep = {
  ...approvalQueue,
  id: 'no-trial-queue',
  expect: [...approvalQueue.expect, 'There is no trial to move.'],
  forbid: [...(approvalQueue.forbid ?? []), 'Mark paid and approve'],
  verify: async ({ pages }) =>
    (await pages.owner.getByRole('button', { name: 'Approve', exact: true }).isDisabled())
      ? []
      : ['Approve is not off'],
};

/** What a refused Approve must leave behind: nothing, at the API and in the database. */
const nothingRecorded = async ({ rig, demoTenantId }: JourneyContext): Promise<string[]> => [
  ...(rig.approvedAtApi() === 0 ? [] : ['the API holds an approval']),
  ...((await rig.ownerDb.approvalsOf(demoTenantId)).length === 0
    ? []
    : ['the database holds an approval']),
  ...((await rig.adminDb.select().from(moveApproval)).length === 0
    ? []
    : ['the database holds a move']),
];

/** The same form sent past its disabled button: the server refuses it by name and records nothing. */
export const noTrialRefused: JourneyStep = {
  id: 'no-trial-approve-refused',
  actor: 'owner',
  go: async ({ pages }) => {
    // A string, not a function: this project's TypeScript has no DOM library.
    await pages.owner.evaluate(
      `document.querySelector('form[action="/requests/approve"]').submit()`
    );
    await pages.owner.waitForURL(/\/requests\/blocked\/no-trial$/);
  },
  expect: ['There is no trial to move.', 'Back to approvals'],
  verify: nothingRecorded,
};

/** Back to the queue: nothing was approved. */
export const noTrialBlocked: JourneyStep = {
  id: 'no-trial-still-waiting',
  actor: 'owner',
  go: async ({ pages }) => {
    await pages.owner.getByRole('link', { name: 'Back to approvals', exact: true }).click();
    await pages.owner.waitForURL(/\/requests$/);
  },
  expect: ['Waiting for your approval.', 'There is no trial to move.'],
  forbid: ['Nothing is waiting.', 'Approved.', 'Approvals not yet recorded, being tried again:'],
  verify: nothingRecorded,
};
