import { afterEach, describe, expect, it } from 'vitest';
import { startRig, TENANT_ONE, TENANT_THREE, TENANT_TWO, type Rig } from './ownerRequestsRig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (options?: Parameters<typeof startRig>[0]): Promise<Rig> => {
  rig = await startRig({ registered: [TENANT_ONE, TENANT_TWO, TENANT_THREE], ...options });
  return rig;
};

/** What a departure page must never say: a word for the data being gone. */
const GONE_WORDS = /DELETED|GONE|REMOVED|WIPED|ERASED/;

const APPROVE_BUTTON = '<button type="submit">DEPARTURE_APPROVE</button>';

describe('the owner console departure screen', () => {
  it('lists each registered tenant with one Approve button, and says approving only starts it', async () => {
    const r = await up();
    const page = await (await r.ownerBrowser()).request('/departures');
    expect(page.status).toBe(200);
    expect(page.body).toContain('NAV_DEPARTURES');
    expect(page.body).toContain('DEPARTURE_APPROVAL_STARTS_ONLY');
    for (const tenant of [TENANT_ONE, TENANT_TWO, TENANT_THREE]) {
      expect(page.body).toContain(tenant);
    }
    expect(page.body.split(APPROVE_BUTTON)).toHaveLength(4);
    expect(page.body).not.toContain('DEPARTURES_APPROVED_HEADING');
    expect(page.body).not.toMatch(GONE_WORDS);
  });

  it('pressing Approve records one approval with the departure scope alone, and nothing is said as gone', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const reply = await r.post(browser, '/departures/approve', { tenant_id: TENANT_TWO });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/departures');

    const recorded = r.mock.store.listDepartures();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      tenant_id: TENANT_TWO,
      approval: { tenant_id: TENANT_TWO, scopes: ['departure'] },
      progress: [],
      backup_key_destroyed_at: null,
    });

    const page = await browser.request('/departures');
    expect(page.body).toContain('DEPARTURES_APPROVED_HEADING');
    expect(page.body).toContain('DEPARTURE_NO_PROGRESS_YET');
    expect(page.body).toContain('DEPARTURE_NO_RESIDUAL_WINDOW_YET');
    // The approved tenant no longer offers a button; the other two still do.
    expect(page.body.split(APPROVE_BUTTON)).toHaveLength(3);
    expect(page.body).not.toContain('ERASURE_RESIDUAL');
    expect(page.body).not.toMatch(GONE_WORDS);
  });

  it('a double submit and a replayed POST leave one approval', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const replies = await Promise.all([
      r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE }),
      r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE }),
    ]);
    replies.push(await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE }));
    for (const reply of replies) expect(reply.location).toBe('/departures');
    expect(r.mock.store.listDepartures()).toHaveLength(1);
  });

  it('shows the controller progress events, and no residual window while the key is not destroyed', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
    const { store } = r.mock;
    store.recordDepartureProgress(TENANT_ONE, {
      type: 'run-started',
      at: '2026-02-01T00:00:00.000Z',
    });
    store.recordDepartureProgress(TENANT_ONE, {
      type: 'step-complete',
      at: '2026-02-01T00:01:00.000Z',
      step: 'take-final-export',
    });
    store.recordDepartureProgress(TENANT_ONE, {
      type: 'step-failed',
      at: '2026-02-01T00:02:00.000Z',
      step: 'erase-backup-identity',
      reason: 'HOST_REFUSED',
    });
    const body = (await browser.request('/departures')).body;
    expect(body).toContain('DEPARTURE_EVENT_RUN_STARTED');
    expect(body).toContain('DEPARTURE_EVENT_STEP_COMPLETE DEPARTURE_STEP_TAKE_FINAL_EXPORT');
    expect(body).toContain('DEPARTURE_EVENT_STEP_FAILED DEPARTURE_STEP_ERASE_BACKUP_IDENTITY');
    expect(body).toContain('<code>HOST_REFUSED</code>');
    expect(body).toContain('DEPARTURE_NO_RESIDUAL_WINDOW_YET');
    expect(body).not.toContain('ERASURE_RESIDUAL');
    expect(body).not.toContain('ERASURE_KEY_DESTROYED_AT');
    expect(body).not.toMatch(GONE_WORDS);
  });

  it('states the residual window only after the controller reports the backup key destroyed', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
    r.mock.store.recordDepartureProgress(TENANT_ONE, {
      type: 'step-complete',
      at: '2026-02-01T00:05:00.000Z',
      step: 'erase-backup-identity',
    });
    const body = (await browser.request('/departures')).body;
    for (const word of [
      'ERASURE_RESIDUAL_HEADING',
      'ERASURE_KEY_DESTROYED_AT',
      '<time datetime="2026-02-01T00:05:00.000Z">2026-02-01T00:05:00.000Z</time>',
      'ERASURE_RESIDUAL_AROUND_DAYS',
      '<dd>46</dd>',
      'ERASURE_RESIDUAL_NO_UPPER_BOUND',
      'ERASURE_RESIDUAL_REASON_ANCHOR_DUMP_NEVER_PRUNED',
    ]) {
      expect(body, word).toContain(word);
    }
    expect(body).not.toContain('DEPARTURE_NO_RESIDUAL_WINDOW_YET');
    expect(body).not.toMatch(GONE_WORDS);
    // No bound is claimed.
    expect(body).not.toMatch(/WITHIN|AT_MOST|UP_TO|MAXIMUM|GUARANTEE|BY_DATE|ENDS/);
  });

  it('a tenant the service does not know is a not-found page, and records nothing', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const unknown = '99999999-9999-4999-8999-999999999999';
    const reply = await r.post(browser, '/departures/approve', { tenant_id: unknown });
    expect(reply.location).toBe('/departures/not-found');
    expect((await browser.request('/departures/not-found')).body).toContain(
      'DEPARTURE_TENANT_NOT_FOUND'
    );
    expect(r.mock.store.listDepartures()).toEqual([]);
  });

  it('a malformed tenant id never reaches the service', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    for (const value of ['', 'not-a-uuid', `${TENANT_ONE}/x`, `../${TENANT_ONE}`]) {
      const reply = await r.post(browser, '/departures/approve', { tenant_id: value });
      expect(reply.location).toBe('/departures/not-found');
    }
    expect(r.departureCalls).toEqual([]);
  });

  it('has no screen, no action and no nav entry with no provisioning configuration', async () => {
    const r = await up({ provisioned: false });
    const browser = await r.ownerBrowser();
    expect((await browser.request('/departures')).status).toBe(404);
    const reply = await r.post(browser, '/departures/approve', { tenant_id: TENANT_ONE });
    expect(reply.status).not.toBe(303);
    expect(r.departureCalls).toEqual([]);
    expect((await browser.request('/')).body).not.toContain('NAV_DEPARTURES');
  });
});
