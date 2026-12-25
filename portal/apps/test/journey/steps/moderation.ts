import type { JourneyContext, JourneyStep } from '../walk.js';

/**
 * The moderation settings page, as a real tenant's administrator and as a demo
 * slot's. The names are written out here, not imported from the portal's
 * source: the walk checks what the image under test shows, and an import would
 * make the walk agree with the checkout instead.
 */
const FLOOR = ['THREATS', 'INCITEMENT', 'TARGETING_PACKAGE', 'CSAM_TEXT'] as const;
const COMMENT = ['HARASSMENT', 'SPAM', 'SEXUAL_CONTENT', 'SELF_HARM', 'OFF_TOPIC'] as const;

/** A real tenant's sign-in page, in its own browser context. */
export const realSignInPage: JourneyStep = {
  id: 'real-sign-in',
  actor: 'realTenant',
  go: async ({ pages, portalOrigin }) => {
    await pages.realTenant.goto(`${portalOrigin}/`);
  },
  expect: ['TEST_IDP_SIGN_IN', 'SIGN_IN_AS_REAL_ADMIN'],
};

/** The real tenant's home, with its own tenant id. */
export const realHome: JourneyStep = {
  id: 'real-home',
  actor: 'realTenant',
  go: async ({ pages, portalOrigin }) => {
    await pages.realTenant.getByRole('button', { name: 'SIGN_IN_AS_REAL_ADMIN' }).click();
    await pages.realTenant.waitForURL(`${portalOrigin}/`);
  },
  expect: ['LANDING_PLACEHOLDER', 'YOUR_TENANT_ID', 'NAV_MODERATION'],
  verify: async ({ pages, realTenantId }) =>
    (await pages.realTenant.locator('body').innerText()).includes(realTenantId)
      ? []
      : ['the home does not show the real tenant id'],
};

/** How many controls on the page carry a name containing `part`. */
async function controlsNamed(context: JourneyContext, part: string): Promise<number> {
  return context.pages.realTenant.locator(`[name*="${part}" i]`).count();
}

/**
 * A real tenant's page: the mandatory floor listed with no control, the five
 * comment checks each with a toggle and a sensitivity, nothing for the
 * absolute floor anywhere, in the text or in a control.
 */
export const moderationForRealTenant: JourneyStep = {
  id: 'moderation-settings',
  actor: 'realTenant',
  go: async ({ pages }) => {
    await pages.realTenant.getByRole('link', { name: 'NAV_MODERATION', exact: true }).click();
    await pages.realTenant.waitForURL(/\/moderation$/);
  },
  expect: [
    'MODERATION_TITLE',
    'FLOOR_HEADING',
    ...FLOOR.map((id) => `FLOOR_LABEL_${id}`),
    'APPEAL_LINK_NOT_YET_AVAILABLE',
    'COMMENT_HEADING',
    ...COMMENT.map((id) => `COMMENT_LABEL_${id}`),
    'ARTICLE_HEADING',
    'SAVE_SETTINGS',
    'SETTINGS_NOT_YET_SAVED',
  ],
  forbid: ['MEDIA_HASH', 'DEMO_NO_MODERATION_SETTINGS'],
  verify: async (context) => {
    const problems: string[] = [];
    // The absolute floor and the mandatory floor are never a switch.
    for (const part of ['media_hash', ...FLOOR.map((id) => id.toLowerCase())]) {
      const count = await controlsNamed(context, part);
      if (count !== 0) problems.push(`${String(count)} control(s) named for ${part}`);
    }
    for (const id of COMMENT) {
      const name = `comment.${id.toLowerCase()}`;
      const toggles = await context.pages.realTenant
        .locator(`input[type=checkbox][name="${name}.enabled"]`)
        .count();
      const levels = await context.pages.realTenant
        .locator(`select[name="${name}.sensitivity"]`)
        .count();
      if (toggles !== 1 || levels !== 1) problems.push(`${name} lacks its toggle or sensitivity`);
    }
    return problems;
  },
};

/** The tenant changes two checks and saves; the page the portal answers with is rendered from storage. */
export const moderationSaved: JourneyStep = {
  id: 'moderation-saved',
  actor: 'realTenant',
  go: async ({ pages }) => {
    const page = pages.realTenant;
    await page.locator('select[name="comment.harassment.sensitivity"]').selectOption('high');
    await page.locator('input[name="comment.spam.enabled"]').uncheck();
    await page.getByRole('button', { name: 'SAVE_SETTINGS' }).click();
    await page.waitForURL(/\/moderation$/);
  },
  expect: ['MODERATION_TITLE', 'COMMENT_HEADING'],
  forbid: ['SETTINGS_NOT_YET_SAVED'],
  verify: async ({ pages }) => {
    const page = pages.realTenant;
    const problems: string[] = [];
    const level = await page.locator('select[name="comment.harassment.sensitivity"]').inputValue();
    if (level !== 'high') problems.push(`the harassment sensitivity came back as ${level}`);
    if (await page.locator('input[name="comment.spam.enabled"]').isChecked()) {
      problems.push('the spam check came back switched on');
    }
    if (!(await page.locator('input[name="comment.off_topic.enabled"]').isChecked())) {
      problems.push('a check the tenant did not touch came back switched off');
    }
    return problems;
  },
};

/** A demo slot's page: a notice, and none of the configurable layers. */
export const moderationForDemo: JourneyStep = {
  id: 'moderation-demo',
  actor: 'tenant',
  // A trial's navigation does not offer moderation, so the slot's page is reached by its address.
  go: async ({ pages, portalOrigin }) => {
    await pages.tenant.goto(`${portalOrigin}/moderation`);
  },
  expect: ['MODERATION_TITLE', 'DEMO_NO_MODERATION_SETTINGS'],
  forbid: ['FLOOR_HEADING', 'COMMENT_HEADING', 'ARTICLE_HEADING', 'SAVE_SETTINGS', 'MEDIA_HASH'],
};
