import { describe, expect, it } from 'vitest';
import type { SignedApproval } from '../../src/service/approvalSignature.js';
import { ProvisioningStore, type ApprovalSigning } from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADDRESS = 'signup-address@example.test';
const NOW = new Date('2026-12-20T11:00:00Z');

function storeWith(signing: ApprovalSigning | undefined): ProvisioningStore {
  const store = new ProvisioningStore({
    newId: () => crypto.randomUUID(),
    now: () => NOW,
    approvalSigning: signing,
  });
  store.seedDemoTenant(TENANT, 'LIVE');
  return store;
}

function pendingRequest(store: ProvisioningStore): string {
  const outcome = store.createRequest(TENANT, 'essentials', CONSENT);
  if (outcome.kind !== 'recorded') throw new Error('not recorded');
  return outcome.request.request_id;
}

describe('approve with the portal signature', () => {
  it('signs nothing and approves as before when the switch is off', () => {
    const store = storeWith(undefined);
    const requestId = pendingRequest(store);
    const outcome = store.approve(requestId, ADDRESS);
    expect(outcome.kind).toBe('approved');
    if (outcome.kind !== 'approved') return;
    expect(store.approvalSignatureOf(outcome.request.approval?.approval_id ?? '')).toBeUndefined();
  });

  it('signs the five fields with the request, the approval, the demo, the slug and the expiry', () => {
    const seen: SignedApproval[] = [];
    const store = storeWith({
      slugOf: () => 'demo-3',
      sign: (fields) => {
        seen.push(fields);
        return 'SIG';
      },
    });
    const requestId = pendingRequest(store);
    const outcome = store.approve(requestId, ADDRESS);
    if (outcome.kind !== 'approved' || outcome.request.approval === null) throw new Error('approve');
    expect(seen).toEqual([
      {
        approval_id: outcome.request.approval.approval_id,
        demo_id: outcome.request.demo_id,
        expires_at: '2026-12-21T11:00:00.000Z',
        promotion_id: requestId,
        slug: 'demo-3',
      },
    ]);
    expect(store.approvalSignatureOf(outcome.request.approval.approval_id)).toBe('SIG');
  });

  it('is not recorded at all when the signature cannot be made', () => {
    const store = storeWith({
      slugOf: () => 'demo-3',
      sign: () => {
        throw new Error('approval signing failed');
      },
    });
    const requestId = pendingRequest(store);
    expect(store.approve(requestId, ADDRESS)).toEqual({ kind: 'signing-failed' });
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
    expect(store.getTenant(TENANT)).toMatchObject({ tier: 'demo' });
  });

  it('is refused when the demo has no slug to sign', () => {
    const store = storeWith({ slugOf: () => undefined, sign: () => 'SIG' });
    const requestId = pendingRequest(store);
    expect(store.approve(requestId, ADDRESS)).toEqual({ kind: 'signing-failed' });
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
  });
});
