import { demoRequest } from '../../../../data/src/schema.js';
import { PROSPECT_ADDRESS } from '../rig.js';
import type { JourneyContext, JourneyStep } from '../walk.js';

/**
 * The front door, from a signed-out visitor to a recorded demo request. The
 * prospect is the test provider's verified user; its record is read back from
 * the fixture database, not from the page.
 */

/** The publication name the walk submits; the record must carry it. */
export const FRONTDOOR_PUBLICATION = 'JOURNEY_PROSPECT_PUBLICATION';
/** The publication name of the refused logo; no record may carry it. */
export const FRONTDOOR_REFUSED_PUBLICATION = 'JOURNEY_LOGO_PUBLICATION';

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
  expect: ['SIGN_IN_REQUIRED_HEADING'],
  forbid: ['NO_REQUEST_HEADING', 'REQUEST_RECORDED_HEADING'],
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

/** Screen 3: the demo request form, behind the signed-in session. */
export const frontDoorForm: JourneyStep = {
  id: 'frontdoor-form',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    await pages.prospect.getByRole('button', { name: 'SIGN_IN_AS_PROSPECT', exact: true }).click();
    await pages.prospect.waitForURL(`${frontdoorOrigin}/`);
  },
  expect: ['DEMO_REQUEST_HEADING', 'ONBOARDING_NEW_TO_GHOST_QUESTION', 'SUBMIT_LABEL'],
};

/**
 * Screen 4: the form submitted with the two onboarding answers, and the
 * confirmation. The record must exist for the prospect's address, with the
 * answers and a timestamp the database set.
 */
export const frontDoorSubmitted: JourneyStep = {
  id: 'frontdoor-submitted',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    const page = pages.prospect;
    await page.getByLabel('PUBLICATION_NAME_LABEL').fill(FRONTDOOR_PUBLICATION);
    await page.getByLabel('YES_LABEL', { exact: true }).check();
    await page.getByLabel('OUTLET_TYPE_LABEL').selectOption({ index: 0 });
    await page.getByRole('button', { name: 'SUBMIT_LABEL' }).click();
    await page.waitForURL(`${frontdoorOrigin}/request`);
  },
  expect: ['DEMO_REQUEST_RECEIVED_HEADING', 'DEMO_REQUEST_RECEIVED_BODY'],
  verify: async (context) => {
    const rows = await recordsFor(context, FRONTDOOR_PUBLICATION);
    if (rows.length !== 1) return [`expected one demo request record, found ${rows.length}`];
    const [row] = rows;
    return row?.newToGhost === true && row.submittedAt instanceof Date
      ? []
      : ['the demo request record lacks its answer or its timestamp'];
  },
};

/**
 * Screen 5: a logo on the form is refused before any record is written. The
 * front door has no safety-service client on main, so every logo is refused as
 * unavailable: the walk proves the refusal and the empty record, not a
 * test-list match.
 */
export const frontDoorLogoRefused: JourneyStep = {
  id: 'frontdoor-logo-refused',
  actor: 'prospect',
  go: async ({ pages, frontdoorOrigin }) => {
    const page = pages.prospect;
    await page.goto(`${frontdoorOrigin}/`);
    await page.getByLabel('PUBLICATION_NAME_LABEL').fill(FRONTDOOR_REFUSED_PUBLICATION);
    await page.getByLabel('NO_LABEL', { exact: true }).check();
    await page.getByLabel('OUTLET_TYPE_LABEL').selectOption({ index: 0 });
    await page.getByLabel('LOGO_LABEL').fill(Buffer.from('JOURNEY_LOGO').toString('base64'));
    await page.getByRole('button', { name: 'SUBMIT_LABEL' }).click();
    await page.waitForURL(`${frontdoorOrigin}/request`);
  },
  expect: ['DEMO_REQUEST_REFUSED_BODY'],
  verify: async (context) => {
    const rows = await recordsFor(context, FRONTDOOR_REFUSED_PUBLICATION);
    return rows.length === 0 ? [] : ['a refused logo left a demo request record'];
  },
};

/** The front door's walk, in order: a refused provisioning request, then the sign-in and the form to a record. */
export const FRONTDOOR_WALK: readonly JourneyStep[] = [
  provisionRefusedSignedOut,
  frontDoorSignIn,
  frontDoorForm,
  frontDoorSubmitted,
  frontDoorLogoRefused,
];
