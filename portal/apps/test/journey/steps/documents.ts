import { documentVersion } from '../../../../data/src/schema.js';
import type { Rig } from '../rig.js';
import type { JourneyContext, JourneyStep } from '../walk.js';
import { tenantHome } from './signIn.js';

/**
 * The versioned document set. The text is test text in placeholder form; the
 * owner's real documents are written by the owner, never by this walk.
 */
const DAY_MS = 86_400_000;
const BEST_EFFORT = 'BEST_EFFORT_NOT_PROFESSIONALLY_REVIEWED';

export const SEEDED_TERMS_TITLE = 'JOURNEY_SEEDED_TERMS_TITLE';
export const SEEDED_TERMS_BODY = 'JOURNEY_SEEDED_TERMS_BODY';
export const SEEDED_LIST_TITLE = 'JOURNEY_SEEDED_LIST_TITLE';
export const SEEDED_UPCOMING_TITLE = 'JOURNEY_UPCOMING_LIST_TITLE';
const IN_FORCE_ENTRIES = [
  { name: 'JOURNEY_PROCESSOR_ONE', purpose: 'JOURNEY_PURPOSE_ONE' },
  { name: 'JOURNEY_PROCESSOR_TWO', purpose: 'JOURNEY_PURPOSE_TWO' },
];
const ADDED_ENTRY = { name: 'JOURNEY_PROCESSOR_THREE', purpose: 'JOURNEY_PURPOSE_THREE' };

/**
 * Seeds what the tenant's documents page shows: terms in force, a sub-processor
 * list in force, and a later list that adds one entry and is still inside its
 * notice period. The terms go through the owner entry point of the data layer.
 * Both lists are written as rows with a publication date in the past: the entry
 * point stamps the time of publication from the database's clock, and a page
 * only announces a list whose publication is not after the portal's own clock,
 * so a list published a moment ago would race the portal's clock. The rows keep
 * the table's own rule (a list takes effect at least its notice after it was
 * published), which the database enforces.
 */
export async function seedDocumentSet(rig: Rig): Promise<void> {
  const now = Date.now();
  await rig.ownerDb.publishDocument({
    kind: 'terms',
    title: SEEDED_TERMS_TITLE,
    body: SEEDED_TERMS_BODY,
    effectiveAt: new Date(now - 10 * DAY_MS),
  });
  await rig.adminDb.insert(documentVersion).values([
    {
      kind: 'subprocessors',
      version: 1,
      title: SEEDED_LIST_TITLE,
      body: 'JOURNEY_SEEDED_LIST_BODY',
      entries: IN_FORCE_ENTRIES,
      publishedAt: new Date(now - 60 * DAY_MS),
      effectiveAt: new Date(now - 20 * DAY_MS),
      noticeDays: 30,
    },
    {
      kind: 'subprocessors',
      version: 2,
      title: SEEDED_UPCOMING_TITLE,
      body: 'JOURNEY_UPCOMING_LIST_BODY',
      entries: [...IN_FORCE_ENTRIES, ADDED_ENTRY],
      publishedAt: new Date(now - DAY_MS),
      effectiveAt: new Date(now + 31 * DAY_MS),
      noticeDays: 30,
    },
  ]);
}

/** The documents page of a signed-in tenant, from the navigation. */
const openDocuments = async ({ pages }: JourneyContext): Promise<void> => {
  await pages.tenant.getByRole('link', { name: 'NAV_DOCUMENTS', exact: true }).click();
  await pages.tenant.waitForURL(/\/documents$/);
};

/** The tenant's home, after sign-in, says a document awaits acceptance. */
export const homeAwaitsAcceptance: JourneyStep = {
  ...tenantHome,
  id: 'tenant-home-notice',
  expect: [...tenantHome.expect, 'DOCUMENTS_AWAIT_ACCEPTANCE'],
};

/**
 * Terms and the sub-processor list, each with its version, its effective date
 * and the best-effort marking; the later list set apart as not yet live, with
 * its added entry, and with no accept form of its own.
 */
export const documentsShown: JourneyStep = {
  id: 'documents-shown',
  actor: 'tenant',
  go: openDocuments,
  expect: [
    'DOCUMENTS_HEADING',
    BEST_EFFORT,
    SEEDED_TERMS_TITLE,
    SEEDED_TERMS_BODY,
    'VERSION',
    'EFFECTIVE',
    SEEDED_LIST_TITLE,
    'JOURNEY_PROCESSOR_ONE',
    'JOURNEY_PURPOSE_ONE',
    'JOURNEY_PROCESSOR_TWO',
    'ACCEPT_THIS_VERSION',
    'UPCOMING_HEADING',
    'UPCOMING_NOT_YET_LIVE',
    SEEDED_UPCOMING_TITLE,
    'ENTRIES_ADDED',
    'JOURNEY_PROCESSOR_THREE',
    'NOTHING_ACCEPTED_YET',
  ],
  forbid: ['NO_DOCUMENTS_IN_FORCE'],
  verify: async ({ pages }) => {
    // One accept form: the terms in force. Neither list has one.
    const forms = await pages.tenant.locator('form[action="/documents/accept"]').count();
    return forms === 1 ? [] : [`${String(forms)} accept forms, expected 1`];
  },
};

/** The acceptance is recorded: who accepted which version, and when. */
export const documentAccepted: JourneyStep = {
  id: 'document-accepted',
  actor: 'tenant',
  go: async ({ pages }) => {
    await pages.tenant.getByRole('button', { name: 'ACCEPT_THIS_VERSION' }).click();
    await pages.tenant.waitForURL(/\/documents$/);
  },
  expect: ['ACCEPTED_HEADING', 'TERMS VERSION 1 ACCEPTED_BY journey-demo-admin ON'],
  forbid: ['NOTHING_ACCEPTED_YET', 'ACCEPT_THIS_VERSION'],
};

/** What the owner publishes in the console, as text typed into the form. */
export const OWNER_TITLE = 'JOURNEY_OWNER_PUBLISHED_TITLE';
export const OWNER_BODY = 'JOURNEY_OWNER_PUBLISHED_BODY';
/** A date in the past, so the version is in force when the tenant looks. */
export const OWNER_EFFECTIVE_DATE = '2026-12-01';

/** The owner's own sign-in lands on the console's home. */
export const consoleHome: JourneyStep = {
  id: 'console-home',
  actor: 'owner',
  go: async ({ pages, consoleOrigin }) => {
    await pages.owner.getByRole('button', { name: 'SIGN_IN_AS_OWNER' }).click();
    await pages.owner.waitForURL(`${consoleOrigin}/`);
  },
  expect: ['LANDING_PLACEHOLDER', 'NAV_DOCUMENTS'],
};

/** The console's document form, from the navigation. */
export const ownerDocumentsForm: JourneyStep = {
  id: 'owner-documents-form',
  actor: 'owner',
  go: async ({ pages }) => {
    await pages.owner.getByRole('link', { name: 'NAV_DOCUMENTS', exact: true }).click();
    await pages.owner.waitForURL(/\/documents$/);
  },
  expect: [
    'DOCUMENTS_HEADING',
    'DOCUMENT_KIND',
    'DOCUMENT_TITLE',
    'DOCUMENT_EFFECTIVE_DATE',
    'DOCUMENT_BODY',
    'PUBLISH',
  ],
};

/** The owner types a version and publishes it. */
export const ownerPublished: JourneyStep = {
  id: 'owner-published',
  actor: 'owner',
  go: async ({ pages }) => {
    const page = pages.owner;
    await page.locator('select[name="kind"]').selectOption('terms');
    await page.locator('input[name="title"]').fill(OWNER_TITLE);
    await page.locator('input[name="effective_date"]').fill(OWNER_EFFECTIVE_DATE);
    await page.locator('textarea[name="body"]').fill(OWNER_BODY);
    await page.getByRole('button', { name: 'PUBLISH', exact: true }).click();
    await page.waitForURL(/\/documents\/published$/);
  },
  expect: ['DOCUMENT_PUBLISHED', 'BACK_TO_DOCUMENTS'],
  forbid: ['DOCUMENT_NOT_PUBLISHED'],
};

/** The tenant's documents page shows the version the owner published, marked and dated. */
export const tenantSeesPublished: JourneyStep = {
  id: 'tenant-sees-published',
  actor: 'tenant',
  go: openDocuments,
  expect: [
    'DOCUMENTS_HEADING',
    OWNER_TITLE,
    OWNER_BODY,
    BEST_EFFORT,
    'VERSION',
    OWNER_EFFECTIVE_DATE,
    'ACCEPT_THIS_VERSION',
  ],
  forbid: ['NO_DOCUMENTS_IN_FORCE'],
};
