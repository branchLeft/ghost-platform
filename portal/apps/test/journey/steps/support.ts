import { JOURNEY_GHOST_VERSION } from '../rig.js';
import type { JourneyStep } from '../walk.js';

/** The tenant's own words in the ticket: the two fields the form has. */
export const TICKET_CONTACT = 'journey-ticket@example.test';
export const TICKET_MESSAGE = 'JOURNEY_TICKET_MESSAGE';

/** The support form, reached from the link the tenant's home carries. */
export const supportForm: JourneyStep = {
  id: 'support-form',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'SUPPORT_LINK', exact: true }).click();
    await pages.tenant.waitForURL(/\/support\/home$/);
  },
  expect: ['SUPPORT_TITLE', 'CONTACT_ADDRESS', 'SUPPORT_MESSAGE', 'SEND_TICKET'],
  // The tenant types two things; the portal already knows the rest.
  verify: async ({ pages }) => {
    const names = await pages.tenant
      .locator('form input[name], form textarea[name], form select[name]')
      .evaluateAll((elements) => elements.map((e) => e.getAttribute('name')).sort());
    return JSON.stringify(names) === JSON.stringify(['contact', 'message'])
      ? []
      : [`the form asks for ${names.join(', ')}`];
  },
};

/**
 * The confirmation, and the email that went to the support inbox: the tenant,
 * its Ghost version and the screen it was raised from, filled in by the
 * portal, with the tenant's message below them.
 */
export const supportSent: JourneyStep = {
  id: 'support-sent',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByLabel('CONTACT_ADDRESS').fill(TICKET_CONTACT);
    await pages.tenant.getByLabel('SUPPORT_MESSAGE').fill(TICKET_MESSAGE);
    await pages.tenant.getByRole('button', { name: 'SEND_TICKET' }).click();
    await pages.tenant.waitForURL(/\/support\/sent$/);
  },
  expect: ['TICKET_SENT'],
  forbid: ['TICKET_LIMIT_REACHED'],
  verify: async ({ rig, demoTenantId }) => {
    const deadline = Date.now() + 15_000;
    while (rig.mail.delivered.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const [message] = rig.mail.delivered;
    if (message === undefined) return ['no ticket email reached the support inbox'];
    const wanted = [
      `TENANT_ID: ${demoTenantId}`,
      `GHOST_VERSION: ${JOURNEY_GHOST_VERSION}`,
      'SCREEN: HOME',
      TICKET_MESSAGE,
    ];
    const problems = wanted
      .filter((line) => !message.raw.includes(line))
      .map((line) => `the ticket email lacks ${line}`);
    return rig.mail.delivered.length === 1
      ? problems
      : [...problems, 'more than one email was sent'];
  },
};
