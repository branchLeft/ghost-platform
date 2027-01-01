import type { JourneyStep } from '../walk.js';

/** Screen 2: See my demo, from the navigation. The mock's demo is live with an address and an expiry. */
export const seeMyDemo: JourneyStep = {
  id: 'see-my-demo',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'Your trial', exact: true }).click();
    await pages.tenant.waitForURL(/\/demo$/);
  },
  expect: ['Your trial', 'Address', 'DEMO_STATE_LIVE', 'Ends'],
  forbid: ['NO_DEMO_FOUND', 'None yet', 'No end date'],
};

/** Screen 3: Ask for Essentials, the form with its one button. */
export const askForEssentials: JourneyStep = {
  id: 'ask-for-essentials',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'Essentials', exact: true }).click();
    await pages.tenant.waitForURL(/\/essentials$/);
  },
  expect: ['Move to Essentials.', 'THIRD_PARTY_OFF_ONBOARDING_LINE', 'Keep my site'],
  forbid: ['This page is for trial sites.'],
};

/** The answer to the request: it is recorded and waiting for the owner. */
export const essentialsRequested: JourneyStep = {
  id: 'essentials-requested',
  actor: 'tenant',
  go: async ({ pages }) => {
    // The customer ticks the consent box first: the form refuses an Essentials request without it.
    await pages.tenant.getByRole('checkbox').check();
    // The form also asks for a period and a mail choice; neither is defaulted.
    await pages.tenant.locator('input[name="period"][value="monthly"]').check();
    await pages.tenant.locator('input[name="mail"][value="ours"]').check();
    await pages.tenant.getByRole('button', { name: 'Keep my site' }).click();
    await pages.tenant.waitForURL(/\/essentials\/sent$/);
  },
  expect: ['Your request.'],
  forbid: [
    'You already have a request open.',
    "Essentials isn't available for this site right now.",
  ],
};

/** Screen 6: the Essentials site, once the owner has approved. A tenant still a demo sees "This is still a trial site." here. */
export const essentialsSite: JourneyStep = {
  id: 'essentials-site',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'Your site', exact: true }).click();
    await pages.tenant.waitForURL(/\/site$/);
  },
  expect: [
    'Your site.',
    'Live',
    'Essentials',
    'Invoice',
    'MOCK_INVOICE_REF_',
    'Addresses',
    'THIRD_PARTY_OFF_HEADING',
    'THIRD_PARTY_OFF_BODY',
    'THIRD_PARTY_OFF_LINK_LABEL',
  ],
  forbid: ['This is still a trial site.', "We can't show your site's details right now."],
};
