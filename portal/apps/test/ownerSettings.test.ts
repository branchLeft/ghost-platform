import { afterEach, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { mint } from './idp.js';
import { NOT_THE_OWNER } from './ownerRequestsRig.js';
import { startSettingsRig, type SettingsRig } from './ownerSettingsRig.js';

const REAL_A = '11111111-1111-4111-8111-111111111111';
const REAL_B = '22222222-2222-4222-8222-222222222222';

let rig: SettingsRig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (): Promise<SettingsRig> => {
  rig = await startSettingsRig({ registered: [REAL_A, REAL_B] });
  return rig;
};

const LIMITS = (tenant: string, fields: Record<string, string>): Record<string, string> => ({
  tenant_id: tenant,
  ...fields,
});

describe('who may reach the settings screen and change limits', () => {
  for (const entry of NOT_THE_OWNER) {
    it(`refuses ${entry.why}, and changes nothing`, async () => {
      const r = await up();
      const browser = new Browser(r.console_.origin);
      const token = mint({ org: entry.org, client: entry.client, role: entry.role });
      expect((await browser.finish(r.issuer.issue(token))).status).toBe(403);
      const page = await browser.request('/tenants');
      expect(page.status).toBe(302);
      expect(page.location).toBe('/login');
      const change = await r.post(
        browser,
        '/tenants/limits',
        LIMITS(REAL_A, { storage_mb: '200' })
      );
      expect(change.status).toBe(302);
      expect(change.location).toBe('/login');
      expect(r.store.calls).toEqual([]);
    });
  }

  it('lets the owner through, as the control case', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const list = await browser.request('/tenants');
    expect(list.status).toBe(200);
    expect(list.body).toContain('NAV_TENANTS');
    expect(list.body).toContain(REAL_A);
    const detail = await browser.request(`/tenants/detail?id=${REAL_A}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toContain(REAL_A);
  });

  it('serves no page under GET to the post-only route, and no post to a page', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    expect((await browser.request('/tenants/limits')).status).toBe(405);
    expect((await r.post(browser, '/tenants', LIMITS(REAL_A, {}))).status).toBe(405);
    expect(r.store.calls).toEqual([]);
  });
});

describe('a limits change writes the row and a history row', () => {
  it('moves all three limits together and shows the new history row on the tenant page', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const reply = await r.post(
      browser,
      '/tenants/limits',
      LIMITS(REAL_A, { storage_mb: '200', monthly_mail: '50', memory_mb: '512' })
    );
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/tenants/saved');
    expect(r.store.calls).toEqual([`limits:${REAL_A}`]);
    expect(r.store.tenants.get(REAL_A)?.limits).toEqual({
      storageMb: 200,
      monthlyMail: 50,
      memoryMb: 512,
    });
    const history = r.store.tenants.get(REAL_A)?.history ?? [];
    expect(history.map((h) => h.field)).toEqual([
      'limit_storage_mb',
      'limit_monthly_mail',
      'limit_memory_mb',
    ]);
    const detail = await browser.request(`/tenants/detail?id=${REAL_A}`);
    expect(detail.body).toContain('limit_storage_mb');
    expect(detail.body).toContain('100 to 200');
  });

  it('keeps a blank field at its current value, and writes no history for it', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/tenants/limits', LIMITS(REAL_A, { storage_mb: '200' }));
    expect(r.store.tenants.get(REAL_A)?.limits).toEqual({
      storageMb: 200,
      monthlyMail: 10,
      memoryMb: 256,
    });
    const fields = r.store.tenants.get(REAL_A)?.history.map((h) => h.field);
    expect(fields).toEqual(['limit_storage_mb']);
  });

  it('leaves tenant B exactly as it was', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const before = structuredClone(r.store.tenants.get(REAL_B));
    await r.post(browser, '/tenants/limits', LIMITS(REAL_A, { storage_mb: '200' }));
    expect(r.store.tenants.get(REAL_B)).toEqual(before);
  });
});

describe('inputs are checked before anything is written', () => {
  const refusals: [string, Record<string, string>][] = [
    ['a fraction', { storage_mb: '1.5' }],
    ['a sign', { storage_mb: '-3' }],
    ['text', { memory_mb: 'lots' }],
    ['zero storage (the minimum is one)', { storage_mb: '0' }],
    ['a value above the ceiling', { monthly_mail: '1000000000' }],
  ];
  for (const [what, fields] of refusals) {
    it(`refuses ${what}, and changes nothing`, async () => {
      const r = await up();
      const browser = await r.ownerBrowser();
      const reply = await r.post(browser, '/tenants/limits', LIMITS(REAL_A, fields));
      expect(reply.status).toBe(303);
      expect(reply.location).toBe('/tenants/refused/limits');
      expect(r.store.calls).toEqual([]);
    });
  }

  it('refuses a tenant id that is not a UUID, and changes nothing', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const reply = await r.post(
      browser,
      '/tenants/limits',
      LIMITS('not-an-id', { storage_mb: '1' })
    );
    expect(reply.location).toBe('/tenants/refused/tenant');
    expect(r.store.calls).toEqual([]);
  });

  it('names a tenant the register does not hold, logs a fault, and changes nothing', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const unknown = '33333333-3333-4333-8333-333333333333';
    const reply = await r.post(browser, '/tenants/limits', LIMITS(unknown, { storage_mb: '1' }));
    expect(reply.location).toBe('/tenants/refused/not-registered');
    expect(r.errors.length).toBe(1);
    expect(r.store.calls).toEqual([]);
  });

  it('shows a tenant page for a malformed id as refused, not as a crash', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const page = await browser.request('/tenants/detail?id=%3Cscript%3E');
    expect(page.status).toBe(200);
    expect(page.body).toContain('SETTINGS_TENANT_REFUSED');
    expect(page.body).not.toContain('<script>');
  });
});
