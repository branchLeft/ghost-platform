import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  afterSignUp,
  createFixture,
  makeLive,
  newAccount,
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../data/test/helpers.js';
import { tenantRegister } from '../../data/src/schema.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CREDENTIAL_A,
  CREDENTIAL_B,
  deadBaseUrl,
  portalOn,
  postForm,
  settingsFor,
  signedIn,
  startMock,
  type RunningMock,
} from './promotionRig.js';

// Tenant B is a customer who signed up from a trial, tenant A one with none.
const DEMO_SLOT = '66666666-6666-4666-8666-666666666666';
const DEMO_ORG = 'org-demo-slot';
let fixture: Fixture;
let db: TenantDb;

/** What a customer sends when the consent box is ticked. */
const TICKED = { consent: 'yes', period: 'monthly', mail: 'ours' };

beforeAll(async () => {
  fixture = await createFixture();
  // The trial is LIVE: the hold that the request writes is refused for any other state.
  await makeLive(fixture, await afterSignUp(fixture, TENANT_B), 1);
  await fixture.adminDb.insert(tenantRegister).values({
    tenantId: DEMO_SLOT,
    zitadelOrgId: DEMO_ORG,
    kind: 'DEMO',
    accountId: await newAccount(fixture.adminDb, DEMO_ORG),
  });
  db = new TenantDb(fixture.tenant);
});

afterAll(async () => {
  await fixture.close();
});

/** The portal under test, with a fresh mock behind it for each test. */
let api: RunningMock;
let app: Running;
let errorLines: string[];

async function start(
  options: {
    baseUrl?: string;
    readDb?: TenantDb;
    credentials?: 'issued' | 'wrong';
  } = {}
): Promise<void> {
  api = await startMock();
  errorLines = [];
  const settings = settingsFor(options.baseUrl ?? api.baseUrl);
  const provisioning =
    options.credentials === 'wrong' ? { ...settings, credentialFor: () => 'NOT_ISSUED' } : settings;
  app = await serve((origin) =>
    portalOn(origin, options.readDb ?? db, { provisioning }, errorLines)
  );
}

beforeEach(async () => {
  await start();
});

afterEach(async () => {
  await app.close();
  await api.close();
});

const requests = () => api.mock.store.listRequests(undefined);

describe('Ask for Essentials: the page', () => {
  it('shows a customer from a trial the consent words, one box not ticked in advance, and one button, and a navigation entry on every page', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const page = await browser.request('/essentials');
    expect(page.status).toBe(200);
    expect(page.body).toContain('ESSENTIALS_TITLE');
    expect(page.body).toContain('>Essentials</a>');
    expect(page.body).toContain('action="/essentials/request"');
    expect(page.body).toContain('REQUEST_ESSENTIALS');
    expect(page.body).toContain('UPGRADE_CONSENT_SENTENCE');
    expect(page.body).toContain('UPGRADE_CONSENT_LINE');
    expect(page.body.match(/<(input|textarea|select)\b[^>]*>/g)).toEqual([
      '<input type="checkbox" name="consent" value="yes">',
      '<input type="radio" name="period" value="monthly" required>',
      '<input type="radio" name="period" value="yearly" required>',
      '<input type="radio" name="mail" value="ours" required>',
      '<input type="radio" name="mail" value="sweego" required>',
      '<input type="radio" name="mail" value="mailgun" required>',
    ]);
    expect((await browser.request('/')).body).toContain('>Essentials</a>');
  });

  it.each([
    ['a customer with no trial', ORG_A],
    ['a demo slot', DEMO_ORG],
  ])('shows %s a placeholder and no form', async (_who, org) => {
    const browser = await signedIn(app.origin, org);
    const page = await browser.request('/essentials');
    expect(page.status).toBe(200);
    expect(page.body).toContain('NOT_FOR_THIS_TENANT');
    expect(page.body).not.toContain('<form method="post" action="/essentials/request"');
  });

  it.each([
    ['/essentials/sent', 'ESSENTIALS_REQUEST_PENDING'],
    ['/essentials/open-request', 'ANOTHER_REQUEST_ALREADY_OPEN'],
    ['/essentials/unavailable', 'ESSENTIALS_NOT_AVAILABLE_NOW'],
  ])('renders %s as an ALL_CAPS placeholder', async (path, heading) => {
    const browser = await signedIn(app.origin, ORG_B);
    const page = await browser.request(path);
    expect(page.status).toBe(200);
    // The title and the shell header (approved wording) are not placeholders; the body is.
    const body = page.body.replace(/<title>[^<]*<\/title>|<header>[\s\S]*?<\/header>/g, '');
    const words = [...body.matchAll(/>([^<]*)</g)].flatMap((match) =>
      (match[1] ?? '').split(/\s+/).filter((word) => word !== '')
    );
    expect(words).toContain(heading);
    for (const word of words) expect(word, path).toMatch(/^[A-Z0-9_]+$/);
  });

  it('sends a request with no session to sign in', async () => {
    const reply = await new Browser(app.origin).request('/essentials');
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/login');
  });
});

describe('Ask for Essentials: the request', () => {
  it('creates exactly one pending request for a signed-in demo tenant and shows its confirmation', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/essentials/sent');
    const [only, ...rest] = requests();
    expect(rest).toHaveLength(0);
    expect(only).toMatchObject({ tenant_id: TENANT_B, tier: 'essentials', state: 'pending' });
    const page = await browser.request('/essentials/sent');
    expect(page.body).toContain('ESSENTIALS_REQUEST_PENDING');
    expect(errorLines).toEqual([]);
    expect(api.errors).toEqual([]);
  });

  it('creates one request, not two, for a double submit, and shows the pending state both times', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const first = await postForm(browser, app.origin, '/essentials/request', TICKED);
    const second = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect([first.location, second.location]).toEqual(['/essentials/sent', '/essentials/sent']);
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ['a customer with no trial', ORG_A],
    ['a demo slot', DEMO_ORG],
  ])('refuses %s, and the API is never asked', async (_who, org) => {
    const browser = await signedIn(app.origin, org);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.status).toBe(400);
    expect(reply.body).toBe('REFUSED');
    expect(requests()).toHaveLength(0);
    expect(errorLines.join('\n')).toContain('PromotionError');
  });

  it('refuses a request with no session and creates nothing', async () => {
    const reply = await postForm(new Browser(app.origin), app.origin, '/essentials/request');
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/login');
    expect(requests()).toHaveLength(0);
  });

  it('refuses a post from another origin and creates nothing', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, 'https://other.example.org', '/essentials/request');
    expect(reply.status).toBe(403);
    expect(requests()).toHaveLength(0);
  });

  it('answers a GET on the action with 405 and creates nothing', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    expect((await browser.request('/essentials/request')).status).toBe(405);
    expect(requests()).toHaveLength(0);
  });

  it('files the request under the signed-in tenant, whatever the query, the form or a header names', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(
      browser,
      app.origin,
      `/essentials/request?tenant=${TENANT_A}&tenant_id=${TENANT_A}`,
      {
        ...TICKED,
        tenant: TENANT_A,
        tenant_id: TENANT_A,
        tier: 'professional-enquiry',
        demo_id: TENANT_A,
      },
      { 'x-tenant-id': TENANT_A, 'x-tenant-credential': CREDENTIAL_A }
    );
    expect(reply.location).toBe('/essentials/sent');
    const all = requests();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ tenant_id: TENANT_B, tier: 'essentials' });
    expect(all.some((request) => request.tenant_id === TENANT_A)).toBe(false);
  });

  it('answers a refusal, creates nothing and logs no credential when the API refuses the portal', async () => {
    await app.close();
    await api.close();
    await start({ credentials: 'wrong' });
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.status).toBe(400);
    expect(requests()).toHaveLength(0);
    const logged = errorLines.join('\n');
    expect(logged).toContain('PromotionError');
    for (const secret of ['NOT_ISSUED', CREDENTIAL_A, CREDENTIAL_B]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('Ask for Essentials: the consent', () => {
  it('refuses a request whose box is not ticked, and asks nothing and creates nothing', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request');
    expect(reply.status).toBe(400);
    expect(reply.body).toBe('REFUSED');
    expect(requests()).toHaveLength(0);
    expect(errorLines.join('\n')).toContain('PromotionError');
  });

  it('takes the consent id and time from the server, and ignores any the browser sends', async () => {
    const browser = await signedIn(app.origin, ORG_B);
    const forged = '99999999-9999-4999-8999-999999999999';
    const reply = await postForm(browser, app.origin, '/essentials/request', {
      ...TICKED,
      consent_id: forged,
      recorded_at: '1999-01-01T00:00:00.000Z',
      wording_version: 'some-other-words',
    });
    expect(reply.location).toBe('/essentials/sent');
    const [only] = requests();
    expect(only?.consent).toMatchObject({ wording_version: 'essentials-upgrade-bdfc4915b32d' });
    expect(only?.consent?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
    expect(only?.consent?.id).not.toBe(forged);
    expect(only?.consent?.recorded_at).not.toBe('1999-01-01T00:00:00.000Z');
    expect(Math.abs(Date.parse(only?.consent?.recorded_at ?? '') - Date.now())).toBeLessThan(
      60_000
    );
  });
});

describe('Ask for Essentials: asking again while pending', () => {
  it('records the box ticked on asking again, on the request made before consent was recorded', async () => {
    api.mock.store.createRequest(TENANT_B, 'essentials', ESSENTIALS_CONSENT);
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.location).toBe('/essentials/sent');
    expect(requests()).toHaveLength(1);
    expect(requests()[0]?.consent).toMatchObject({
      wording_version: 'essentials-upgrade-bdfc4915b32d',
    });
  });
});

describe('Ask for Essentials: what the contract answers', () => {
  it('shows another request is open, and creates nothing, when the tenant has asked about Professional', async () => {
    api.mock.store.createRequest(TENANT_B, 'professional-enquiry');
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.location).toBe('/essentials/open-request');
    expect(requests()).toHaveLength(1);
    expect(requests()[0]?.tier).toBe('professional-enquiry');
  });

  it('shows the demo cannot be promoted now, and creates nothing, when its state forbids it', async () => {
    api.mock.store.seedDemoTenant(TENANT_B, 'PROMOTED');
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.location).toBe('/essentials/unavailable');
    expect(requests()).toHaveLength(0);
  });
});

describe('Ask for Essentials: when it cannot be done', () => {
  it('answers a refusal and logs the error name only when the API cannot be reached', async () => {
    await app.close();
    await api.close();
    await start({ baseUrl: await deadBaseUrl() });
    const browser = await signedIn(app.origin, ORG_B);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.status).toBe(400);
    expect(reply.body).toBe('REFUSED');
    expect(errorLines).toEqual([
      JSON.stringify({ event: 'portal.error', step: 'action', error: 'PromotionError' }),
    ]);
  });

  it('answers a failure and logs the error name only when the tenant register cannot be read', async () => {
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === 'ownTrial') return async () => Promise.reject(new Error('SECRET_DRIVER_TEXT'));
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await app.close();
    await api.close();
    await start({ readDb: broken });
    const browser = await signedIn(app.origin, ORG_B);
    expect((await browser.request('/essentials')).status).toBe(500);
    const reply = await postForm(browser, app.origin, '/essentials/request', TICKED);
    expect(reply.status).toBe(400);
    expect(requests()).toHaveLength(0);
    expect(errorLines.join('\n')).not.toContain('SECRET_DRIVER_TEXT');
    expect(errorLines.join('\n')).toContain('PromotionError');
  });
});

describe('Ask for Essentials: without the provisioning API configured', () => {
  it('has no page, no action and no navigation entry', async () => {
    const bare = await serve((origin) => portalOn(origin, db, {}, []));
    try {
      const browser = await signedIn(bare.origin, ORG_B);
      for (const path of ['/essentials', '/essentials/sent']) {
        expect((await browser.request(path)).status).toBe(404);
      }
      expect((await postForm(browser, bare.origin, '/essentials/request')).status).toBe(404);
      expect((await browser.request('/')).body).not.toContain('>Essentials</a>');
    } finally {
      await bare.close();
    }
  });
});
