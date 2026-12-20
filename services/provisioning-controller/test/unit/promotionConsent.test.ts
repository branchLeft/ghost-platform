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
        .requests.map(({ consent: _drop, ...rest }) => rest as unknown as StoreState['requests'][number]),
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
