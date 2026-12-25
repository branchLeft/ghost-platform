import { afterEach, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { mint } from './idp.js';
import { NOT_THE_OWNER, startRig, type Rig } from './ownerRequestsRig.js';

const DEMO = '44444444-4444-4444-8444-444444444444';
let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (): Promise<Rig> => {
  rig = await startRig({ running: [DEMO] });
  return rig;
};

describe('who may reach the trials list and its Stop', () => {
  for (const entry of NOT_THE_OWNER) {
    it(`refuses ${entry.why}, and stops nothing`, async () => {
      const r = await up();
      const browser = new Browser(r.console_.origin);
      const token = mint({ org: entry.org, client: entry.client, role: entry.role });
      expect((await browser.finish(r.issuer.issue(token))).status).toBe(403);
      const page = await browser.request('/trials');
      expect(page.status).toBe(302);
      expect(page.location).toBe('/login');
      const stop = await r.post(browser, '/trials/stop', { demo_id: DEMO });
      expect(stop.status).toBe(302);
      expect(stop.location).toBe('/login');
      expect(r.stops).toEqual([]);
    });
  }

  it('refuses a POST from another origin, even for the owner', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const post = await browser.request('/trials/stop', {
      method: 'POST',
      headers: {
        origin: 'https://elsewhere.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `demo_id=${DEMO}`,
    });
    expect(post.status).not.toBe(303);
    expect(r.stops).toEqual([]);
  });

  it('lets the owner see the list and stop a trial, as the control case', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const list = await browser.request('/trials');
    expect(list.status).toBe(200);
    const reply = await r.post(browser, '/trials/stop', { demo_id: DEMO });
    expect(reply.status).toBe(303);
    expect(r.stops).toEqual([DEMO]);
  });
});
