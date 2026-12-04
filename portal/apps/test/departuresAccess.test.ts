import { afterEach, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { mint } from './idp.js';
import { NOT_THE_OWNER, startRig, TENANT_ONE, type Rig } from './ownerRequestsRig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (): Promise<Rig> => {
  rig = await startRig({ registered: [TENANT_ONE] });
  return rig;
};

/** What a session that is not the owner's must get from every route of the departure screen. */
async function expectNothingReachable(r: Rig, browser: Browser): Promise<void> {
  const page = await browser.request('/departures');
  expect(page.status).toBe(302);
  expect(page.location).toBe('/login');
  const approve = await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
  expect(approve.status).toBe(302);
  expect(approve.location).toBe('/login');
  expect(r.departureCalls).toEqual([]);
  expect(r.mock.store.listDepartures()).toEqual([]);
}

describe('who may reach the departure screen and its Approve', () => {
  for (const entry of NOT_THE_OWNER) {
    it(`refuses ${entry.why}, and approves nothing`, async () => {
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
    const post = await forged.request('/departures/approve', {
      method: 'POST',
      headers: {
        origin: r.console_.origin,
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `tenant_id=${TENANT_ONE}`,
    });
    expect(post.status).toBe(302);
    expect(post.location).toBe('/login');
    expect(r.departureCalls).toEqual([]);
  });

  it('refuses a POST from another origin, even for the owner', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const post = await browser.request('/departures/approve', {
      method: 'POST',
      headers: {
        origin: 'https://elsewhere.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `tenant_id=${TENANT_ONE}`,
    });
    expect(post.status).not.toBe(303);
    expect(r.departureCalls).toEqual([]);
  });

  it('lets the owner through, as the control case', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    expect((await browser.request('/departures')).status).toBe(200);
    const reply = await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
    expect(reply.status).toBe(303);
    expect(r.departureCalls).toEqual([TENANT_ONE]);
    expect(r.mock.store.listDepartures()).toHaveLength(1);
  });
});
