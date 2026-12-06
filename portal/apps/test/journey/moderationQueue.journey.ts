import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TenantDb,
  bindTenant,
  type ContentRef,
  type ContentSource,
  type LiveContent,
} from 'ghost-platform-portal-data/tenant';
import {
  createFixture,
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../../data/test/helpers.js';
import { createTenantPortal } from '../../src/tenant/app.js';
import { Browser as HttpBrowser, serve, type Running } from '../browser.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, jwks, mint, NOW, PROJECT_ID } from '../idp.js';
import type { Rig } from './rig.js';
import { walk, type JourneyContext, type JourneyStep } from './walk.js';

// The moderation queue walked in a browser, in the journey's step style. It
// runs the tenant portal in this process rather than in the rig, because the
// content source is a test double and the portal image holds none. Each step
// is one screen, with one screenshot. Its screens are meant to join the rig's
// walk set once the per-feature walks land.

const OUT = resolve(process.env['JOURNEY_SCREENSHOT_DIR'] ?? 'journey-screenshots');
const COMMENT_TEXT = 'JOURNEY-QUEUE-COMMENT-TEXT';
const DISPLAY_NAME = 'JOURNEY-QUEUE-DISPLAY-NAME';
const POST_TITLE = 'JOURNEY-QUEUE-POST-TITLE';

type Mode = 'live' | 'gone' | 'fail';

class DoubleSource implements ContentSource {
  mode: Mode = 'live';
  readonly refs: ContentRef[] = [];
  async fetch(ref: ContentRef): Promise<LiveContent | null> {
    this.refs.push(ref);
    if (this.mode === 'fail') throw new Error('ghost unreachable');
    if (this.mode === 'gone') return null;
    return { text: COMMENT_TEXT, memberDisplayName: DISPLAY_NAME, postTitle: POST_TITLE };
  }
}

let browser: Browser;
let context: BrowserContext;
let fixture: Fixture;
let app: Running;
let source: DoubleSource;
let itemA: string;
let itemB: string;
let pages: JourneyContext;

/** This walk runs the portal in-process, with no rig: a step that asks for one fails loudly. */
const NO_RIG = new Proxy(
  {},
  {
    get() {
      throw new Error('the moderation queue walk has no rig');
    },
  }
) as Rig;

const issuer = new FakeIssuer();
const token = (org: string, subject: string): string =>
  mint({ org, client: CLIENT_PORTAL, role: 'tenant-admin', subject });

const hold = (subjectId: string, memberId: string) => ({
  subjectKind: 'comment' as const,
  subjectId,
  memberId,
  classifiers: [{ name: 'harassment', confidence: 0.91, state: 'setting' as const }],
  decidedBy: 'safety-service',
});

/** Opens the page as the signed-in tenant: the session cookie comes from the same sign-in the portal's tests use. */
async function signInPage(page: Page, origin: string): Promise<void> {
  const http = new HttpBrowser(origin);
  expect((await http.finish(issuer.issue(token(ORG_A, 'journey-user')))).status).toBe(302);
  const value = http.cookie('portal_session');
  if (value === undefined) throw new Error('the sign-in set no session cookie');
  await page.context().addCookies([{ name: 'portal_session', value, url: origin }]);
}

const screenOf = (
  id: string,
  expectText: string[],
  forbid: string[] = [],
  path = '/moderation/queue'
): JourneyStep => ({
  id,
  actor: 'tenant',
  go: async (c) => {
    await c.pages.tenant.goto(`${c.portalOrigin}${path}`);
  },
  expect: expectText,
  forbid,
});

beforeAll(async () => {
  fixture = await createFixture();
  const db = new TenantDb(fixture.tenant);
  const at = new Date('2026-10-20T09:00:00Z');
  itemA = (await db.holdItem(bindTenant(TENANT_A), hold('comment-a1', 'member-a1'), at)).id;
  await db.holdItem(bindTenant(TENANT_A), hold('comment-a2', 'member-a2'), at);
  itemB = (await db.holdItem(bindTenant(TENANT_B), hold('comment-b1', 'member-b1'), at)).id;
  source = new DoubleSource();
  app = await serve((origin) =>
    createTenantPortal({
      issuer: ISSUER,
      clientId: CLIENT_PORTAL,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      allowedOrgIds: new Set([ORG_A, ORG_B]),
      db: new Proxy(db, {
        get(target, prop) {
          if (prop === 'ownKind') return async () => 'REAL';
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as TenantDb,
      secureCookies: false,
      clock: () => NOW,
      fetch: issuer.fetch,
      fetchKeys: async () => jwks,
      sessionSeconds: 600,
      moderationContent: source,
    })
  );
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const tenant = await context.newPage();
  pages = {
    pages: {
      tenant,
      owner: await context.newPage(),
      realTenant: await context.newPage(),
      visitor: await context.newPage(),
      prospect: await context.newPage(),
    },
    portalOrigin: app.origin,
    consoleOrigin: app.origin,
    idpOrigin: ISSUER,
    frontdoorOrigin: app.origin,
    demoTenantId: TENANT_A,
    realTenantId: TENANT_A,
    rig: NO_RIG,
  };
  await signInPage(tenant, app.origin);
});

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await fixture?.close();
});

describe('the moderation queue in a browser', () => {
  it('walks the queue, a live item, a gone item, an unreachable Ghost and another tenant item', async () => {
    const steps: JourneyStep[] = [
      screenOf(
        'moderation-queue',
        ['MODERATION_QUEUE_TITLE', 'OPEN_ITEM', 'member-a1'],
        ['member-b1', 'DEMO_NO_MODERATION_QUEUE']
      ),
      screenOf(
        'moderation-item-live',
        ['ITEM_COMMENT_TEXT', COMMENT_TEXT, DISPLAY_NAME, POST_TITLE],
        ['ITEM_GONE_FROM_GHOST', 'ITEM_CONTENT_UNAVAILABLE'],
        `/moderation/item?id=${itemA}`
      ),
      {
        ...screenOf(
          'moderation-item-gone',
          ['ITEM_GONE_FROM_GHOST'],
          [COMMENT_TEXT, 'ITEM_CONTENT_UNAVAILABLE'],
          `/moderation/item?id=${itemA}`
        ),
        go: async (c) => {
          source.mode = 'gone';
          await c.pages.tenant.goto(`${c.portalOrigin}/moderation/item?id=${itemA}`);
        },
      },
      {
        ...screenOf(
          'moderation-item-unavailable',
          ['ITEM_CONTENT_UNAVAILABLE'],
          ['ITEM_GONE_FROM_GHOST', COMMENT_TEXT],
          `/moderation/item?id=${itemA}`
        ),
        go: async (c) => {
          source.mode = 'fail';
          await c.pages.tenant.goto(`${c.portalOrigin}/moderation/item?id=${itemA}`);
        },
      },
      {
        ...screenOf(
          'moderation-item-other-tenant',
          ['ITEM_NOT_FOUND'],
          ['member-b1', COMMENT_TEXT],
          `/moderation/item?id=${itemB}`
        ),
        go: async (c) => {
          source.mode = 'live';
          await c.pages.tenant.goto(`${c.portalOrigin}/moderation/item?id=${itemB}`);
        },
      },
    ];
    const results = await walk(steps, pages, `${OUT}/moderation`);
    expect(results.map((r) => r.id)).toEqual(steps.map((s) => s.id));
    // Ghost is asked for the tenant's own live item only, never for tenant B's.
    expect(source.refs.every((ref) => ref.tenantId === TENANT_A)).toBe(true);
    expect(source.refs.some((ref) => ref.subjectId === 'comment-b1')).toBe(false);
  });
});
