import { afterEach, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { mint } from './idp.js';
import { NOT_THE_OWNER } from './ownerRequestsRig.js';
import { REFERENCE_FORM, startBillingRig, STATE_FORM, type BillingRig } from './ownerBillingRig.js';

const REAL_A = '11111111-1111-4111-8111-111111111111';
const REAL_B = '22222222-2222-4222-8222-222222222222';
const ALL = [REAL_A, REAL_B];

let rig: BillingRig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (): Promise<BillingRig> => {
  rig = await startBillingRig({ registered: ALL });
  return rig;
};

async function expectNothingReachable(r: BillingRig, browser: Browser): Promise<void> {
  const page = await browser.request('/billing');
  expect(page.status).toBe(302);
  expect(page.location).toBe('/login');
  const state = await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'paid'));
  expect(state.status).toBe(302);
  expect(state.location).toBe('/login');
  const reference = await r.post(browser, '/billing/reference', REFERENCE_FORM(REAL_A, 'INV-1'));
  expect(reference.status).toBe(302);
  expect(reference.location).toBe('/login');
  expect(r.store.calls).toEqual([]);
}

describe('who may reach the billing screen and change a tenant', () => {
  for (const entry of NOT_THE_OWNER) {
    it(`refuses ${entry.why}, and changes nothing`, async () => {
      const r = await up();
      const browser = new Browser(r.console_.origin);
      const token = mint({ org: entry.org, client: entry.client, role: entry.role });
      expect((await browser.finish(r.issuer.issue(token))).status).toBe(403);
      await expectNothingReachable(r, browser);
    });
  }

  it('refuses a visitor with no session, and a forged session cookie', async () => {
    const r = await up();
    await expectNothingReachable(r, new Browser(r.console_.origin));
    const cookie = 'console_session=not-a-session; portal_session=not-a-session';
    const forged = new Browser(r.console_.origin);
    const post = await forged.request('/billing/state', {
      method: 'POST',
      headers: {
        origin: r.console_.origin,
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(STATE_FORM(REAL_A, 'paid')).toString(),
    });
    expect(post.status).toBe(302);
    expect(post.location).toBe('/login');
    expect(r.store.calls).toEqual([]);
  });

  it('refuses the owner posting with a missing, foreign or null origin (the console checks the origin, no token exists)', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const body = new URLSearchParams(STATE_FORM(REAL_A, 'paid')).toString();
    const type = 'application/x-www-form-urlencoded';
    const headerSets: Record<string, string>[] = [
      { origin: 'https://evil.example', 'content-type': type },
      { 'content-type': type },
      { origin: 'null', 'content-type': type },
    ];
    for (const headers of headerSets) {
      const reply = await browser.request('/billing/state', { method: 'POST', headers, body });
      expect(reply.status).toBe(403);
    }
    expect(r.store.calls).toEqual([]);
  });

  it('serves no page under GET to a post-only route, and no post to the page', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    expect((await browser.request('/billing/state')).status).toBe(405);
    expect((await r.post(browser, '/billing', STATE_FORM(REAL_A, 'paid'))).status).toBe(405);
    expect(r.store.calls).toEqual([]);
  });

  it('lets the owner through, as the control case', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const page = await browser.request('/billing');
    expect(page.status).toBe(200);
    expect(page.body).toContain('NAV_BILLING');
    const reply = await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'paid'));
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/billing/saved');
    expect(r.store.calls).toEqual([`state:${REAL_A}`]);
  });
});

describe('one tenant change leaves another untouched', () => {
  it('sets A to overdue and leaves B exactly as it was', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/billing/reference', REFERENCE_FORM(REAL_B, 'INV-B-1'));
    const before = r.store.rows.get(REAL_B);
    await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'overdue'));
    expect(r.store.rows.get(REAL_B)).toEqual(before);
    expect(r.store.rows.get(REAL_A)?.paymentState).toBe('overdue');
    const overdue = await browser.request('/billing');
    // The overdue list's items only: the billed-tenant table lists every tenant, so it is not checked here.
    expect(overdue.body).toContain(`<li><code>${REAL_A}</code>`);
    expect(overdue.body).not.toContain(`<li><code>${REAL_B}</code>`);
  });

  it('sets a reference on A without changing B reference or state', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/billing/state', STATE_FORM(REAL_B, 'paid'));
    await r.post(browser, '/billing/reference', REFERENCE_FORM(REAL_A, 'INV-2026-0042'));
    expect(r.store.rows.get(REAL_B)?.paymentState).toBe('paid');
    expect(r.store.rows.get(REAL_B)?.billingReference).toBeNull();
    expect(r.store.rows.get(REAL_A)?.billingReference).toBe('INV-2026-0042');
  });
});

describe('what the owner may enter', () => {
  it('refuses a reference that looks like a card number or bank detail, and stores none', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const refused = [
      '4242424242424242',
      '4242-4242-4242-4242',
      '4242 4242 4242 4242',
      'GB29NWBK60161331926819',
      'ab@example.com',
      '<script>alert(1)</script>',
      "x' OR 1=1 --",
      'https://example.com/pay',
    ];
    for (const reference of refused) {
      const reply = await r.post(browser, '/billing/reference', REFERENCE_FORM(REAL_A, reference));
      expect(reply.status).toBe(303);
      expect(reply.location).toBe('/billing/refused/reference');
    }
    expect(r.store.rows.get(REAL_A)?.billingReference ?? null).toBeNull();
    expect(r.store.calls).toEqual([]);
  });

  it('refuses a state outside the list, a non-UUID tenant, and an unregistered tenant (named apart)', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    expect((await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'settled'))).location).toBe(
      '/billing/refused/state'
    );
    expect(
      (await r.post(browser, '/billing/state', STATE_FORM('not-a-uuid', 'paid'))).location
    ).toBe('/billing/refused/tenant');
    expect(
      (
        await r.post(
          browser,
          '/billing/state',
          STATE_FORM('55555555-5555-4555-8555-555555555555', 'paid')
        )
      ).location
    ).toBe('/billing/refused/not-registered');
    expect(r.store.rows.has(REAL_A)).toBe(false);
  });

  it('escapes a stored reference in the overdue list', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    r.store.rows.set(REAL_A, {
      tenantId: REAL_A,
      billingReference: '"><img src=x onerror=alert(1)>',
      paymentState: 'overdue',
      stateChangedAt: new Date('2026-12-01T00:00:00Z'),
    });
    const page = await browser.request('/billing');
    expect(page.body).not.toContain('<img src=x');
    expect(page.body).toContain('&quot;&gt;&lt;img');
  });
});
