import { describe, expect, it } from 'vitest';
import { ProvisioningStore } from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CHOICES = { period: 'yearly', mail: 'sweego' } as const;

function demoStore(): ProvisioningStore {
  const store = new ProvisioningStore({ newId: () => crypto.randomUUID() });
  store.seedDemoTenant(TENANT, 'LIVE');
  return store;
}

describe('the period and mail choice on a promotion request', () => {
  it('is stored with the request, in the same record as the consent', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT, CHOICES);
    expect(outcome.kind === 'recorded' && outcome.request.period).toBe('yearly');
    expect(outcome.kind === 'recorded' && outcome.request.mail).toBe('sweego');
    expect(outcome.kind === 'recorded' && outcome.request.consent).toEqual(CONSENT);
  });

  it('is absent when none was given, as for a request made before it was asked', () => {
    const store = demoStore();
    const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
    expect(outcome.kind === 'recorded' && outcome.request.period).toBeUndefined();
    expect(outcome.kind === 'recorded' && outcome.request.mail).toBeUndefined();
  });
});
