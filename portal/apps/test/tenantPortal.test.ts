import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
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
import {
  CLIENT_CONSOLE,
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  OWNER_ORG,
  PROJECT_ID,
} from './idp.js';

const ORG_UNREGISTERED = 'org-not-in-register';

let fixture: Fixture;
let app: Running;
let now = NOW;

let ownerDb: OwnerDb;

const portalOn = (origin: string, db: TenantDb, moderationOn = true) =>
  createTenantPortal({
    issuer: ISSUER,
    clientId: CLIENT_PORTAL,
    projectId: PROJECT_ID,
    publicOrigin: origin,
    db,
    secureCookies: false,
    clock: () => now,
    fetch: issuer.fetch,
    fetchKeys: async () => jwks,
    sessionSeconds: 600,
    moderationOn,
  });

/** What only tenant B's reading can put on a page: its version, its check and its dated mismatch. */
const showsB = (body: string): boolean =>
  ['6.54.0', 'VERSION_MISMATCH', '2026-10-02'].some((marker) => body.includes(marker));

/**
 * The sabotage, kept as a control case: the health read taken from the owner's
 * cross-tenant query (the latest reading across every tenant, no tenant key).
 */
const crossTenantDb = (): TenantDb => {
  const real = new TenantDb(fixture.tenant);
  const leakyHealth = async () => {
    const all = await ownerDb.listHealth();
    return (
      all
        .map((t) => t.health)
        .filter((h) => h !== null)
        .at(-1) ?? null
    );
  };
  // Everything but the health read is the real tenant data layer, so the
  // landing page keeps working whenever the portal reads something new.
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'ownHealth') return leakyHealth;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};
const issuer = new FakeIssuer();

const tenantToken = (org: string, client = CLIENT_PORTAL, role = 'tenant-admin'): string =>
  mint({ org, client, role });

async function signIn(browser: Browser, token: string) {
  return browser.finish(issuer.issue(token));
}

beforeAll(async () => {
  fixture = await createFixture();
  const owner = new OwnerDb(fixture.owner);
  await owner.recordReading(
    TENANT_A,
    [
      'drain_sidecar_drained 0\ndrain_sidecar_ghost_version_info{version="6.55.0"} 1\ndrain_sidecar_version_match 1',
    ],
    new Date('2026-10-01T10:00:00Z')
  );
  await owner.recordReading(
    TENANT_B,
    [
      'drain_sidecar_drained 0\ndrain_sidecar_ghost_version_info{version="6.54.0"} 1\ndrain_sidecar_version_match 0',
    ],
    new Date('2026-10-02T10:00:00Z')
  );
  ownerDb = owner;
  app = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant)));
});

afterAll(async () => {
  await app.close();
  await fixture.close();
});

describe('the tenant portal sign-in', () => {
  it('sends the browser to the sign-in service with a code-and-PKCE request for its own client', async () => {
    const reply = await new Browser(app.origin).request('/login');
    const target = new URL(reply.location ?? '');
    expect(reply.status).toBe(302);
    expect(`${target.origin}${target.pathname}`).toBe(`${ISSUER}/oauth/v2/authorize`);
    expect(target.searchParams.get('client_id')).toBe(CLIENT_PORTAL);
    expect(target.searchParams.get('code_challenge_method')).toBe('S256');
    expect(target.searchParams.get('redirect_uri')).toBe(`${app.origin}${CALLBACK_PATH}`);
    expect(target.searchParams.get('scope')).toContain(`org:project:id:${PROJECT_ID}:aud`);
  });

  it("shows tenant A's administrator tenant A and nothing of B", async () => {
    const browser = new Browser(app.origin);
    expect((await signIn(browser, tenantToken(ORG_A))).status).toBe(302);
    const page = await browser.request('/');
    expect(page.status).toBe(200);
    expect(page.body).toContain(TENANT_A);
    expect(page.body).not.toContain(TENANT_B);
  });

  it("shows tenant B's administrator tenant B and nothing of A", async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_B));
    const page = await browser.request('/');
    expect(page.body).toContain(TENANT_B);
    expect(page.body).not.toContain(TENANT_A);
  });

  it("shows tenant A its own health and version, and nothing of B's reading", async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const page = await browser.request('/');
    expect(page.body).toContain('SITE_HEALTH');
    expect(page.body).toContain('HEALTHY');
    expect(page.body).toContain('6.55.0');
    expect(page.body).toContain('VERSION_MATCHES');
    expect(showsB(page.body)).toBe(false);
  });

  it("shows tenant B its own dated mismatch, and nothing of A's reading", async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_B));
    const page = await browser.request('/');
    expect(page.body).toContain('6.54.0');
    expect(page.body).toContain('VERSION_MISMATCH');
    expect(page.body).toContain('2026-10-02');
    expect(page.body).not.toContain('6.55.0');
    expect(page.body).not.toContain('VERSION_MATCHES');
  });

  it('still serves A when the request names B in the path, query, headers and cookies', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const page = await browser.request(
      `/?tenant_id=${TENANT_B}&tenantId=${TENANT_B}&org=${ORG_B}&organisation_id=${ORG_B}`,
      {
        headers: {
          'x-tenant-id': TENANT_B,
          'x-organisation-id': ORG_B,
          'x-forwarded-host': `${TENANT_B}.example.test`,
          cookie: `tenant_id=${TENANT_B}; portal_org=${ORG_B}; ${
            ['portal_session'].map((name) => `${name}=${browser.cookie(name) ?? ''}`)[0]
          }`,
        },
      }
    );
    expect(page.status).toBe(200);
    expect(page.body).toContain(TENANT_A);
    expect(page.body).not.toContain(TENANT_B);
  });

  it('refuses an organisation the portal admits but the register does not know', async () => {
    const browser = new Browser(app.origin);
    const reply = await signIn(browser, tenantToken(ORG_UNREGISTERED));
    expect(reply.status).toBe(403);
    expect(browser.cookie('portal_session')).toBeUndefined();
    expect((await browser.request('/')).status).toBe(302);
  });

  it('refuses the owner organisation, even holding the tenant role and the portal client', async () => {
    const browser = new Browser(app.origin);
    const reply = await signIn(browser, tenantToken(OWNER_ORG));
    expect(reply.status).toBe(403);
    expect((await browser.request('/')).status).toBe(302);
  });

  it("refuses a console token: the owner's organisation, owner role, console client", async () => {
    const browser = new Browser(app.origin);
    const reply = await signIn(browser, tenantToken(OWNER_ORG, CLIENT_CONSOLE, 'owner'));
    expect(reply.status).toBe(403);
    expect(browser.cookie('portal_session')).toBeUndefined();
  });

  it("refuses a tenant's own token issued to the console client", async () => {
    const browser = new Browser(app.origin);
    const reply = await signIn(browser, tenantToken(ORG_A, CLIENT_CONSOLE));
    expect(reply.status).toBe(403);
    expect((await browser.request('/')).status).toBe(302);
  });

  it('refuses a tenant token that does not hold the tenant role', async () => {
    const browser = new Browser(app.origin);
    expect((await signIn(browser, tenantToken(ORG_A, CLIENT_PORTAL, 'owner'))).status).toBe(403);
  });

  it('refuses a callback that did not start here, or whose state differs, or that repeats', async () => {
    const lone = new Browser(app.origin);
    expect(
      (await lone.request(`${CALLBACK_PATH}?code=${issuer.issue(tenantToken(ORG_A))}&state=x`))
        .status
    ).toBe(400);

    const browser = new Browser(app.origin);
    const code = issuer.issue(tenantToken(ORG_A));
    expect((await browser.finish(code, 'a-different-state')).status).toBe(400);

    const again = new Browser(app.origin);
    const state = await again.begin();
    const good = issuer.issue(tenantToken(ORG_A));
    expect((await again.request(`${CALLBACK_PATH}?code=${good}&state=${state}`)).status).toBe(302);
    expect(
      (
        await again.request(
          `${CALLBACK_PATH}?code=${issuer.issue(tenantToken(ORG_A))}&state=${state}`
        )
      ).status
    ).toBe(400);

    const empty = new Browser(app.origin);
    const emptyState = await empty.begin();
    expect((await empty.request(`${CALLBACK_PATH}?state=${emptyState}`)).status).toBe(400);
  });

  it('refuses when the token endpoint fails, refuses the code, or returns no token', async () => {
    for (const mode of ['down', 'refuse', 'empty'] as const) {
      issuer.mode = mode;
      const browser = new Browser(app.origin);
      expect((await signIn(browser, tenantToken(ORG_A))).status).toBe(403);
      expect(browser.cookie('portal_session')).toBeUndefined();
    }
    issuer.mode = 'ok';
  });

  it('refuses a forged token', async () => {
    const browser = new Browser(app.origin);
    const [header, payload] = tenantToken(ORG_A).split('.');
    expect((await signIn(browser, `${header}.${payload}.AAAA`)).status).toBe(403);
  });
});

describe('the control case for the tenant health page', () => {
  it("goes red when the page is rendered from the owner's cross-tenant query", async () => {
    const leaky = await serve((origin) => portalOn(origin, crossTenantDb()));
    try {
      const browser = new Browser(leaky.origin);
      await signIn(browser, tenantToken(ORG_A));
      const page = await browser.request('/');
      // The same detector the real test uses for "A never sees B" fires here.
      expect(showsB(page.body)).toBe(true);
    } finally {
      await leaky.close();
    }
  });
});

describe('the tenant portal session', () => {
  it('ends when it expires, and a token that expires sooner ends it sooner', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    expect((await browser.request('/')).status).toBe(200);
    now += 601;
    expect((await browser.request('/')).status).toBe(302);
    now = NOW;

    const short = new Browser(app.origin);
    await signIn(
      short,
      mint({ org: ORG_A, client: CLIENT_PORTAL, role: 'tenant-admin', exp: NOW + 100 })
    );
    now += 101;
    expect((await short.request('/')).status).toBe(302);
    now = NOW;
  });

  it('is ended by signing out, which a foreign origin cannot do', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    expect(
      (
        await browser.request('/logout', {
          method: 'POST',
          headers: { origin: 'https://evil.example' },
        })
      ).status
    ).toBe(403);
    expect((await browser.request('/')).status).toBe(200);
    expect(
      (await browser.request('/logout', { method: 'POST', headers: { origin: app.origin } })).status
    ).toBe(200);
    expect((await browser.request('/')).status).toBe(302);
    expect((await browser.request('/logout', { method: 'POST' })).status).toBe(200);
  });

  it('is never read from a header or a query: a made-up session id gets nothing', async () => {
    const browser = new Browser(app.origin);
    const reply = await browser.request('/?session=abc', {
      headers: { cookie: 'portal_session=abc', authorization: `Bearer ${tenantToken(ORG_A)}` },
    });
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/login');
  });
});

describe('the tenant portal surface', () => {
  it('answers health, the stylesheet, unknown paths and wrong methods', async () => {
    const browser = new Browser(app.origin);
    expect((await browser.request('/healthz')).body).toBe('ok');
    expect((await browser.request('/shell.css')).headers.get('content-type')).toBe(
      'text/css; charset=utf-8'
    );
    for (const font of ['/fonts/jost.woff2', '/fonts/courier-prime.woff2']) {
      const reply = await browser.request(font);
      expect(reply.status).toBe(200);
      expect(reply.headers.get('content-type')).toBe('font/woff2');
    }
    expect((await browser.request('/fonts/nope.woff2')).status).toBe(404);
    expect((await browser.request('/nope')).status).toBe(404);
    expect((await browser.request('/__proto__')).status).toBe(404);
    expect((await browser.request('/logout')).status).toBe(302);
    expect((await browser.request('/logout', { method: 'PUT' })).status).toBe(405);
    expect((await browser.request('/', { method: 'POST' })).status).toBe(405);
  });

  it('refuses an unparseable request target with 400 and keeps serving', async () => {
    const browser = new Browser(app.origin);
    expect((await browser.request('//[')).status).toBe(400);
    expect((await browser.request('/healthz')).body).toBe('ok');
  });

  it('sends security headers and renders placeholder strings only', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const page = await browser.request('/');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.body).toContain('Home.');
    expect(page.body).toContain('PublicPress');
  });
});

describe('the tenant moderation page, through the route', () => {
  /**
   * The control case's database: everything is the real tenant data layer
   * except the kind read, which answers whatever it is given. An undefined
   * answer is a kind that was never supplied.
   */
  const dbWithKind = (kind: () => Promise<unknown>): TenantDb => {
    const real = new TenantDb(fixture.tenant);
    return new Proxy(real, {
      get(target, prop) {
        if (prop === 'ownKind') return kind;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  it('is linked from the navigation', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const landing = await browser.request('/');
    expect(landing.body).toContain('>Moderation</a>');
    expect(landing.body).toContain('href="/moderation"');
  });

  it('gives a REAL-registered tenant the moderation controls through the route', async () => {
    // Tenant A is registered REAL in the fixture and nothing else is supplied:
    // the portal is built exactly as main.ts builds it.
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const page = await browser.request('/moderation');
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('DEMO_NO_MODERATION_SETTINGS');
    // The shell's own sign-out form sits in the header, outside <main>; the
    // settings body carries one form, to the save route, and one link, to the
    // queue of held items. The floor has no link of its own.
    const main = page.body.slice(page.body.indexOf('<main>'));
    expect(main).toContain('FLOOR_HEADING');
    expect(main).toContain('SETTINGS_NOT_YET_SAVED');
    expect(main.match(/<form\b/g)).toHaveLength(1);
    expect(main).toContain('action="/moderation/save"');
    expect(main.match(/href=/g)).toHaveLength(1);
    expect(main).toContain('href="/moderation/queue"');
    expect(main).not.toContain('/moderation/appeal');
    const fields = main.match(/<(input|select)\b[^>]*>/g) ?? [];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field).toMatch(/name="comment\.[a-z_]+\.(enabled|sensitivity)"/);
    }
  });

  it('gives a DEMO-registered tenant the demo notice and no controls', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_B));
    const page = await browser.request('/moderation');
    expect(page.status).toBe(200);
    expect(page.body).toContain('DEMO_NO_MODERATION_SETTINGS');
    expect(page.body).not.toContain('<input');
    expect(page.body).not.toContain('<select');
    expect(page.body).not.toContain('/moderation/save');
  });

  it.each([[undefined], ['real'], ['demo'], ['Real'], ['PUBLISHER'], [''], [null]])(
    'refuses the kind %j: the page fails, with no controls and no demo notice (control case)',
    async (value) => {
      const server = await serve((origin) =>
        portalOn(
          origin,
          dbWithKind(async () => value)
        )
      );
      try {
        const browser = new Browser(server.origin);
        await signIn(browser, tenantToken(ORG_A));
        const page = await browser.request('/moderation');
        expect(page.status).toBe(500);
        expect(page.body).toContain('<a href="/logout">LOG_OUT_LINK_TEXT</a>');
        expect(page.body).not.toContain('<input');
        expect(page.body).not.toContain('<select');
        expect(page.body).not.toContain('DEMO_NO_MODERATION_SETTINGS');
      } finally {
        await server.close();
      }
    }
  );

  it('fails the page when the kind cannot be read at all', async () => {
    const server = await serve((origin) =>
      portalOn(
        origin,
        dbWithKind(async () => {
          throw new Error('register unreadable');
        })
      )
    );
    try {
      const browser = new Browser(server.origin);
      await signIn(browser, tenantToken(ORG_A));
      const page = await browser.request('/moderation');
      expect(page.status).toBe(500);
      expect(page.body).not.toContain('DEMO_NO_MODERATION_SETTINGS');
    } finally {
      await server.close();
    }
  });
});

describe('the explainer and the FAQ, through the route', () => {
  /**
   * The control case's database: the real tenant data layer except the kind
   * read, which answers whatever it is given (the same shape as the moderation
   * control above).
   */
  const dbWithKind = (kind: () => Promise<unknown>): TenantDb => {
    const real = new TenantDb(fixture.tenant);
    return new Proxy(real, {
      get(target, prop) {
        if (prop === 'ownKind') return kind;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  it('links the explainer and the FAQ from the landing of a REAL tenant only', async () => {
    const real = new Browser(app.origin);
    await signIn(real, tenantToken(ORG_A));
    const realLanding = await real.request('/');
    expect(realLanding.body).toContain('href="/explainer"');
    expect(realLanding.body).toContain('href="/faq"');

    const demo = new Browser(app.origin);
    await signIn(demo, tenantToken(ORG_B));
    const demoLanding = await demo.request('/');
    // The trial menu's guide link is the trial's own guide at /explainer; the FAQ is REAL only.
    expect(demoLanding.body).not.toContain('href="/faq"');
  });

  it('serves a REAL tenant the explainer and the FAQ, with no support link while support is off', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_A));
    const explainer = await browser.request('/explainer');
    expect(explainer.status).toBe(200);
    expect(explainer.body).toContain('EXPLAINER_TITLE');
    const faq = await browser.request('/faq');
    expect(faq.status).toBe(200);
    expect(faq.body).toContain('FAQ_TITLE');
    expect(faq.body).toContain('href="/documents"');
    expect(faq.body).not.toContain('href="/support');
  });

  it('gives a DEMO-registered tenant its trial guide at /explainer and the notice, with none of the content, at /faq', async () => {
    const browser = new Browser(app.origin);
    await signIn(browser, tenantToken(ORG_B));
    const guide = await browser.request('/explainer');
    expect(guide.status).toBe(200);
    expect(guide.body).toContain('TRIAL_GUIDE_START_HEADING');
    expect(guide.body).not.toContain('EXPLAINER_TITLE');
    const faq = await browser.request('/faq');
    expect(faq.status).toBe(200);
    expect(faq.body).toContain('DEMO_NO_EXPLAINER');
    expect(faq.body).not.toContain('FAQ_TITLE');
  });

  it.each([[undefined], ['real'], ['Real'], [''], [null]])(
    'refuses the kind %j: both pages fail, with no content and no demo notice (control case)',
    async (value) => {
      const server = await serve((origin) =>
        portalOn(
          origin,
          dbWithKind(async () => value)
        )
      );
      try {
        const browser = new Browser(server.origin);
        await signIn(browser, tenantToken(ORG_A));
        for (const path of ['/explainer', '/faq']) {
          const page = await browser.request(path);
          expect(page.status).toBe(500);
          expect(page.body).toContain('<a href="/logout">LOG_OUT_LINK_TEXT</a>');
          expect(page.body).not.toContain('EXPLAINER_TITLE');
          expect(page.body).not.toContain('FAQ_TITLE');
          expect(page.body).not.toContain('DEMO_NO_EXPLAINER');
        }
      } finally {
        await server.close();
      }
    }
  );
});

describe('the moderation pages while moderation is off', () => {
  it('answers /moderation with the coming-soon page and no settings', async () => {
    const server = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant), false));
    try {
      const browser = new Browser(server.origin);
      await signIn(browser, tenantToken(ORG_A));
      const page = await browser.request('/moderation');
      expect(page.status).toBe(200);
      const main = page.body.slice(page.body.indexOf('<main>'));
      expect(main).toContain('COMING_SOON_LABEL');
      expect(main).toContain('COMMENT_CHECKS_HEADING');
      expect(main).toContain('COMMENT_CHECKS_BODY');
      expect(main).not.toContain('<form');
      expect(main).not.toContain('<input');
      expect(main).not.toContain('/moderation/queue');
    } finally {
      await server.close();
    }
  });

  it('answers the queue, the held item and the save address as not found', async () => {
    const server = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant), false));
    try {
      const browser = new Browser(server.origin);
      await signIn(browser, tenantToken(ORG_A));
      expect((await browser.request('/moderation/queue')).status).toBe(404);
      expect((await browser.request('/moderation/item?id=1')).status).toBe(404);
      const save = await browser.request('/moderation/save', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'comment.spam.enabled=on',
      });
      expect(save.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('serves the settings, queue and save address again when it is switched on', async () => {
    const server = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant), true));
    try {
      const browser = new Browser(server.origin);
      await signIn(browser, tenantToken(ORG_A));
      const page = await browser.request('/moderation');
      expect(page.body).toContain('action="/moderation/save"');
      expect((await browser.request('/moderation/queue')).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});
