import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { moveApproval } from '../../../data/src/schema.js';
import { startRig, type Rig } from './rig.js';
import { seedDocumentSet } from './steps/documents.js';
import {
  ACCEPTED_JOURNEY,
  DOCUMENT_SET_WALK,
  EXPLAINER_WALK,
  FRONTDOOR_WALK,
  JOURNEY,
  MODERATION_SETTINGS_WALK,
  NO_TRIAL_JOURNEY,
  OWNER_PUBLISHES_DOCUMENT_WALK,
  PROFESSIONAL_JOURNEY,
  REFUSED_JOURNEY,
  SUPPORT_TICKET_WALK,
  visitorExplainer,
  WITHOUT_APPROVE,
} from './steps/index.js';
import { targetFromEnv } from './target.js';
import { StepFailure, walk, type JourneyContext, type JourneyStep } from './walk.js';
import words from '../fixtures/approvedFormWords.json' with { type: 'json' };
import pageWords from '../fixtures/approvedPageWords.json' with { type: 'json' };

// The portal's journey in a real browser: the tenant portal and the owner
// console as their own processes (from `dist/`, or from the image named by
// JOURNEY_IMAGE), the HTTP test identity provider, the provisioning mock and a
// mail double, and one screenshot per screen in JOURNEY_SCREENSHOT_DIR
// (default `journey-screenshots`, which CI uploads, one artifact per directory
// of a walk that shows a delivered feature). The provisioning mock is served by
// the rig itself, on a loopback port, behind the documents gate the provisioning
// service loads in production. Each test gets its own rig,
// so none depends on what another left in the database or the mock.

const OUT = resolve(process.env['JOURNEY_SCREENSHOT_DIR'] ?? 'journey-screenshots');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const target = targetFromEnv(process.env);

let browser: Browser;
let started: Rig | undefined;
let contexts: BrowserContext[] = [];

async function newContext(): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  contexts.push(context);
  return context;
}

/** The page is no wider than the window: nothing needs a sideways scroll to reach it. */
async function expectFitsWindow(page: Page, url: string): Promise<void> {
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(url);
    // A string, not a function: this project's TypeScript has no DOM library.
    const { inner, scroll } = await page.evaluate<{ inner: number; scroll: number }>(
      '({ inner: window.innerWidth, scroll: document.documentElement.scrollWidth })'
    );
    expect(scroll, `${url} at ${width}px`).toBeLessThanOrEqual(inner);
  }
}

function rigOf(): Rig {
  if (started === undefined) throw new Error('the rig did not start');
  return started;
}

/** Three browsers' worth of state: a demo's administrator, a real tenant's and the owner never share cookies. */
async function journeyContext(): Promise<JourneyContext> {
  const rig = rigOf();
  return {
    pages: {
      tenant: await (await newContext()).newPage(),
      realTenant: await (await newContext()).newPage(),
      owner: await (await newContext()).newPage(),
      visitor: await (await newContext()).newPage(),
      prospect: await (await newContext()).newPage(),
    },
    portalOrigin: rig.portalOrigin,
    consoleOrigin: rig.consoleOrigin,
    frontdoorOrigin: rig.frontdoorOrigin,
    idpOrigin: rig.idp.issuer,
    demoTenantId: rig.demoTenantId,
    realTenantId: rig.realTenantId,
    rig,
  };
}

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  started = await startRig(target);
});

afterEach(async (test) => {
  // A failed test's first clue is what the applications said.
  if (started !== undefined && test.task.result?.state === 'fail') {
    process.stderr.write(`${started.logs()}\n`);
  }
  await Promise.all(contexts.map((context) => context.close().catch(() => undefined)));
  contexts = [];
  await started?.close();
  started = undefined;
});

describe(`the portal journey in a browser (${target.kind === 'image' ? target.reference : 'built checkout'})`, () => {
  it('walks every screen in order, with the owner approving in the console, and saves one screenshot of each', async () => {
    const context = await journeyContext();
    const results = await walk(JOURNEY, context, `${OUT}/six-screens`);
    expect(results.map((r) => r.id)).toEqual(JOURNEY.map((s) => s.id));
    for (const { screenshot } of results) {
      expect(readFileSync(screenshot).subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    }
    // The tenant's own id, from the portal's home; nothing from a request chose it.
    await context.pages.tenant.goto(`${rigOf().portalOrigin}/`);
    const { customerTenantId, customerDemoId, ownerDb, adminDb } = rigOf();
    expect(await context.pages.tenant.locator('body').innerText()).toContain(customerTenantId);
    // One click left one approval and the move it starts, of the trial the customer came from.
    const approvals = await ownerDb.approvalsOf(customerTenantId);
    expect(approvals).toHaveLength(1);
    expect(await adminDb.select().from(moveApproval)).toMatchObject([
      {
        approvalId: approvals[0]?.approvalId,
        tenantId: customerTenantId,
        demoId: customerDemoId,
        state: 'live',
      },
    ]);
    // Both portals' shared header wraps: no page is wider than the window, at a phone width and at a desktop one.
    await expectFitsWindow(context.pages.tenant, `${rigOf().portalOrigin}/`);
    await expectFitsWindow(context.pages.owner, `${rigOf().consoleOrigin}/`);
  });

  it('a tenant with no trial is refused at Approve by name, and neither the API nor the database records it', async () => {
    await rigOf().requestAsDemoSlot();
    const context = await journeyContext();
    const results = await walk(NO_TRIAL_JOURNEY, context, `${OUT}/no-trial-refused`);
    expect(results.map((r) => r.id)).toEqual(NO_TRIAL_JOURNEY.map((s) => s.id));
  });

  it('control: with Approve skipped, the Essentials site screen shows the demo placeholder and the walk fails', async () => {
    const context = await journeyContext();
    const failure = await walk(WITHOUT_APPROVE, context, `${OUT}/control-no-approve`).catch(
      (e: unknown) => e
    );
    expect(failure).toBeInstanceOf(StepFailure);
    const step = failure as StepFailure;
    expect(step.stepId).toBe('essentials-site');
    expect(step.problems).toContain('missing SITE_TITLE');
    expect(step.problems).toContain('shows SITE_NOT_PROMOTED');
    expect(step.screenshot).toMatch(/essentials-site-FAILED\.png$/);
    expect(await context.pages.tenant.locator('body').innerText()).toContain('SITE_NOT_PROMOTED');
  });

  it('control: with placeholders not allowed, no screen shows the third-party-off copy, the form and the site still stand, and the portal says what it withholds', async () => {
    await started?.close();
    started = await startRig(target, { allowPlaceholderCopy: false });
    const context = await journeyContext();
    const failure = await walk(JOURNEY, context, `${OUT}/control-no-placeholder-copy`).catch(
      (e: unknown) => e
    );
    expect(failure).toBeInstanceOf(StepFailure);
    const step = failure as StepFailure;
    expect(step.stepId).toBe('ask-for-essentials');
    expect(step.problems).toEqual(['missing THIRD_PARTY_OFF_ONBOARDING_LINE']);
    const text = await context.pages.tenant.locator('body').innerText();
    expect(text).toContain('REQUEST_ESSENTIALS');
    expect(text).not.toContain('THIRD_PARTY_OFF');
    expect(rigOf().logs()).toContain('portal.copy_withheld');
  });

  it('the Professional enquiry ends at its confirmation with the mail double holding one message', async () => {
    const context = await journeyContext();
    const results = await walk(PROFESSIONAL_JOURNEY, context, `${OUT}/professional-enquiry`);
    expect(results.map((r) => r.id)).toEqual(PROFESSIONAL_JOURNEY.map((s) => s.id));
    const { mail, demoTenantId } = rigOf();
    await expect.poll(() => mail.delivered.length).toBe(1);
    const [message] = mail.delivered;
    expect(message?.raw).toContain(`PROFESSIONAL_ENQUIRY ${demoTenantId}`);
    expect(message?.raw).toContain('JOURNEY_ENQUIRY_MESSAGE');
  });

  it("the owner's Approve is refused by name before the tenant has accepted the documents, and the request and the demo are left as they were", async () => {
    await started?.close();
    started = await startRig(target, { publishedDocuments: true });
    const context = await journeyContext();
    const results = await walk(REFUSED_JOURNEY, context, `${OUT}/documents-refused`);
    expect(results.map((r) => r.id)).toEqual(REFUSED_JOURNEY.map((s) => s.id));
    for (const { screenshot } of results) {
      expect(readFileSync(screenshot).subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    }
  });

  it('once the tenant has accepted the documents on its own screen, the same Approve goes through and the site is the Essentials site', async () => {
    await started?.close();
    started = await startRig(target, { publishedDocuments: true });
    const context = await journeyContext();
    const results = await walk(ACCEPTED_JOURNEY, context, `${OUT}/documents-accepted`);
    expect(results.map((r) => r.id)).toEqual(ACCEPTED_JOURNEY.map((s) => s.id));
    for (const { screenshot } of results) {
      expect(readFileSync(screenshot).subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    }
  });

  it('the moderation settings page: a real tenant sees the floor with no switch and saves its comment checks, a demo slot sees none of the layers', async () => {
    const context = await journeyContext();
    const results = await walk(MODERATION_SETTINGS_WALK, context, `${OUT}/moderation-settings`);
    expect(results.map((r) => r.id)).toEqual(MODERATION_SETTINGS_WALK.map((s) => s.id));
  });

  it('a support ticket from the home screen reaches the inbox with the tenant, its Ghost version and the screen filled in', async () => {
    const context = await journeyContext();
    const results = await walk(SUPPORT_TICKET_WALK, context, `${OUT}/support-ticket`);
    expect(results.map((r) => r.id)).toEqual(SUPPORT_TICKET_WALK.map((s) => s.id));
  });

  it('the document set: terms and the sub-processor list marked and dated, the later list set apart as not yet live, and the tenant accepts', async () => {
    await seedDocumentSet(rigOf());
    const context = await journeyContext();
    const results = await walk(DOCUMENT_SET_WALK, context, `${OUT}/document-set`);
    expect(results.map((r) => r.id)).toEqual(DOCUMENT_SET_WALK.map((s) => s.id));
  });

  it('the explainer and the FAQ: a paying tenant reads both from its home, a demo slot and a signed-out visitor are refused', async () => {
    const context = await journeyContext();
    const results = await walk(EXPLAINER_WALK, context, `${OUT}/explainer`);
    expect(results.map((r) => r.id)).toEqual(EXPLAINER_WALK.map((s) => s.id));
    for (const { screenshot } of results) {
      expect(readFileSync(screenshot).subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    }
  });

  it('control: a signed-out visitor handed a signed-in tenant page is shown the explainer, so the refusal assertion fails', async () => {
    const context = await journeyContext();
    // The control stands in for the route made public: the visitor's page is a
    // signed-in real tenant's, which the portal would serve the explainer to.
    const asPublic = { ...context, pages: { ...context.pages, visitor: context.pages.realTenant } };
    const steps = EXPLAINER_WALK.slice(0, 2).concat(visitorExplainer);
    const failure = await walk(steps, asPublic, `${OUT}/control-explainer-public`).catch(
      (e: unknown) => e
    );
    expect(failure).toBeInstanceOf(StepFailure);
    expect((failure as StepFailure).stepId).toBe('visitor-explainer');
    expect((failure as StepFailure).problems).toContain('missing TEST_IDP_SIGN_IN');
    expect((failure as StepFailure).problems).toContain('shows EXPLAINER_TITLE');
  });

  it('the owner publishes a document version in the console and the tenant portal shows it', async () => {
    const context = await journeyContext();
    const results = await walk(
      OWNER_PUBLISHES_DOCUMENT_WALK,
      context,
      `${OUT}/owner-publishes-document`
    );
    expect(results.map((r) => r.id)).toEqual(OWNER_PUBLISHES_DOCUMENT_WALK.map((s) => s.id));
  });

  it('control: with nothing published the home carries no notice that a document awaits acceptance, so the document walk fails on it', async () => {
    const context = await journeyContext();
    const failure = await walk(DOCUMENT_SET_WALK, context, `${OUT}/control-no-documents`).catch(
      (e: unknown) => e
    );
    expect(failure).toBeInstanceOf(StepFailure);
    expect((failure as StepFailure).stepId).toBe('tenant-home-notice');
  });

  it('control: a moderation page cannot pass for a real tenant with a demo slot signed in', async () => {
    const context = await journeyContext();
    const asDemo: JourneyStep[] = MODERATION_SETTINGS_WALK.map((step) =>
      step.id === 'moderation-demo' ? { ...step, forbid: ['DEMO_NO_MODERATION_SETTINGS'] } : step
    );
    const failure = await walk(asDemo, context, `${OUT}/control-moderation-demo`).catch(
      (e: unknown) => e
    );
    expect((failure as StepFailure).stepId).toBe('moderation-demo');
    expect((failure as StepFailure).problems).toEqual(['shows DEMO_NO_MODERATION_SETTINGS']);
  });

  it('fails a step whose screen lacks its expected placeholder, naming it', async () => {
    const context = await journeyContext();
    const sabotaged: JourneyStep[] = JOURNEY.map((step) =>
      step.id === 'tenant-home' ? { ...step, expect: [...step.expect, 'NOT_ON_THIS_SCREEN'] } : step
    );
    const failure = await walk(sabotaged, context, `${OUT}/control-missing-text`).catch(
      (e: unknown) => e
    );
    expect(failure).toBeInstanceOf(StepFailure);
    expect((failure as StepFailure).stepId).toBe('tenant-home');
    expect((failure as StepFailure).problems).toEqual(['missing NOT_ON_THIS_SCREEN']);
    expect((failure as StepFailure).screenshot).toMatch(/02-tenant-home-FAILED\.png$/);
  });

  it('fails a step whose screen shows text it must not', async () => {
    const context = await journeyContext();
    const sabotaged: JourneyStep[] = JOURNEY.map((step) =>
      step.id === 'tenant-home' ? { ...step, forbid: ['LANDING_PLACEHOLDER'] } : step
    );
    const failure = await walk(sabotaged, context, `${OUT}/control-forbidden-text`).catch(
      (e: unknown) => e
    );
    expect((failure as StepFailure).problems).toEqual(['shows LANDING_PLACEHOLDER']);
  });
});

describe('the front door in a browser', () => {
  it('a signed-out provisioning request is refused; a prospect signs in, submits the form and a record exists; the form asks for no logo', async () => {
    const context = await journeyContext();
    const results = await walk(FRONTDOOR_WALK, context, `${OUT}/front-door`);
    expect(results.map((r) => r.id)).toEqual(FRONTDOOR_WALK.map((s) => s.id));
  });

  // Each control runs the built front door with one check taken out. The walk
  // must stop at the step that checks it, and no other.
  it.skipIf(target.kind !== 'dist')(
    'control: with the signed-in check removed from the provisioning route, the refusal step is red and the walk stops there',
    async () => {
      await started?.close();
      started = await startRig(target, {
        frontdoorSabotage: {
          file: 'provisionRoute.js',
          from: 'if (request.verifiedAddress === undefined)',
          to: 'if (false)',
        },
      });
      const context = await journeyContext();
      const failure = await walk(
        FRONTDOOR_WALK,
        context,
        `${OUT}/control-front-door-provision`
      ).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(StepFailure);
      expect((failure as StepFailure).stepId).toBe('frontdoor-provision-refused');
      expect((failure as StepFailure).problems).toContain(`missing ${pageWords['login-first.1']}`);
    }
  );

  it.skipIf(target.kind !== 'dist')(
    'control: with the form asking for a logo it cannot check, the logo step is red and the walk stops there',
    async () => {
      await started?.close();
      started = await startRig(target, {
        frontdoorSabotage: {
          file: 'demoRequestPage.js',
          from: "name !== 'logo' || choices.logos",
          to: 'true',
        },
      });
      const context = await journeyContext();
      const failure = await walk(FRONTDOOR_WALK, context, `${OUT}/control-front-door-logo`).catch(
        (e: unknown) => e
      );
      expect(failure).toBeInstanceOf(StepFailure);
      expect((failure as StepFailure).stepId).toBe('frontdoor-no-logo');
      expect((failure as StepFailure).problems).toContain(`shows ${words['form-logo.1']}`);
    }
  );
});
