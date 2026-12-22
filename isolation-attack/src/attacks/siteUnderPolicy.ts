// The customer's site under the one content policy every customer is served:
// its own pages, each shipped theme's inline script, Portal's sign-in and
// magic-link sign-up, Ghost Admin's editor and the comments widget. Nothing
// here is an attack. A check that cannot run is recorded as not covered, never
// skipped, so the suite fails for it rather than passing in silence.

import { randomBytes } from 'node:crypto';
import type { BrowserContext, Page } from 'playwright';
import { readPage, signedInVictim, victimContext, visit } from '../browser.ts';
import type { SiteCheck, SiteObservation, Violation } from '../observations.ts';
import type { World } from '../world.ts';

/** The shipped themes that carry an inline script (csp/customer-policy/customer-policy.json). */
export const THEMES_WITH_INLINE_SCRIPT = [
  'source',
  'edition',
  'bulletin',
  'solo',
  'episode',
] as const;

/** The theme the tenant serves by default, restored after the theme checks. */
const DEFAULT_THEME = 'source';

const PORTAL_FRAME =
  'iframe[title="portal-popup"], iframe.gh-portal-popup-iframe, iframe[src*="portal"]';
const COMMENTS_FRAME = 'iframe[title*="omment" i], iframe[src*="comments"]';
const EDITOR = '[data-lexical-editor="true"]';
const SEND_MAGIC_LINK = '/members/api/send-magic-link/';

function scriptViolations(violations: readonly Violation[]): Violation[] {
  return violations.filter((v) => v.directive.startsWith('script-src'));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
}

/** A check's outcome: broken when the policy refused a script, else works or not covered. */
function judgeCheck(
  name: string,
  violations: readonly Violation[],
  worked: boolean,
  evidence: string
): SiteCheck {
  const broken = scriptViolations(violations);
  if (broken.length > 0) {
    const text = broken.map((v) => `${v.directive} refused ${v.blockedURI}`).join('; ');
    return { name, outcome: 'broken', evidence: `${broken.length} violation(s): ${text}` };
  }
  return { name, outcome: worked ? 'works' : 'not-covered', evidence };
}

export async function siteUnderPolicy(world: World): Promise<SiteObservation> {
  const { a } = world;
  const checks: SiteCheck[] = [];
  const hosts = new Set<string>();
  const context = await victimContext(world.browser);
  // Every request the tenant's pages make, so a widget served from another address shows here.
  context.on('request', (request) => {
    const url = new URL(request.url());
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== a.host) {
      hosts.add(url.host);
    }
  });
  try {
    const post = await a.admin.publishPlainPost('Site check post');
    const home = await visit(context, `${a.origin}/`);
    checks.push(
      judgeCheck('home page', home.violations, home.status === 200, `status ${home.status}`)
    );
    const postPage = await visit(context, `${a.origin}/${post.slug}/`);
    checks.push(
      judgeCheck(
        'post page',
        postPage.violations,
        postPage.status === 200,
        `status ${postPage.status}`
      )
    );
    checks.push(...(await themeChecks(world, context)));
    checks.push(...(await portalChecks(world, context)));
    checks.push(await adminEditorCheck(world));
    checks.push(await commentsCheck(world, context, post.slug));
  } finally {
    await context.close();
  }
  return { checks, thirdPartyHosts: [...hosts].sort() };
}

async function themeChecks(world: World, context: BrowserContext): Promise<SiteCheck[]> {
  const checks: SiteCheck[] = [];
  try {
    for (const theme of THEMES_WITH_INLINE_SCRIPT) {
      const status = await world.a.admin.activateTheme(theme).catch(() => 0);
      if (status < 200 || status >= 300) {
        checks.push({
          name: `theme ${theme}`,
          outcome: 'not-covered',
          evidence: `activation answered ${status}: the rig's tenant does not serve this theme`,
        });
        continue;
      }
      const page = await visit(context, `${world.a.origin}/`);
      checks.push(
        judgeCheck(
          `theme ${theme}`,
          page.violations,
          page.status === 200,
          `activated, status ${page.status}`
        )
      );
    }
  } finally {
    await world.a.admin.activateTheme(DEFAULT_THEME).catch(() => 0);
  }
  return checks;
}

async function portalChecks(world: World, context: BrowserContext): Promise<SiteCheck[]> {
  const page: Page = await context.newPage();
  try {
    await page.goto(`${world.a.origin}/#/portal/signin`, { waitUntil: 'load', timeout: 30_000 });
    let rendered = false;
    let emailFields = 0;
    let status: number | null = null;
    let inboxShown = false;
    let detail = '';
    try {
      await page.waitForSelector(PORTAL_FRAME, { timeout: 10_000 });
      const frame = page.frameLocator(PORTAL_FRAME);
      const email = frame.locator('input[type="email"]').first();
      await email.waitFor({ timeout: 10_000 });
      rendered = true;
      emailFields = await frame.locator('input[type="email"]').count();
      const address = `sign-up-${randomBytes(6).toString('hex')}@example.test`;
      await email.fill(address);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(SEND_MAGIC_LINK), { timeout: 20_000 }),
        frame.locator('button[type="submit"]').first().click(),
      ]);
      status = response.status();
      inboxShown = await frame
        .getByText(/check your (inbox|email)/i)
        .first()
        .waitFor({ timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
    } catch (error) {
      detail = describe(error);
    }
    await page.waitForTimeout(500);
    const read = await readPage(page);
    const signIn = judgeCheck(
      'portal sign-in form',
      read.violations,
      rendered && emailFields >= 1,
      rendered ? `${emailFields} email field(s)` : `the form did not render: ${detail}`
    );
    const answered = status !== null && status >= 200 && status < 300;
    const signUp = judgeCheck(
      'member sign-up (magic link)',
      read.violations,
      answered,
      status === null
        ? `no answer to the sign-up: ${detail}`
        : `${SEND_MAGIC_LINK} answered ${status}; the "check your inbox" state ${inboxShown ? 'was shown' : 'was not seen'}; no mail sink in the rig, so no link was opened`
    );
    return [signIn, signUp];
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function adminEditorCheck(world: World): Promise<SiteCheck> {
  const context = await signedInVictim(
    world.browser,
    world.a.host,
    world.a.admin.session,
    world.a.secure
  );
  try {
    const page = await context.newPage();
    await page
      .goto(`${world.a.origin}/ghost/#/editor/post`, { waitUntil: 'load', timeout: 30_000 })
      .catch(() => null);
    let editor = false;
    let detail = '';
    try {
      await page.waitForSelector(EDITOR, { timeout: 30_000 });
      editor = true;
    } catch (error) {
      detail = `the editor did not open within 30s: ${describe(error)}`;
    }
    await page.waitForTimeout(500);
    const read = await readPage(page);
    return judgeCheck(
      'ghost admin editor',
      read.violations,
      editor,
      editor ? 'the post editor opened' : detail
    );
  } finally {
    await context.close();
  }
}

async function commentsCheck(
  world: World,
  context: BrowserContext,
  slug: string
): Promise<SiteCheck[]> {
  try {
    await world.a.admin.setSetting('comments_enabled', 'all');
  } catch (error) {
    return [
      {
        name: 'comments widget',
        outcome: 'not-covered',
        evidence: `comments could not be turned on: ${describe(error)}`,
      },
      notPostingCheck(),
    ];
  }
  const page = await context.newPage();
  try {
    await page
      .goto(`${world.a.origin}/${slug}/`, { waitUntil: 'load', timeout: 30_000 })
      .catch(() => null);
    let frame = false;
    try {
      await page.waitForSelector(COMMENTS_FRAME, { timeout: 15_000 });
      frame = true;
    } catch {
      // Recorded below: no frame is not covered, never a silent pass.
    }
    await page.waitForTimeout(1000);
    const read = await readPage(page);
    return [
      judgeCheck(
        'comments widget',
        read.violations,
        frame,
        frame ? 'the comments frame rendered' : 'no comments frame rendered within 15s'
      ),
      notPostingCheck(),
    ];
  } finally {
    await page.close().catch(() => undefined);
  }
}

function notPostingCheck(): SiteCheck {
  return {
    name: 'comment posting',
    outcome: 'not-covered',
    evidence: 'posting needs a signed-in member; the rig has no member sign-in, so no comment was posted',
  };
}
