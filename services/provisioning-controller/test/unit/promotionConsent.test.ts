import { describe, expect, it } from 'vitest';
import { ProvisioningStore, type StoreState } from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADDRESS = 'signup-address@example.test';

function demoStore(): ProvisioningStore {
  const store = new ProvisioningStore({ newId: () => crypto.randomUUID() });
  store.seedDemoTenant(TENANT, 'LIVE');
  return store;
}

describe('the consent on a promotion request', () => {
  it('is stored with the request and returned with it, as the portal recorded it', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
    expect(outcome.kind === 'recorded' && outcome.request.consent).toEqual(CONSENT);
    expect(store.listRequests('pending')[0]?.consent).toEqual(CONSENT);
  });

  it('is null when none was given, and a request with no consent is not approved', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials');
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    expect(outcome.request.consent).toBeNull();
    expect(store.approve(outcome.request.request_id, ADDRESS)).toEqual({ kind: 'consent-missing' });
  });

  it('refuses the approval with nothing recorded: the request stays pending and the tenant stays a demo', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials');
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    store.approve(outcome.request.request_id, ADDRESS);
    expect(store.getRequest(outcome.request.request_id)).toMatchObject({
      state: 'pending',
      approval: null,
    });
    expect(store.getTenant(TENANT)).toMatchObject({ tier: 'demo' });
  });

  it('approves a request that has its consent, and the approval keeps the consent', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    const approved = store.approve(outcome.request.request_id, ADDRESS);
    expect(approved).toMatchObject({ kind: 'approved', request: { consent: CONSENT } });
  });

  it('refuses a request stored before consent was recorded, and does not read it as consented', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    // An old state file: the request has no `consent` field at all.
    const old: StoreState = {
      ...store.snapshot(),
      requests: store
        .snapshot()
        .requests.map(
          ({ consent: _drop, ...rest }) => rest as unknown as StoreState['requests'][number]
        ),
    };
    const restored = new ProvisioningStore();
    restored.restore(old);
    expect(restored.getRequest(outcome.request.request_id)?.consent).toBeNull();
    expect(restored.approve(outcome.request.request_id, ADDRESS)).toEqual({
      kind: 'consent-missing',
    });
  });

  it('leaves a professional enquiry with no consent alone: it is never approved either way', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'professional-enquiry');
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    expect(outcome.request.consent).toBeNull();
    expect(store.approve(outcome.request.request_id, ADDRESS)).toEqual({ kind: 'not-approvable' });
  });
});

describe('asking again for a request still pending', () => {
  it('records the consent on a pending request made before consent was recorded', () => {
    const store = demoStore();
    const first = store.createRequest(TENANT, 'essentials');
    if (first.kind !== 'recorded') throw new Error('not recorded');
    const again = store.createRequest(TENANT, 'essentials', CONSENT);
    expect(again).toMatchObject({
      kind: 'recorded',
      request: { request_id: first.request.request_id, consent: CONSENT },
    });
    expect(store.approve(first.request.request_id, ADDRESS)).toMatchObject({ kind: 'approved' });
  });

  it('never replaces an earlier consent: a repeat with a later one keeps both on record', () => {
    const store = demoStore();
    const first = store.createRequest(TENANT, 'essentials', CONSENT);
    if (first.kind !== 'recorded') throw new Error('not recorded');
    const later = {
      ...CONSENT,
      id: '00000000-0000-4000-8000-0000000000c2',
      recorded_at: '2026-02-01T00:00:00.000Z',
    };
    const again = store.createRequest(TENANT, 'essentials', later);
    expect(again).toMatchObject({
      kind: 'recorded',
      request: { consent: CONSENT, repeat_consents: [later] },
    });
    const held = store.getRequest(first.request.request_id);
    expect(held?.consent).toEqual(CONSENT);
    expect(held?.repeat_consents).toEqual([later]);
  });

  it('a repeat with no box ticked changes nothing', () => {
    const store = demoStore();
    const first = store.createRequest(TENANT, 'essentials');
    if (first.kind !== 'recorded') throw new Error('not recorded');
    store.createRequest(TENANT, 'essentials');
    expect(store.getRequest(first.request.request_id)).toMatchObject({
      consent: null,
      repeat_consents: [],
    });
  });

  it('keeps at most 50 repeats: one more is refused and kept nowhere, and another tenant still asks', () => {
    const store = demoStore();
    const OTHER = '22222222-2222-4222-8222-222222222222';
    store.seedDemoTenant(OTHER, 'LIVE');
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
    if (outcome.kind !== 'recorded') throw new Error('not recorded');
    const id = outcome.request.request_id;
    for (let i = 0; i < 50; i++) {
      expect(store.createRequest(TENANT, 'essentials', CONSENT).kind).toBe('recorded');
    }
    expect(store.createRequest(TENANT, 'essentials', CONSENT)).toEqual({ kind: 'consent-limit' });
    const held = store.getRequest(id);
    expect(held?.repeat_consents).toHaveLength(50);
    expect(held?.consent).toEqual(CONSENT);
    expect(store.createRequest(OTHER, 'essentials', CONSENT).kind).toBe('recorded');
  });
});
