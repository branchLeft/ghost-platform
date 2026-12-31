import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OWNER_ORG } from './idp.js';
import {
  OWNER_CREDENTIAL,
  READY,
  requestId,
  signupAddressFor,
  startRig,
  TENANT_ONE,
  TENANT_TWO,
  type Rig,
} from './ownerRequestsRig.js';
import { createRequestsScreen } from '../src/console/requestsScreen.js';
import { clearMutants, importSabotaged, REQUESTS } from './sourceSabotage.js';

interface RequestsModule {
  readonly createRequestsScreen: typeof createRequestsScreen;
}

let rig: Rig | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** The demo the first pending request was raised from. */
function demoOf(r: Rig): string {
  const [first] = r.mock.store.listRequests('pending');
  if (first === undefined) throw new Error('no pending request');
  return first.demo_id;
}

describe('Approve sends the verified sign-up address with the call', () => {
  it('the API receives the address of the demo the request came from, and the owner presses once', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const demo = demoOf(rig);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests');
    expect(rig.approveAddresses).toEqual([signupAddressFor(demo)]);
    expect(rig.mock.store.listRequests('approved')).toHaveLength(1);
  });

  it('each request carries its own demo address, never another request’s', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const [one, two] = rig.mock.store.listRequests('pending');
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(2) });
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(rig.approveAddresses).toEqual([
      signupAddressFor(two?.demo_id ?? ''),
      signupAddressFor(one?.demo_id ?? ''),
    ]);
  });

  it('a replayed Approve for an approved request still answers the same page and sends no address', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    const replay = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(replay.status).toBe(303);
    expect(rig.approveAddresses).toHaveLength(2);
    expect(rig.approveAddresses[1]).toBeUndefined();
    expect(rig.mock.store.listRequests('approved')).toHaveLength(1);
  });

  it('a request whose demo has no address on record is not approved, and the log names no address', async () => {
    rig = undefined;
    const probe = await startRig();
    probe.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const demo = demoOf(probe);
    await probe.close();

    rig = await startRig({ demosWithoutRequest: [demo] });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    // The owner is sent to a page that says why, with a link back: not a bare FAILED.
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/signup-address-missing');
    const page = await browser.request(reply.location ?? '');
    expect(page.status).toBe(200);
    expect(page.body).toContain('This sign-up cannot be approved yet.');
    expect(page.body).toContain(
      'The sign-up has no address on record. Nothing was approved, and nothing was sent.'
    );
    expect(page.body).toContain('href="/requests"');
    expect(rig.approveCalls).toEqual([]);
    expect(rig.mock.store.listRequests('approved')).toEqual([]);
    expect(rig.errors.join('\n')).not.toContain('@');
  });

  it('an unpaid sign-up with no address on record is refused before any payment is marked', async () => {
    rig = undefined;
    const probe = await startRig();
    probe.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const demo = demoOf(probe);
    await probe.close();

    rig = await startRig({
      demosWithoutRequest: [demo],
      readiness: () =>
        Promise.resolve({
          ...READY,
          payment: 'unpaid' as const,
          blockers: ['not-paid' as const],
        }),
    });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/pay-and-approve', {
      request_id: requestId(1),
      reference: 'INV-2026-0099',
    });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/signup-address-missing');
    expect(rig.paid).toEqual([]);
    expect(rig.approveCalls).toEqual([]);
    expect(rig.mock.store.listRequests('approved')).toEqual([]);
  });

  it('a blocked sign-up with no address on record goes to its blocked page, not an error, and no payment is marked', async () => {
    rig = undefined;
    const probe = await startRig();
    probe.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const demo = demoOf(probe);
    await probe.close();

    rig = await startRig({
      demosWithoutRequest: [demo],
      readiness: () =>
        Promise.resolve({
          ...READY,
          payment: 'unpaid' as const,
          blockers: ['no-trial' as const, 'not-paid' as const],
        }),
    });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', {
      request_id: requestId(1),
      reference: 'INV-2026-0100',
    });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/blocked/no-trial');
    expect(rig.paid).toEqual([]);
    expect(rig.approveCalls).toEqual([]);
    expect(rig.mock.store.listRequests('approved')).toEqual([]);
  });

  it('a professional enquiry is still refused by the API, with no address read', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_TWO, 'professional-enquiry');
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests/not-approvable');
    expect(rig.approveAddresses).toEqual([undefined]);
  });

  it('RED: a console that omits the field sends none, GREEN: the real one sends it', async () => {
    // The service refuses an Essentials approval with no address, so the console that omits it is
    // refused as well as seen sending none.
    const run = async (
      make: typeof createRequestsScreen
    ): Promise<{ seen: (string | undefined)[]; refused: boolean }> => {
      rig = await startRig();
      rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
      const screen = make(
        { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
        OWNER_ORG,
        (demoId) => Promise.resolve(signupAddressFor(demoId))
      );
      const action = screen.actions['/requests/approve'];
      let refused = false;
      try {
        await action?.(
          true,
          { subject: 'user-1', orgId: OWNER_ORG },
          new URLSearchParams({ request_id: requestId(1) })
        );
      } catch {
        refused = true;
      }
      const seen = [...rig.approveAddresses];
      await rig.close();
      rig = undefined;
      return { seen, refused };
    };
    const broken = await importSabotaged<RequestsModule>(
      'requests-omit-address',
      '...(body === undefined ? {} : { body }),',
      '',
      REQUESTS
    );
    expect(await run(broken.createRequestsScreen)).toEqual({ seen: [undefined], refused: true });

    const green = await run(createRequestsScreen);
    expect(green.refused).toBe(false);
    expect(green.seen).toHaveLength(1);
    expect(green.seen[0]).toMatch(/^signup-.+@example\.test$/);
  });
});
