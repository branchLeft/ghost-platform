import type { Page } from 'playwright';
import { demoRequest } from '../../../../data/src/schema.js';
import words from '../../fixtures/approvedFormWords.json' with { type: 'json' };
import pages from '../../fixtures/approvedPageWords.json' with { type: 'json' };
import { PROSPECT_ADDRESS } from '../rig.js';
import type { JourneyContext, JourneyStep } from '../walk.js';

/**
 * The front door, from a signed-out visitor to a recorded demo request. The
 * prospect is the test provider's verified user; its record is read back from
 * the fixture database, not from the page.
 */

/** The publication name the walk submits; the record must carry it. */
export const FRONTDOOR_PUBLICATION = 'JOURNEY_PROSPECT_PUBLICATION';

/** The record rows the prospect's address holds for one publication name. */
async function recordsFor(context: JourneyContext, publicationName: string) {
  const rows = await context.rig.adminDb.select().from(demoRequest);
  return rows.filter(
    (row) => row.verifiedAddress === PROSPECT_ADDRESS && row.publicationName === publicationName
  );
}

/**
 * Screen 1: a signed-out visitor asks for the provisioning route. It is refused
 * with the sign-in screen, and shows no request. The check the walk is for is
 * the one in the route, before the port is called.
 */
export const provisionRefusedSignedOut: JourneyStep = {
  id: 'frontdoor-provision-refused',
  actor: 'visitor',
  go: async ({ pages, frontdoorOrigin }) => {
    await pages.visitor.goto(`${frontdoorOrigin}/provision`);
  },
  expect: [pages['login-first.1']],
  forbid: [pages['record-none.1'], pages['record.1']],
};

/** Screen 2: the test provider's sign-in, as the front door sends a prospect to it. */
export const frontDoorSignIn: JourneyStep = {
  id: 'frontdoor-sign-in',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    await pages.prospect.goto(`${frontdoorOrigin}/login`);
  },
  expect: ['TEST_IDP_SIGN_IN', 'SIGN_IN_AS_PROSPECT'],
};

/** Presses a button of the form and waits for the page the post is answered with: each has the same address. */
async function press(page: Page, name: string): Promise<void> {
  const loaded = page.waitForEvent('load');
  await page.getByRole('button', { name, exact: true }).click();
  await loaded;
}

/** The first step of the form, answered in full. */
async function answerPublication(page: Page, name: string): Promise<void> {
  await page.getByLabel(words['form-about.1']).fill(name);
  await page.getByLabel(words['form-about.2']).fill('JOURNEY_DESCRIPTION '.repeat(6));
  await page.getByLabel(words['form-kind.2'], { exact: true }).check();
  await press(page, words['form-send.1']);
}

/** Screen 3: the demo request form's first step, behind the signed-in session. */
export const frontDoorForm: JourneyStep = {
  id: 'frontdoor-form',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    await pages.prospect.getByRole('button', { name: 'SIGN_IN_AS_PROSPECT', exact: true }).click();
    await pages.prospect.waitForURL(`${frontdoorOrigin}/`);
  },
  expect: [words['form-head.1'], words['form-head.3'], words['form-send.1']],
};

/**
 * Screen 5: the form's four steps, submitted with the two onboarding answers, and the
 * confirmation. The record must exist for the prospect's address, with the
 * answers and a timestamp the database set.
 */
export const frontDoorSubmitted: JourneyStep = {
  id: 'frontdoor-submitted',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    const page = pages.prospect;
    await page.goto(`${frontdoorOrigin}/`);
    // The box for their own words is there only while the choice that asks for them is made.
    const kind = page.getByLabel(words['form-kind-other.1']);
    await kind.waitFor({ state: 'hidden' });
    await page.getByLabel(words['form-kind.3'], { exact: true }).check();
    await kind.fill('JOURNEY_KIND');
    await answerPublication(page, FRONTDOOR_PUBLICATION);
    const platform = page.getByLabel(words['form-platforms.12']);
    await platform.waitFor({ state: 'hidden' });
    await page.getByLabel(words['form-ghost.4']).selectOption('other');
    await platform.fill('JOURNEY_PLATFORM');
    await page.getByLabel(words['form-ghost.2'], { exact: true }).check();
    await press(page, words['form-send.1']);
    await press(page, words['form-send.1']);
    await press(page, words['form-send.3']);
    await page.waitForURL(`${frontdoorOrigin}/request`);
  },
  // The sent page's sentences are held back until their facts are true (factGates.ts).
  expect: [words['sent-thanks.1']],
  verify: async (context) => {
    const rows = await recordsFor(context, FRONTDOOR_PUBLICATION);
    if (rows.length !== 1) return [`expected one demo request record, found ${rows.length}`];
    const [row] = rows;
    // They went back to local news, so the kind they had typed is not recorded.
    return row?.newToGhost === true &&
      row.importSource === 'JOURNEY_PLATFORM' &&
      row.outletTypeOther === null &&
      row.submittedAt instanceof Date
      ? []
      : ['the demo request record lacks an answer or its timestamp, or holds one not asked for'];
  },
};

/**
 * Screen 4: the form asks for no logo. The front door has no safety-service client,
 * so a logo could only be refused, and one that cannot be sent is not asked for. That
 * a logo is refused where it is asked for and cannot be checked is the route's own test.
 */
export const frontDoorAsksForNoLogo: JourneyStep = {
  id: 'frontdoor-no-logo',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    const page = pages.prospect;
    await page.goto(`${frontdoorOrigin}/`);
    await answerPublication(page, FRONTDOOR_PUBLICATION);
    await page.getByLabel(words['form-ghost.3'], { exact: true }).check();
    await press(page, words['form-send.1']);
  },
  expect: [words['look.1'], words['form-look.2']],
  forbid: [words['form-logo.1']],
};

/** Screen 6: with a request on record, the front page is their trial page and not the form again. */
export const frontDoorReturns: JourneyStep = {
  id: 'frontdoor-returns',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    await pages.prospect.goto(`${frontdoorOrigin}/`);
    await pages.prospect.waitForURL(`${frontdoorOrigin}/trial`);
  },
  expect: ['Not started yet.'],
  forbid: [words['form-head.1']],
};

/** The front door's walk, in order: a refused provisioning request, then the sign-in, the form to a record, and coming back. */
export const FRONTDOOR_WALK: readonly JourneyStep[] = [
  provisionRefusedSignedOut,
  frontDoorSignIn,
  frontDoorForm,
  frontDoorAsksForNoLogo,
  frontDoorSubmitted,
  frontDoorReturns,
];
