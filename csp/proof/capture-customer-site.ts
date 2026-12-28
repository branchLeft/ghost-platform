// The customer-site half of the content-policy proof: a customer's own site, under
// the one customer policy, with a real headless Chromium. It checks every shipped
// theme's pages, comments as the signed-in member, Ghost Admin's post editor, and
// the private-site page. It sets no policy and renders no verdict: the origin in
// front of Ghost sets the policy, and csp/gate/customer_site_verdict.py judges the
// JSON printed here. Run with Node 22.18 or later (it runs TypeScript as written).
//
// Inputs, all from the environment (never argv): PROOF_ORIGIN, PROOF_POST_SLUG,
// PROOF_SESSION_COOKIE (the owner's session, "name=value"), PROOF_STORAGE_STATE (the
// member's signed-in state, a Playwright storageState file written by
// capture-magic-link.ts). The session value is never printed.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { listenForViolations, type Violation } from './csp-violations.ts';

const ORIGIN = process.env['PROOF_ORIGIN'] ?? 'http://localhost:4331';
const POST_SLUG = process.env['PROOF_POST_SLUG'] ?? '';
const SESSION_COOKIE = process.env['PROOF_SESSION_COOKIE'] ?? '';
const STORAGE_STATE = process.env['PROOF_STORAGE_STATE'] ?? '';
const COMMENTS_THEME = 'source';
const PRIVATE_PASSWORD = 'csp-gate-private-access';
const PAGE_TIMEOUT = 30000;
const SETTLE_MS = 500;
const THEMES_MANIFEST = new URL('../../themes/manifest.json', import.meta.url);

interface CheckResult {
  name: string;
  ok: boolean;
  evidence: string;
  violations: Violation[];
}

interface Capture {
  label: string;
  checks: CheckResult[];
  foreignRequests: string[];
  thirdPartyImages: string[];
  error: string | null;
}

/** The theme names the manifest lists: the checks every theme gets. */
function themeNames(): string[] {
  const manifest = JSON.parse(readFileSync(THEMES_MANIFEST, 'utf-8')) as {
    themes?: { name?: unknown }[];
  };
  const names: string[] = [];
  for (const theme of manifest.themes ?? []) {
    if (typeof theme.name !== 'string') {
      throw new Error('themes/manifest.json: a theme has no name');
    }
    names.push(theme.name);
  }
  return names;
}

/** The owner's session, sent to the Admin API as the cookie Ghost issued it. */
function adminCall(method: string, path: string, body?: unknown): Promise<Response> {
  if (SESSION_COOKIE === '') throw new Error('no owner session was handed over');
  return fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      Cookie: SESSION_COOKIE,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function setSettings(settings: { key: string; value: string }[]): Promise<Response> {
  return adminCall('PUT', '/ghost/api/admin/settings/', { settings });
}

/** The owner's session as a browser cookie for the Admin pages. */
function ownerCookie(): { name: string; value: string; url: string } {
  const at = SESSION_COOKIE.indexOf('=');
  if (at < 1) throw new Error('the owner session has no name=value form');
  return {
    name: SESSION_COOKIE.slice(0, at),
    value: SESSION_COOKIE.slice(at + 1),
    url: ORIGIN,
  };
}

/** Records every request a site page makes off the tenant's own origin. */
function watchRequests(context: BrowserContext, capture: Capture): void {
  const ownHost = new URL(ORIGIN).host;
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (!/^https?:$/.test(url.protocol) || url.host === ownHost) return;
    if (request.resourceType() === 'image') {
      const image = `${url.origin}${url.pathname}`;
      if (!capture.thirdPartyImages.includes(image)) capture.thirdPartyImages.push(image);
      return;
    }
    capture.foreignRequests.push(`${request.resourceType()} ${url.origin}`);
  });
}

function scriptViolations(violations: Violation[]): Violation[] {
  return violations.filter((v) => v.directive.startsWith('script-src'));
}

function failed(name: string, reason: string): CheckResult {
  return { name, ok: false, evidence: reason, violations: [] };
}

/** One check; a check that throws is recorded as failed, never dropped. */
async function guard(name: string, check: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await check();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failed(name, `did not run: ${message.split('\n')[0] ?? 'failed'}`);
  }
}

async function themeCheck(name: string, page: Page, violations: Violation[]): Promise<CheckResult> {
  const mark = violations.length;
  const activation = await adminCall('PUT', `/ghost/api/admin/themes/${name}/activate/`);
  const home = await page.goto(`${ORIGIN}/`, { waitUntil: 'load', timeout: PAGE_TIMEOUT });
  const post = await page.goto(`${ORIGIN}/${POST_SLUG}/`, {
    waitUntil: 'load',
    timeout: PAGE_TIMEOUT,
  });
  await page.waitForTimeout(SETTLE_MS);
  const seen = violations.slice(mark);
  const scripts = scriptViolations(seen);
  const ok =
    activation.ok && home?.status() === 200 && post?.status() === 200 && scripts.length === 0;
  return {
    name: `theme:${name}`,
    ok,
    evidence: `activation ${activation.status}, home ${home?.status() ?? 'none'}, post ${post?.status() ?? 'none'}, ${scripts.length} script-src violation(s)`,
    violations: seen,
  };
}

async function commentsCheck(
  member: BrowserContext,
  violations: Violation[]
): Promise<CheckResult> {
  const activation = await adminCall('PUT', `/ghost/api/admin/themes/${COMMENTS_THEME}/activate/`);
  if (!activation.ok) {
    return failed('comments', `activating ${COMMENTS_THEME} gave ${activation.status}`);
  }
  const enabled = await setSettings([{ key: 'comments_enabled', value: 'all' }]);
  if (!enabled.ok) return failed('comments', `comments_enabled gave ${enabled.status}`);
  const mark = violations.length;
  const page = await member.newPage();
  try {
    await page.goto(`${ORIGIN}/${POST_SLUG}/`, { waitUntil: 'load', timeout: PAGE_TIMEOUT });
    // The selectors are Ghost's own, from apps/comments-ui/test/e2e (tag v6.78.0):
    // comment-submission.test.ts and e2e.ts (the comments frame and its loaded marker).
    const frame = page.frameLocator('iframe[title="comments-frame"]');
    await frame.locator('[data-loaded="true"]').first().waitFor({ timeout: PAGE_TIMEOUT });
    const text = `CSP proof comment ${Date.now()}`;
    await frame.getByTestId('main-form').getByTestId('editor').fill(text);
    await frame.getByTestId('submit-form-button').click();
    await frame.getByText(text).first().waitFor({ timeout: PAGE_TIMEOUT });
    await page.waitForTimeout(SETTLE_MS);
    const seen = violations.slice(mark);
    return {
      name: 'comments',
      ok: scriptViolations(seen).length === 0,
      evidence: `a member's comment was posted and rendered in the comments frame; ${scriptViolations(seen).length} script-src violation(s)`,
      violations: seen,
    };
  } finally {
    await page.close();
  }
}

async function adminEditorCheck(
  owner: BrowserContext,
  violations: Violation[]
): Promise<CheckResult> {
  const mark = violations.length;
  const page = await owner.newPage();
  try {
    await page.goto(`${ORIGIN}/ghost/#/editor/post`, { waitUntil: 'load', timeout: PAGE_TIMEOUT });
    // The editor's title input is Ghost's own testid (packages/testing/test-data/src/
    // selectors/editor.ts, editorTitleInput), the one post-editor-page.ts waits on.
    await page
      .getByTestId('editor-title-input')
      .waitFor({ state: 'visible', timeout: PAGE_TIMEOUT });
    await page.waitForTimeout(SETTLE_MS);
    const seen = violations.slice(mark);
    return {
      name: 'admin-editor',
      // Ghost Admin is outside the customer policy (the design leaves /ghost/ out): the
      // check is that the editor opens. Its script violations are listed, not judged.
      ok: true,
      evidence: `the post editor opened; ${scriptViolations(seen).length} script-src violation(s) on Ghost Admin, not judged`,
      violations: seen,
    };
  } finally {
    await page.close();
  }
}

async function privateSiteCheck(browser: Browser, violations: Violation[]): Promise<CheckResult> {
  const mark = violations.length;
  const on = await setSettings([
    { key: 'password', value: PRIVATE_PASSWORD },
    { key: 'is_private', value: 'true' },
  ]);
  if (!on.ok) return failed('private-site', `turning the private site on gave ${on.status}`);
  try {
    // A fresh context: no cookies, so the reader is a stranger to the site.
    const stranger = await browser.newContext();
    await listenForViolations(stranger, violations);
    try {
      const page = await stranger.newPage();
      const response = await page.goto(`${ORIGIN}/`, { waitUntil: 'load', timeout: PAGE_TIMEOUT });
      // Ghost's private-blogging page (ghost/core/frontend/apps/private-blogging/
      // lib/views/private.hbs, v6.85.1): its access form carries this class and a
      // password input. With self-signup on (the default) that form sits inside a
      // closed <dialog>, so it is attached to the page but never visible: wait for
      // attachment, not visibility.
      const form = page.locator('form.gh-private-access-form input[type="password"]');
      await form.first().waitFor({ state: 'attached', timeout: 15000 });
      await page.waitForTimeout(SETTLE_MS);
      const seen = violations.slice(mark);
      return {
        name: 'private-site',
        ok: response?.status() === 200 && scriptViolations(seen).length === 0,
        evidence: `the private site's access form was served to a stranger (status ${response?.status() ?? 'none'}); ${scriptViolations(seen).length} script-src violation(s)`,
        violations: seen,
      };
    } finally {
      await stranger.close();
    }
  } finally {
    // Always turned off again, whatever the check found.
    const off = await setSettings([{ key: 'is_private', value: 'false' }]).catch(() => null);
    if (off === null || !off.ok) {
      throw new Error('the private site could not be turned off again');
    }
  }
}

function memberContextOptions(): { storageState?: string } {
  return STORAGE_STATE !== '' && existsSync(STORAGE_STATE) ? { storageState: STORAGE_STATE } : {};
}

async function main(): Promise<void> {
  const capture: Capture = {
    label: 'customer-site',
    checks: [],
    foreignRequests: [],
    thirdPartyImages: [],
    error: null,
  };
  if (SESSION_COOKIE === '' || POST_SLUG === '') {
    console.error('capture-customer-site: PROOF_SESSION_COOKIE and PROOF_POST_SLUG are required');
    process.exit(2);
  }
  const violations: Violation[] = [];
  const browser = await chromium.launch();
  try {
    // The reader on the site: no cookies, then the member's signed-in state.
    const anonymous = await browser.newContext();
    await listenForViolations(anonymous, violations);
    watchRequests(anonymous, capture);
    // Without the member's state file (a sign-up that never signed in, or a sabotage)
    // the member is a stranger: the comments check then reports red by name, and the
    // theme checks still run, so the verdict can name the check that failed.
    const member = await browser.newContext(memberContextOptions());
    await listenForViolations(member, violations);
    watchRequests(member, capture);
    // The owner's Admin pages are not a site page, so their requests are not counted.
    const owner = await browser.newContext();
    await listenForViolations(owner, violations);
    await owner.addCookies([ownerCookie()]);

    const names = themeNames();
    const themePage = await anonymous.newPage();
    for (const name of names) {
      capture.checks.push(
        await guard(`theme:${name}`, () => themeCheck(name, themePage, violations))
      );
    }
    capture.checks.push(await guard('comments', () => commentsCheck(member, violations)));
    capture.checks.push(await guard('admin-editor', () => adminEditorCheck(owner, violations)));
    capture.checks.push(await guard('private-site', () => privateSiteCheck(browser, violations)));
    await anonymous.close();
    await member.close();
    await owner.close();
  } catch (err) {
    capture.error = String(err instanceof Error ? err.message : err).split('\n')[0] ?? 'failed';
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(capture, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(2);
});
