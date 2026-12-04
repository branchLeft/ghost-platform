import type { JourneyStep } from '../walk.js';
import { approvalQueue, approved, consoleSignIn } from './console.js';
import { signInPage, tenantHome } from './signIn.js';
import { askForEssentials, essentialsRequested, essentialsSite, seeMyDemo } from './tenant.js';

/**
 * The documents gate on the owner's Approve, on the screens that already exist.
 * The tenant has asked for Essentials and has not yet accepted the terms and
 * the usage document, which the rig has published (`publishedDocuments`): the
 * owner presses Approve and is refused by name; the request still waits.
 */
export const approveRefused: JourneyStep = {
  id: 'approve-refused',
  actor: 'owner',
  go: async ({ pages }) => {
    await pages.owner.getByRole('button', { name: 'APPROVE', exact: true }).click();
    await pages.owner.waitForURL(/\/requests\/documents-not-accepted\/terms-usage$/);
  },
  expect: ['DOCUMENTS_NOT_ACCEPTED', 'KIND_TERMS', 'KIND_USAGE', 'BACK_TO_REQUESTS'],
  forbid: ['REQUEST_NOT_FOUND', 'REQUEST_NOT_APPROVABLE'],
};

/** Back to the queue: nothing was approved, so the request is still there with its button. */
export const requestStillWaiting: JourneyStep = {
  id: 'request-still-waiting',
  actor: 'owner',
  go: async ({ pages }) => {
    await pages.owner.getByRole('link', { name: 'BACK_TO_REQUESTS', exact: true }).click();
    await pages.owner.waitForURL(/\/requests$/);
  },
  expect: ['REQUESTS_HEADING', 'REQUEST_ID', 'TIER_ESSENTIALS', 'APPROVE'],
  forbid: ['REQUESTS_EMPTY', 'REQUESTS_APPROVED_HEADING'],
};

/** The tenant's site screen after the refusal: still the demo, nothing promoted. */
export const siteStillDemo: JourneyStep = {
  id: 'site-still-demo',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'NAV_SITE', exact: true }).click();
    await pages.tenant.waitForURL(/\/site$/);
  },
  expect: ['SITE_NOT_PROMOTED'],
  forbid: ['SITE_TIER_ESSENTIALS', 'SITE_UNAVAILABLE'],
};

/** The tenant's documents screen, with each document in force and its accept button. */
export const documentsToAccept: JourneyStep = {
  id: 'documents-to-accept',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('link', { name: 'NAV_DOCUMENTS', exact: true }).click();
    await pages.tenant.waitForURL(/\/documents$/);
  },
  expect: [
    'DOCUMENTS_HEADING',
    'JOURNEY_TERMS_TITLE',
    'JOURNEY_USAGE_TITLE',
    'ACCEPT_THIS_VERSION',
    'NOTHING_ACCEPTED_YET',
  ],
  forbid: ['NO_DOCUMENTS_IN_FORCE'],
};

/** The tenant accepts each document in force; nothing is left to accept and both are on record. */
export const documentsAccepted: JourneyStep = {
  id: 'documents-accepted',
  actor: 'tenant',
  go: async ({ pages }) => {
    const accept = pages.tenant.getByRole('button', { name: 'ACCEPT_THIS_VERSION', exact: true });
    for (let remaining = await accept.count(); remaining > 0; remaining -= 1) {
      await accept.first().click();
      await pages.tenant.waitForURL(/\/documents$/);
    }
  },
  expect: ['ACCEPTED_HEADING', 'TERMS VERSION 1 ACCEPTED_BY', 'USAGE VERSION 1 ACCEPTED_BY'],
  forbid: ['ACCEPT_THIS_VERSION', 'NOTHING_ACCEPTED_YET'],
};

/** The owner returns to the queue the refusal left, the request waiting for the same click. */
export const queueAfterAcceptance: JourneyStep = {
  id: 'queue-after-acceptance',
  actor: 'owner',
  go: async ({ pages, consoleOrigin }) => {
    await pages.owner.goto(`${consoleOrigin}/requests`);
  },
  expect: ['REQUESTS_HEADING', 'REQUEST_ID', 'TIER_ESSENTIALS', 'APPROVE'],
  forbid: ['REQUESTS_EMPTY'],
};

const UP_TO_THE_QUEUE: readonly JourneyStep[] = [
  signInPage,
  tenantHome,
  seeMyDemo,
  askForEssentials,
  essentialsRequested,
  consoleSignIn,
  approvalQueue,
];

/** Approve is refused before the tenant has accepted: the request waits and the site is still the demo. */
export const REFUSED_JOURNEY: readonly JourneyStep[] = [
  ...UP_TO_THE_QUEUE,
  approveRefused,
  requestStillWaiting,
  siteStillDemo,
];

/** The same refusal, then the tenant accepts the documents, and the owner's Approve goes through. */
export const ACCEPTED_JOURNEY: readonly JourneyStep[] = [
  ...UP_TO_THE_QUEUE,
  approveRefused,
  documentsToAccept,
  documentsAccepted,
  queueAfterAcceptance,
  approved,
  essentialsSite,
];
