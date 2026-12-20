import { afterEach, describe, expect, it } from 'vitest';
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

describe('the read-only view of every billed tenant', () => {
  it('shows each billed tenant with its reference and state', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/billing/reference', REFERENCE_FORM(REAL_A, 'INV-A-1'));
    await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'paid'));
    await r.post(browser, '/billing/state', STATE_FORM(REAL_B, 'unpaid'));
    const page = await browser.request('/billing');
    expect(page.status).toBe(200);
    expect(page.body).toContain('BILLING_ALL_HEADING');
    expect(page.body).toContain(REAL_A);
    // The state labels also sit in the state picker, so the table's own cells are checked.
    expect(page.body).toContain('<td>INV-A-1</td>');
    expect(page.body).toContain('<td>STATE_PAID</td>');
    expect(page.body).toContain(REAL_B);
    expect(page.body).toContain('<td>STATE_UNPAID</td>');
  });

  it('says so when no tenant has a billing record yet', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    const page = await browser.request('/billing');
    expect(page.body).toContain('BILLING_ALL_NONE');
  });

  it('does not change any record when it is shown', async () => {
    const r = await up();
    const browser = await r.ownerBrowser();
    await r.post(browser, '/billing/state', STATE_FORM(REAL_A, 'overdue'));
    const before = new Map(r.store.rows);
    await browser.request('/billing');
    expect(r.store.rows).toEqual(before);
  });
});
