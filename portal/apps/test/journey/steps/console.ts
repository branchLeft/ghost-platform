import type { JourneyStep } from '../walk.js';

/** Screen 4: the owner console's sign-in page, opened by the owner in their own browser context. */
export const consoleSignIn: JourneyStep = {
  id: 'console-sign-in',
  actor: 'owner',
  go: async ({ pages, consoleOrigin }) => {
    await pages.owner.goto(`${consoleOrigin}/`);
  },
  expect: ['TEST_IDP_SIGN_IN', 'SIGN_IN_AS_OWNER'],
};

/** Screen 5: the pending-request queue, with the Approve button against the tenant's request. */
export const approvalQueue: JourneyStep = {
  id: 'approval-queue',
  actor: 'owner',
  go: async ({ pages, consoleOrigin }) => {
    await pages.owner.getByRole('button', { name: 'SIGN_IN_AS_OWNER' }).click();
    await pages.owner.waitForURL(`${consoleOrigin}/`);
    await pages.owner.getByRole('link', { name: 'Approvals', exact: true }).click();
    await pages.owner.waitForURL(/\/requests$/);
    // A click scrolls to the button first, so only its place on the page shows that it can be seen.
    const button = pages.owner.getByRole('button', { name: 'Approve', exact: true });
    const place = await button.boundingBox();
    const list = await pages.owner.getByRole('table').boundingBox();
    if (place === null || list === null || place.x + place.width > list.x + list.width) {
      throw new Error('the Approve button is past the edge of the list, where nobody sees it');
    }
  },
  expect: ['Waiting for your approval.', 'Reference', 'Essentials', 'Approve'],
  forbid: ['Nothing is waiting.'],
};

/** The one owner click: Approve. The queue is then empty and the request is listed as approved. */
export const approved: JourneyStep = {
  id: 'approved',
  actor: 'owner',
  go: async ({ pages }) => {
    await pages.owner.getByRole('button', { name: 'Approve', exact: true }).click();
    await pages.owner.waitForURL(/\/requests$/);
  },
  expect: ['Waiting for your approval.', 'Nothing is waiting.', 'Approved.', 'approved'],
  forbid: ['REQUEST_NOT_FOUND', 'REQUEST_NOT_APPROVABLE'],
};
