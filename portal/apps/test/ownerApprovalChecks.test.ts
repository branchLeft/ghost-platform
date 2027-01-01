import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NoPlacementCapacityError,
  TenantNameMissingError,
  TenantNotPaidError,
  TenantReturnRefusedError,
  TenantSignInNotReadyError,
  type ApprovalReadiness,
  type EstateSettings,
} from 'ghost-platform-portal-data/owner';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import {
  OWNER_CREDENTIAL,
  READY,
  requestId,
  startRig,
  TENANT_ONE,
  TENANT_TWO,
  type Rig,
} from './ownerRequestsRig.js';

// What the console shows the owner before an approval, what it refuses before it asks the
// provisioning API, the one click that marks a tenant paid and approves, and how the reconcile
// treats an approval the database holds back. The database's own rules are in the data package.

const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 1,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'f'.repeat(64)}`,
  mediaMode: 'gateway',
};
const UNPAID: ApprovalReadiness = {
  ...READY,
  payment: 'unpaid',
  billingReference: null,
  blockers: ['not-paid'],
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** A console with the estate's rules, the readiness each tenant has, and one waiting request each. */
async function start(
  readiness: ApprovalReadiness | null | ((tenantId: string) => ApprovalReadiness | null)
): Promise<Rig> {
  rig = await startRig({
    estate: ESTATE,
    registered: [TENANT_ONE],
    readiness: (tenantId) =>
      Promise.resolve(typeof readiness === 'function' ? readiness(tenantId) : readiness),
  });
  rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
  return rig;
}

const button = (label: string, disabled: boolean) =>
  `<button type="submit"${disabled ? ' disabled' : ''}>${label}</button>`;

describe('the queue says payment, sign-in and place, and why Approve is off', () => {
  it('shows an unpaid customer: Approve off with the reason, and the one click that pays and approves', async () => {
    const r = await start(UNPAID);
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    for (const word of ['Not paid', 'Ready', 'One free']) {
      expect(page).toContain(word);
    }
    expect(page).toContain(button('Approve', true));
    expect(page).not.toContain(button('Approve', false));
    expect(page).toContain('Not paid.');
    expect(page).toContain('action="/requests/pay-and-approve"');
    expect(page).toContain('Mark paid and approve');
    expect(page).toContain('name="reference"');
  });

  it('offers Approve when nothing stands in the way, and no pay form', async () => {
    const r = await start(READY);
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain(button('Approve', false));
    expect(page).toContain('Paid');
    expect(page).toContain('Ready');
    expect(page).not.toContain('Mark paid and approve');
    expect(page).not.toContain('<li>');
  });

  it('shows a sign-in that cannot work as the reason, with no pay form to click past it', async () => {
    const r = await start({
      ...READY,
      signIn: 'refused',
      blockers: ['sign-in-not-ready'],
    });
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain('Cannot log in');
    expect(page).toContain('APPROVE_BLOCKED_SIGN_IN');
    expect(page).toContain(button('Approve', true));
    expect(page).not.toContain('Mark paid and approve');
  });

  it('lists every reason when several stand in the way, and offers no pay form', async () => {
    const r = await start({
      ...UNPAID,
      signIn: 'refused',
      place: 'full',
      blockers: ['not-paid', 'sign-in-not-ready', 'no-free-place'],
    });
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    for (const word of [
      'Not paid.',
      'APPROVE_BLOCKED_SIGN_IN',
      'No server place is free.',
      'None free',
    ]) {
      expect(page).toContain(word);
    }
    expect(page).not.toContain('Mark paid and approve');
  });

  it('says a full estate is full, and a returning customer is refused', async () => {
    const full = await start({ ...READY, place: 'full', blockers: ['no-free-place'] });
    expect((await (await full.ownerBrowser()).request('/requests')).body).toContain(
      'No server place is free.'
    );
    await rig?.close();
    const returned = await start({ ...READY, place: 'placed', blockers: ['returned'] });
    expect((await (await returned.ownerBrowser()).request('/requests')).body).toContain(
      'This customer has left.'
    );
  });

  it('names an internal no-sign-in tenant and a broken sign-up each with its own reason, Approve off', async () => {
    for (const [blocker, word] of [
      ['no-sign-in', 'An internal site nobody can log in to.'],
      ['sign-up-broken', 'Their sign-up did not finish, so they cannot log in.'],
    ] as const) {
      const r = await start({ ...READY, signIn: 'refused', blockers: [blocker] });
      const page = (await (await r.ownerBrowser()).request('/requests')).body;
      expect(page).toContain(word);
      expect(page).not.toContain('APPROVE_BLOCKED_SIGN_IN');
      expect(page).toContain(button('Approve', true));
      await rig?.close();
    }
  });

  it('says so when the tenant is not in the register, and leaves Approve off', async () => {
    const r = await start(null);
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain('Not in the tenant register.');
    expect(page).toContain(button('Approve', true));
  });

  it('shows the rules with no estate settings too, and says nothing is allocated', async () => {
    rig = await startRig({
      registered: [TENANT_ONE],
      readiness: () => Promise.resolve({ ...UNPAID, place: 'not-allocated' }),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const page = (await (await rig.ownerBrowser()).request('/requests')).body;
    expect(page).toContain(button('Approve', true));
    expect(page).toContain('Not paid');
    expect(page).toContain('Not assigned here');
    expect(page).toContain('Not paid.');
  });

  it('says a tenant with no name is the reason', async () => {
    const r = await start({ ...READY, blockers: ['name-missing'] });
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain('No name recorded.');
    expect(page).toContain(button('Approve', true));
    expect(page).not.toContain('Mark paid and approve');
  });
});

describe('the rules run before the provisioning API is asked', () => {
  it.each([
    ['no-trial', { ...READY, blockers: ['no-trial'] }],
    ['other-trial', { ...READY, blockers: ['other-trial'] }],
    ['not-paid', { ...UNPAID }],
    ['name-missing', { ...READY, blockers: ['name-missing'] }],
    ['sign-in-not-ready', { ...READY, signIn: 'refused', blockers: ['sign-in-not-ready'] }],
    ['no-free-place', { ...READY, place: 'full', blockers: ['no-free-place'] }],
    ['returned', { ...READY, blockers: ['returned'] }],
    ['no-open-hold', { ...READY, blockers: ['no-open-hold'] }],
  ] as const)('%s: nothing is sent and nothing is recorded', async (blocker, readiness) => {
    const reason = {
      'no-trial': 'There is no trial to move.',
      'other-trial': "The request is for someone else's trial.",
      'not-paid': 'Not paid.',
      'name-missing': 'No name recorded.',
      'sign-in-not-ready': 'APPROVE_BLOCKED_SIGN_IN',
      'no-free-place': 'No server place is free.',
      returned: 'This customer has left.',
      'no-open-hold': 'The upgrade request is no longer open.',
    }[blocker];
    const r = await start(readiness);
    const browser = await r.ownerBrowser();
    const reply = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe(`/requests/blocked/${blocker}`);
    expect(r.approveCalls).toEqual([]);
    expect(r.mock.store.listRequests('approved')).toEqual([]);
    expect(r.recorded).toEqual([]);
    expect((await browser.request(reply.location ?? '')).body).toContain(reason);
  });

  it('a tenant that is not registered is stopped the same way', async () => {
    const r = await start(null);
    const reply = await r.post(await r.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.location).toBe('/requests/blocked/not-registered');
    expect(r.approveCalls).toEqual([]);
  });

  it('a tenant with nothing in the way is approved and recorded', async () => {
    const r = await start(READY);
    const reply = await r.post(await r.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.location).toBe('/requests');
    expect(r.approveCalls).toHaveLength(1);
    expect(r.recorded).toHaveLength(1);
  });

  it('a request the API already approved is only recorded again, whatever the tenant owes now', async () => {
    let readiness: ApprovalReadiness = READY;
    const r = await start(() => readiness);
    const browser = await r.ownerBrowser();
    await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    readiness = UNPAID;
    const again = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(again.location).toBe('/requests');
    expect(r.recorded).toHaveLength(2);
  });
});

describe('the one click that takes the reference, marks paid and approves', () => {
  const pay = (r: Rig, fields: Record<string, string>) =>
    r
      .ownerBrowser()
      .then((browser) =>
        r.post(browser, '/requests/pay-and-approve', { request_id: requestId(1), ...fields })
      );

  it('marks the tenant paid with the reference, then approves and records', async () => {
    const r = await start(UNPAID);
    const reply = await pay(r, { reference: 'INV-2026-0042' });
    expect(reply.location).toBe('/requests');
    expect(r.paid).toEqual([{ tenantId: TENANT_ONE, reference: 'INV-2026-0042' }]);
    expect(r.approveCalls).toHaveLength(1);
    expect(r.recorded).toHaveLength(1);
  });

  it.each([
    ['empty', ''],
    ['a card number', '4242 4242 4242 4242'],
    ['digits that read as one', '4242424242424242'],
    ['an address', 'a@b.example'],
    ['an IBAN', 'GB82WEST12345698765432'],
  ])('refuses a reference that is %s and changes nothing', async (_why, reference) => {
    const r = await start(UNPAID);
    const reply = await pay(r, { reference });
    expect(reply.location).toBe('/requests/reference-refused');
    expect(r.paid).toEqual([]);
    expect(r.approveCalls).toEqual([]);
  });

  it('marks nothing paid while another rule stands in the way', async () => {
    const r = await start({
      ...UNPAID,
      signIn: 'refused',
      blockers: ['not-paid', 'sign-in-not-ready'],
    });
    const reply = await pay(r, { reference: 'INV-2026-0042' });
    expect(reply.location).toBe('/requests/blocked/sign-in-not-ready');
    expect(r.paid).toEqual([]);
    expect(r.approveCalls).toEqual([]);
  });

  it('marks nothing paid again for a tenant that has paid, and approves', async () => {
    const r = await start(READY);
    const reply = await pay(r, { reference: 'INV-2026-0042' });
    expect(reply.location).toBe('/requests');
    expect(r.paid).toEqual([]);
    expect(r.approveCalls).toHaveLength(1);
  });

  it('marks paid with no estate settings too', async () => {
    rig = await startRig({ registered: [TENANT_ONE], readiness: () => Promise.resolve(UNPAID) });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const reply = await pay(rig, { reference: 'INV-2026-0042' });
    expect(reply.location).toBe('/requests');
    expect(rig.paid).toHaveLength(1);
    expect(rig.approveCalls).toHaveLength(1);
  });
});

describe('the API has the approval and the database holds it back', () => {
  const lands = async (refusal: Error, path: string, text: string): Promise<void> => {
    rig = await startRig({
      estate: ESTATE,
      registered: [TENANT_ONE],
      approveAndPlace: () => Promise.reject(refusal),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe(path);
    const page = (await browser.request(path)).body;
    expect(page).toContain(text);
    // The page never names a setting or a value.
    expect(page).not.toContain(ESTATE.hosts[0]);
    expect(page).not.toContain(ESTATE.mediaBucket);
  };

  it('says the estate is full and that the approval is tried again, with no click', () =>
    lands(
      new NoPlacementCapacityError(),
      '/requests/waiting/no-free-place',
      'Approved. It goes ahead by itself once a server place is free.'
    ));
  it('says the customer has not paid and that the approval is tried again', () =>
    lands(
      new TenantNotPaidError(),
      '/requests/waiting/not-paid',
      'Approved. It goes ahead by itself once they have paid.'
    ));
  it('says the tenant has no name and that the approval is tried again', () =>
    lands(
      new TenantNameMissingError(),
      '/requests/waiting/name-missing',
      'Approved. It goes ahead by itself once a name is recorded.'
    ));
  it('says the sign-in is not in order and that the approval is tried again', () =>
    lands(
      new TenantSignInNotReadyError(),
      '/requests/waiting/sign-in-not-ready',
      'Approved. It goes ahead by itself once they can log in.'
    ));
  it('says a returning customer is refused, and that it is not tried again', () =>
    lands(new TenantReturnRefusedError(), '/requests/return-refused', 'APPROVAL_RETURN_REFUSED'));
});

describe('the reconcile and an approval that is waiting', () => {
  /** Two approvals the API holds and the console's own write lost, TENANT_ONE's first. */
  async function twoLost(): Promise<Rig> {
    rig = await startRig({ recordFails: true, registered: [TENANT_ONE, TENANT_TWO] });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    await rig.post(browser, '/requests/approve', { request_id: requestId(2) });
    return rig;
  }
  const reconcilerOver = (r: Rig, write: (tenantId: string) => Promise<unknown>) =>
    createApprovalReconciler(
      { baseUrl: r.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      async (approval) => {
        await write(approval.tenantId);
        return { inserted: true };
      }
    );

  it.each([
    ['not-paid', () => new TenantNotPaidError()],
    ['name-missing', () => new TenantNameMissingError()],
    ['sign-in-not-ready', () => new TenantSignInNotReadyError()],
    ['no-free-place', () => new NoPlacementCapacityError()],
  ] as const)(
    'counts %s as waiting, never failed, and still writes the approval after it',
    async (step, refusal) => {
      const r = await twoLost();
      const written: string[] = [];
      const reconciler = reconcilerOver(r, (tenantId) => {
        if (tenantId === TENANT_ONE) return Promise.reject(refusal());
        written.push(tenantId);
        return Promise.resolve({});
      });
      expect(await reconciler.run()).toEqual({
        seen: 2,
        recorded: 1,
        failed: 0,
        missing: 0,
        tenants: [TENANT_ONE, TENANT_TWO],
        waiting: { [step]: 1 },
      });
      expect(written).toEqual([TENANT_TWO]);
    }
  );

  it('asks for a waiting approval again at every pass, and records it once it can be', async () => {
    const r = await twoLost();
    let paid = false;
    const asked: string[] = [];
    const reconciler = reconcilerOver(r, (tenantId) => {
      asked.push(tenantId);
      return tenantId === TENANT_ONE && !paid
        ? Promise.reject(new TenantNotPaidError())
        : Promise.resolve({});
    });
    await reconciler.run();
    await reconciler.run();
    expect(asked.filter((id) => id === TENANT_ONE)).toHaveLength(2);
    paid = true;
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 1,
      failed: 0,
      missing: 0,
      tenants: [TENANT_ONE, TENANT_TWO],
    });
    await reconciler.run();
    expect(asked.filter((id) => id === TENANT_ONE)).toHaveLength(3);
  });

  it('shows the owner what is waiting, by reason, and not as unrecorded', async () => {
    const r = await twoLost();
    // The console's own recorder fails every write with a plain error: that is "not recorded".
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain('Approvals not yet recorded, being tried again: 2');
    expect(page).not.toContain('Approved, waiting for');
  });
});

describe('the invoice reference is recorded when the invoice is sent', () => {
  it('says none is recorded for an unpaid customer, and writes the reference the owner gives', async () => {
    const r = await start(UNPAID);
    const page = (await (await r.ownerBrowser()).request('/requests')).body;
    expect(page).toContain('No invoice recorded.');
    expect(page).toContain('action="/requests/invoice-sent"');
    const browser = await r.ownerBrowser();
    const reply = await r.post(browser, '/requests/invoice-sent', {
      request_id: requestId(1),
      reference: 'INV-2026-0042',
    });
    expect(reply.location).toBe('/requests/invoice-recorded');
    expect(r.references).toEqual([{ tenantId: TENANT_ONE, reference: 'INV-2026-0042' }]);
    expect(r.paid).toEqual([]);
    expect(r.approveCalls).toHaveLength(0);
  });
});

describe('two waiting requests show their own names and cannot swap', () => {
  it("each row carries its own customer's names, not the row beside it", async () => {
    const names = new Map([
      [TENANT_ONE, { siteName: 'SWAP_SITE_ONE', publicationName: 'SWAP_PUB_ONE' }],
      [TENANT_TWO, { siteName: 'SWAP_SITE_TWO', publicationName: 'SWAP_PUB_TWO' }],
    ]);
    const swap = await startRig({
      estate: ESTATE,
      registered: [TENANT_ONE, TENANT_TWO],
      readiness: () => Promise.resolve(READY),
      namesOf: (ids) =>
        Promise.resolve(
          new Map(ids.flatMap((id) => (names.has(id) ? [[id, names.get(id)!] as const] : [])))
        ),
    });
    rig = swap;
    swap.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    swap.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const page = (await (await swap.ownerBrowser()).request('/requests')).body;
    const rowOf = (n: number) => page.split('<tr>').find((row) => row.includes(requestId(n))) ?? '';
    const one = rowOf(1);
    const two = rowOf(2);
    expect(one).toContain('SWAP_SITE_ONE');
    expect(one).toContain('SWAP_PUB_ONE');
    expect(one).not.toContain('SWAP_SITE_TWO');
    expect(two).toContain('SWAP_SITE_TWO');
    expect(two).not.toContain('SWAP_SITE_ONE');
    // The tenant id sits beside the names, so each row names its own customer.
    expect(one).toContain(TENANT_ONE);
    expect(one).not.toContain(TENANT_TWO);
    expect(two).toContain(TENANT_TWO);
    expect(two).not.toContain(TENANT_ONE);
  });
});
