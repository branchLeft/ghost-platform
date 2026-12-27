import type { JourneyStep } from '../walk.js';

/** Screen 2: See my demo, from the navigation. The mock's demo is live with an address and an expiry. */
export const seeMyDemo: JourneyStep = {
  id: 'see-my-demo',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'NAV_DEMO', exact: true }).click();
    await pages.tenant.waitForURL(/\/demo$/);
  },
  expect: ['SEE_MY_DEMO_HEADING', 'DEMO_ADDRESS', 'DEMO_STATE_LIVE', 'DEMO_EXPIRES'],
  forbid: ['NO_DEMO_FOUND', 'NO_ADDRESS_YET', 'NO_EXPIRY_YET'],
};

/** Screen 3: Ask for Essentials, the form with its one button. */
export const askForEssentials: JourneyStep = {
  id: 'ask-for-essentials',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'NAV_ESSENTIALS', exact: true }).click();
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

/** Screen 6: the Essentials site, once the owner has approved. A tenant still a demo sees SITE_NOT_PROMOTED here. */
export const essentialsSite: JourneyStep = {
  id: 'essentials-site',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'NAV_SITE', exact: true }).click();
    await pages.tenant.waitForURL(/\/site$/);
  },
  expect: [
    'SITE_TITLE',
    'SITE_STATE_LIVE',
    'SITE_TIER_ESSENTIALS',
    'SITE_INVOICE_LABEL',
    'MOCK_INVOICE_REF_',
    'SITE_HOSTNAMES_LABEL',
    'THIRD_PARTY_OFF_HEADING',
    'THIRD_PARTY_OFF_BODY',
    'THIRD_PARTY_OFF_LINK_LABEL',
  ],
  forbid: ['SITE_NOT_PROMOTED', 'SITE_UNAVAILABLE'],
};
