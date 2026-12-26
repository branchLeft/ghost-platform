import type { JourneyStep } from '../walk.js';

/**
 * The explainer and the FAQ, as a paying tenant sees them and as the two
 * visitors who must not: a demo slot, and a visitor who has not signed in. The
 * names are written out here, not imported from the portal's source, for the
 * reason the moderation steps give.
 */
const EXPLAINER_HEADINGS = [
  'EXPLAINER_PLATFORM_HEADING',
  'EXPLAINER_SITE_HEADING',
  'EXPLAINER_CONTENT_HEADING',
  'EXPLAINER_MEMBERS_HEADING',
  'EXPLAINER_MODERATION_HEADING',
  'EXPLAINER_DOCUMENTS_HEADING',
  'EXPLAINER_HELP_HEADING',
] as const;
const FAQ_IDS = ['FAQ_1', 'FAQ_2', 'FAQ_3', 'FAQ_4'] as const;
/** Text that only a paying tenant's explainer or FAQ shows. */
const PAYING_CONTENT = ['EXPLAINER_TITLE', ...EXPLAINER_HEADINGS, 'FAQ_TITLE', 'FAQ_1_QUESTION'];

/** The explainer, from the link the real tenant's home carries. */
export const explainerPage: JourneyStep = {
  id: 'explainer',
  actor: 'realTenant',
  go: async ({ pages }) => {
    await pages.realTenant.getByRole('link', { name: 'EXPLAINER_LINK', exact: true }).click();
    await pages.realTenant.waitForURL(/\/explainer$/);
  },
  expect: ['EXPLAINER_TITLE', ...EXPLAINER_HEADINGS],
  forbid: ['DEMO_NO_EXPLAINER'],
};

/** The FAQ, from the link the real tenant's home carries; each entry is one question with its route. */
export const faqPage: JourneyStep = {
  id: 'faq',
  actor: 'realTenant',
  go: async ({ pages }) => {
    await pages.realTenant.getByRole('link', { name: 'NAV_HOME', exact: true }).click();
    await pages.realTenant.waitForURL(/\/$/);
    await pages.realTenant.getByRole('link', { name: 'FAQ_LINK', exact: true }).click();
    await pages.realTenant.waitForURL(/\/faq$/);
  },
  expect: ['FAQ_TITLE', ...FAQ_IDS.map((id) => `${id}_QUESTION`)],
  forbid: ['DEMO_NO_EXPLAINER'],
};

/** A demo slot's /explainer: its trial guide, and none of the paying explainer's content. */
export const demoExplainer: JourneyStep = {
  id: 'demo-explainer',
  actor: 'tenant',
  go: async ({ pages, portalOrigin }) => {
    await pages.tenant.goto(`${portalOrigin}/explainer`);
  },
  expect: ['TRIAL_GUIDE_START_HEADING'],
  forbid: PAYING_CONTENT,
};

/** A demo slot's FAQ: the same notice, and none of the entries. */
export const demoFaq: JourneyStep = {
  id: 'demo-faq',
  actor: 'tenant',
  go: async ({ pages, portalOrigin }) => {
    await pages.tenant.goto(`${portalOrigin}/faq`);
  },
  expect: ['DEMO_NO_EXPLAINER'],
  forbid: PAYING_CONTENT,
};

/**
 * A visitor who has not signed in, asking for the explainer: the portal sends
 * it to the test identity provider's sign-in, and none of the content is shown.
 */
export const visitorExplainer: JourneyStep = {
  id: 'visitor-explainer',
  actor: 'visitor',
  go: async ({ pages, portalOrigin }) => {
    await pages.visitor.goto(`${portalOrigin}/explainer`);
  },
  expect: ['TEST_IDP_SIGN_IN'],
  forbid: PAYING_CONTENT,
  verify: async ({ pages }) =>
    pages.visitor.url().endsWith('/explainer') ? ['the visitor was served the explainer'] : [],
};

/** A visitor who has not signed in, asking for the FAQ: the same sign-in, and none of the entries. */
export const visitorFaq: JourneyStep = {
  id: 'visitor-faq',
  actor: 'visitor',
  go: async ({ pages, portalOrigin }) => {
    await pages.visitor.goto(`${portalOrigin}/faq`);
  },
  expect: ['TEST_IDP_SIGN_IN'],
  forbid: PAYING_CONTENT,
  verify: async ({ pages }) =>
    pages.visitor.url().endsWith('/faq') ? ['the visitor was served the FAQ'] : [],
};
