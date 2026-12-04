import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
} from '../../data/test/helpers.js';
import { createTenantPortal } from '../src/tenant/app.js';
import { Browser, serve, type Running } from './browser.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, jwks, mint, NOW, PROJECT_ID } from './idp.js';

// The moderation queue screens: the held items, and one item opened with its
// content read live through the ContentSource port. The double below is the
// only ContentSource in this file; the portal image has none.

const COMMENT_TEXT = 'QUEUE-SENTINEL-COMMENT-TEXT';
const DISPLAY_NAME = 'QUEUE-SENTINEL-DISPLAY-NAME';
const POST_TITLE = 'QUEUE-SENTINEL-POST-TITLE';

const live: LiveContent = {
  text: COMMENT_TEXT,
  memberDisplayName: DISPLAY_NAME,
  postTitle: POST_TITLE,
};

type Mode = 'live' | 'gone' | 'fail';

class DoubleSource implements ContentSource {
  refs: ContentRef[] = [];
  mode: Mode = 'live';
  async fetch(ref: ContentRef): Promise<LiveContent | null> {
    this.refs.push(ref);
    if (this.mode === 'fail') throw new Error('ghost unreachable');
    return this.mode === 'gone' ? null : live;
  }
}

let fixture: Fixture;
let app: Running;
let source: DoubleSource;
const issuer = new FakeIssuer();
const db = (): TenantDb => new TenantDb(fixture.tenant);

// Ids seeded once in beforeAll: one held item for tenant A, one for tenant B.
let itemA: string;
let itemB: string;

const portalOn = (
  origin: string,
  store: TenantDb,
  options: { content?: ContentSource; kind?: 'REAL' } = {}
) =>
  createTenantPortal({
    issuer: ISSUER,
    clientId: CLIENT_PORTAL,
    projectId: PROJECT_ID,
    publicOrigin: origin,
    allowedOrgIds: new Set([ORG_A, ORG_B]),
    db: options.kind === 'REAL' ? realKind(store) : store,
    secureCookies: false,
    clock: () => NOW,
    fetch: issuer.fetch,
    fetchKeys: async () => jwks,
    sessionSeconds: 600,
    ...(options.content === undefined ? {} : { moderationContent: options.content }),
  });

/** Both tenants read as REAL, so one test can show two tenants' queues side by side. */
function realKind(store: TenantDb): TenantDb {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'ownKind') return async () => 'REAL';
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as TenantDb;
}

const token = (org: string, subject: string): string =>
  mint({ org, client: CLIENT_PORTAL, role: 'tenant-admin', subject });

async function signedIn(origin: string, org: string, subject: string): Promise<Browser> {
  const browser = new Browser(origin);
  expect((await browser.finish(issuer.issue(token(org, subject)))).status).toBe(302);
  return browser;
}

const hold = (subjectId: string, memberId: string) => ({
  subjectKind: 'comment',
  subjectId,
  memberId,
  classifiers: [{ name: 'harassment', confidence: 0.91, state: 'setting' as const }],
  decidedBy: 'safety-service',
});

beforeAll(async () => {
  fixture = await createFixture();
  const at = new Date('2026-10-20T09:00:00Z');
  itemA = (await db().holdItem(bindTenant(TENANT_A), hold('comment-a1', 'member-a1'), at)).id;
  await db().holdItem(bindTenant(TENANT_A), hold('comment-a2', 'member-a2'), at);
  itemB = (await db().holdItem(bindTenant(TENANT_B), hold('comment-b1', 'member-b1'), at)).id;
});

beforeEach(() => {
  source = new DoubleSource();
});

afterAll(async () => {
  await app?.close();
  await fixture.close();
});

describe('the queue lists the signed-in tenant held items and no other tenant', () => {
  it('lists tenant A held items, never tenant B items, and links each to open', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const page = await a.request('/moderation/queue');
    expect(page.status).toBe(200);
    expect(page.body).toContain('member-a1');
    expect(page.body).toContain('member-a2');
    expect(page.body).not.toContain('member-b1');
    expect(page.body).toContain(`/moderation/item?id=${itemA}`);
    expect(page.body).not.toContain(itemB);
  });

  it('a tenant that is not REAL sees no queue and no item', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source }));
    const b = await signedIn(app.origin, ORG_B, 'user-b');
    const page = await b.request('/moderation/queue');
    expect(page.body).toContain('DEMO_NO_MODERATION_QUEUE');
    expect(page.body).not.toContain('member-b1');
    const item = await b.request(`/moderation/item?id=${itemB}`);
    expect(item.body).toContain('DEMO_NO_MODERATION_QUEUE');
    expect(item.body).not.toContain(COMMENT_TEXT);
    expect(source.refs).toEqual([]);
  });

  it('a page needs a sign-in', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const reply = await new Browser(app.origin).request('/moderation/queue');
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/login');
  });

  it('is not served without a content source, and lists no link to open', async () => {
    app = await serve((origin) => portalOn(origin, db(), { kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const page = await a.request('/moderation/queue');
    expect(page.body).toContain('member-a1');
    expect(page.body).not.toContain('OPEN_ITEM');
    expect((await a.request(`/moderation/item?id=${itemA}`)).status).toBe(404);
  });
});

describe('opening one item', () => {
  it('shows the content fetched live from the tenant Ghost, for the tenant own subject', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const reply = await a.request(`/moderation/item?id=${itemA}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain(COMMENT_TEXT);
    expect(reply.body).toContain(DISPLAY_NAME);
    expect(reply.body).toContain(POST_TITLE);
    expect(reply.body).not.toContain('ITEM_GONE_FROM_GHOST');
    expect(source.refs).toEqual([
      {
        tenantId: TENANT_A,
        subjectKind: 'comment',
        subjectId: 'comment-a1',
        memberId: 'member-a1',
      },
    ]);
  });

  it('shows an item Ghost no longer holds as gone, which is a result and not an error', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    source.mode = 'gone';
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const reply = await a.request(`/moderation/item?id=${itemA}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('ITEM_GONE_FROM_GHOST');
    expect(reply.body).not.toContain('ITEM_CONTENT_UNAVAILABLE');
    expect(reply.body).not.toContain(COMMENT_TEXT);
  });

  it('shows a Ghost that cannot be reached as unavailable, and never as gone', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    source.mode = 'fail';
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const reply = await a.request(`/moderation/item?id=${itemA}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('ITEM_CONTENT_UNAVAILABLE');
    expect(reply.body).not.toContain('ITEM_GONE_FROM_GHOST');
    expect(reply.body).not.toContain(COMMENT_TEXT);
  });

  it("never opens another tenant's item: it reads as not found and Ghost is not asked", async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    const reply = await a.request(`/moderation/item?id=${itemB}`);
    expect(reply.body).toContain('ITEM_NOT_FOUND');
    expect(reply.body).not.toContain('member-b1');
    expect(reply.body).not.toContain(COMMENT_TEXT);
    expect(source.refs).toEqual([]);
  });

  it('an absent or malformed id is not found and Ghost is not asked', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    for (const path of ['/moderation/item', '/moderation/item?id=not-a-uuid']) {
      expect((await a.request(path)).body).toContain('ITEM_NOT_FOUND');
    }
    expect(source.refs).toEqual([]);
  });

  it('writes nothing: no comment text is at rest after an item is opened', async () => {
    app = await serve((origin) => portalOn(origin, db(), { content: source, kind: 'REAL' }));
    const a = await signedIn(app.origin, ORG_A, 'user-a');
    expect((await a.request(`/moderation/item?id=${itemA}`)).body).toContain(COMMENT_TEXT);
    const stored = JSON.stringify(await fixture.adminDb.query.moderationItem.findMany());
    expect(stored).not.toContain(COMMENT_TEXT);
    expect(stored).not.toContain(DISPLAY_NAME);
    expect(stored).not.toContain(POST_TITLE);
  });
});
