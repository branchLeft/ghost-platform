import { describe, expect, it } from 'vitest';
import type { SignedApproval } from '../../src/service/approvalSignature.js';
import {
  ProvisioningStore,
  type ApprovalSigning,
  type StoreState,
} from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADDRESS = 'signup-address@example.test';
const NOW = new Date('2026-12-20T11:00:00Z');
const DEMO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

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
    const outcome = store.approve(requestId, ADDRESS, 'demo-3', DEMO);
    expect(outcome.kind).toBe('approved');
    if (outcome.kind !== 'approved') return;
    expect(store.approvalSignatureOf(outcome.request.approval?.approval_id ?? '')).toBeUndefined();
  });

  it('signs the six fields with the request, the approval, its time, the demo, the slug and the expiry', () => {
    const seen: SignedApproval[] = [];
    const store = storeWith({
      sign: (fields) => {
        seen.push(fields);
        return 'SIG';
      },
    });
    const requestId = pendingRequest(store);
    const outcome = store.approve(requestId, ADDRESS, 'demo-3', DEMO);
    if (outcome.kind !== 'approved' || outcome.request.approval === null)
      throw new Error('approve');
    expect(seen).toEqual([
      {
        approval_id: outcome.request.approval.approval_id,
        approved_at: '2026-12-20T11:00:00Z',
        demo_id: DEMO,
        expires_at: '2026-12-21T11:00:00Z',
        promotion_id: requestId,
        slug: 'demo-3',
      },
    ]);
    expect(store.approvalSignatureOf(outcome.request.approval.approval_id)).toBe('SIG');
  });

  it('writes every signed time as whole seconds in UTC, with no milliseconds', () => {
    const seen: SignedApproval[] = [];
    const store = storeWith({
      sign: (fields) => {
        seen.push(fields);
        return 'SIG';
      },
    });
    store.approve(pendingRequest(store), ADDRESS, 'demo-3', DEMO);
    for (const fields of seen) {
      expect(fields.approved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(fields.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
  });

  it('is not recorded at all when the signature cannot be made', () => {
    const store = storeWith({
      sign: () => {
        throw new Error('approval signing failed');
      },
    });
    const requestId = pendingRequest(store);
    expect(store.approve(requestId, ADDRESS, 'demo-3', DEMO)).toEqual({ kind: 'signing-failed' });
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
    expect(store.getTenant(TENANT)).toMatchObject({ tier: 'demo' });
  });

  it('signs the demo id it is given, and refuses by name when it is missing or not a UUID', () => {
    const seen: SignedApproval[] = [];
    const store = storeWith({
      sign: (fields) => {
        seen.push(fields);
        return 'SIG';
      },
    });
    const requestId = pendingRequest(store);
    expect(store.approve(requestId, ADDRESS, 'demo-3')).toEqual({ kind: 'demo-id-unavailable' });
    expect(store.approve(requestId, ADDRESS, 'demo-3', 'not-a-uuid')).toEqual({
      kind: 'demo-id-unavailable',
    });
    expect(seen).toEqual([]);
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
  });

  it('is refused by name, and nothing is recorded, when the tenant has no site name', () => {
    const store = storeWith({ sign: () => 'SIG' });
    const requestId = pendingRequest(store);
    expect(store.approve(requestId, ADDRESS)).toEqual({ kind: 'slug-unavailable' });
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
  });

  it('is refused by name when the site name is not a valid slug, and nothing is signed', () => {
    const seen: SignedApproval[] = [];
    const store = storeWith({
      sign: (fields) => {
        seen.push(fields);
        return 'SIG';
      },
    });
    const requestId = pendingRequest(store);
    for (const bad of ['Demo 3', 'x', 'ends-with-', '-starts', 'a'.repeat(27)]) {
      expect(store.approve(requestId, ADDRESS, bad)).toEqual({ kind: 'slug-unavailable' });
    }
    expect(seen).toEqual([]);
    expect(store.getRequest(requestId)).toMatchObject({ state: 'pending', approval: null });
  });
});

describe('the signature across a restart', () => {
  const signing = (sig: string): ApprovalSigning => ({ sign: () => sig });

  it('is read again after a restart, from the state written with the approval', () => {
    const store = storeWith(signing('SIG-1'));
    const requestId = pendingRequest(store);
    const outcome = store.approve(requestId, ADDRESS, 'demo-3', DEMO);
    if (outcome.kind !== 'approved' || outcome.request.approval === null)
      throw new Error('approve');
    const written = JSON.parse(JSON.stringify(store.snapshot())) as StoreState;

    const restarted = new ProvisioningStore({ now: () => NOW });
    restarted.restore(written);
    expect(restarted.liveApprovalSignature(requestId)).toBe('SIG-1');
    expect(restarted.approvalSignatureOf(outcome.request.approval.approval_id)).toBe('SIG-1');
  });

  it('is replaced by a fresh approval, and the old one stays on record as dead', () => {
    let next = 0;
    const store = storeWith({ sign: () => `SIG-${++next}` });
    const requestId = pendingRequest(store);
    const first = store.approve(requestId, ADDRESS, 'demo-3', DEMO);
    if (first.kind !== 'approved' || first.request.approval === null) throw new Error('first');
    const firstId = first.request.approval.approval_id;

    store.markFailed(requestId, 'first-deploy', 'stopped');
    expect(store.liveApprovalSignature(requestId)).toBeUndefined();
    const again = pendingRequest(store);
    expect(again).toBe(requestId);
    const second = store.approve(requestId, ADDRESS, 'demo-3', DEMO);
    if (second.kind !== 'approved' || second.request.approval === null) throw new Error('second');

    const restarted = new ProvisioningStore({ now: () => NOW });
    restarted.restore(JSON.parse(JSON.stringify(store.snapshot())) as StoreState);
    expect(restarted.liveApprovalSignature(requestId)).toBe('SIG-2');
    expect(restarted.approvalSignatureOf(firstId)).toBe('SIG-1');
    const written = restarted.snapshot().approval_signatures ?? [];
    expect(written.find((r) => r.approval_id === firstId)?.live).toBe(false);
    expect(written.find((r) => r.approval_id === second.request.approval?.approval_id)?.live).toBe(
      true
    );
  });

  it('is none for a state written before signing existed', () => {
    const store = storeWith(undefined);
    pendingRequest(store);
    const old = { ...store.snapshot(), approval_signatures: undefined } as StoreState;
    const restarted = new ProvisioningStore({ now: () => NOW });
    restarted.restore(old);
    expect(restarted.snapshot().approval_signatures).toEqual([]);
  });
});
