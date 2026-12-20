import { describe, expect, it } from 'vitest';
import { ProvisioningStore } from '../../src/service/store.js';
import { CONSENT as CONSENT_RECORD } from './consentRecord.js';
import {
  ImportRefusal,
  buildApprovalDocument,
  promotionRecordOf,
  type StoredPromotionRequest,
} from '../../src/promotionImport.js';

const NOW = new Date('2026-12-20T10:00:00Z');
const CONSENT = {
  id: '11111111-2222-4333-8444-555555555555',
  recorded_at: '2026-12-20T09:00:00Z',
  wording_version: 'essentials-upgrade-v1',
};

function storeWithApprovedRequest(): {
  store: ProvisioningStore;
  requestId: string;
  tenantId: string;
} {
  let n = 0;
  const store = new ProvisioningStore({
    now: () => NOW,
    newId: () => `00000000-0000-4000-8000-00000000000${n++}`,
    newTicketId: () => `ticket-${n++}`,
  });
  const tenantId = 'tenant-1';
  store.seedDemoTenant(tenantId, 'LIVE');
  const created = store.createRequest(tenantId, 'essentials', CONSENT_RECORD);
  if (created.kind !== 'recorded') throw new Error('no request');
  const approved = store.approve(created.request.request_id, 'owner@example.test');
  if (approved.kind !== 'approved') throw new Error('not approved');
  return { store, requestId: created.request.request_id, tenantId };
}

describe('the controller promotion record (PROMOTED)', () => {
  it('a pending request is refused and nothing is recorded', () => {
    let n = 0;
    const store = new ProvisioningStore({
      now: () => NOW,
      newId: () => `00000000-0000-4000-8000-00000000000${n++}`,
    });
    store.seedDemoTenant('t', 'LIVE');
    const created = store.createRequest('t', 'essentials');
    if (created.kind !== 'recorded') throw new Error('no request');
    expect(store.markPromoted(created.request.request_id)).toEqual({ kind: 'not-approved' });
    expect(store.isPromoted(created.request.request_id)).toBe(false);
  });

  it('an unknown request is refused', () => {
    const { store } = storeWithApprovedRequest();
    expect(store.markPromoted('no-such-request')).toEqual({ kind: 'no-request' });
  });

  it('an approved request becomes PROMOTED once, and a repeat changes nothing', () => {
    const { store, requestId } = storeWithApprovedRequest();
    const before = JSON.stringify(store.snapshot());
    expect(store.markPromoted(requestId)).toEqual({ kind: 'promoted' });
    const afterFirst = JSON.stringify(store.snapshot());
    expect(store.markPromoted(requestId)).toEqual({ kind: 'already-promoted' });
    expect(JSON.stringify(store.snapshot())).toBe(afterFirst);
    expect(afterFirst).not.toBe(before);
    expect(store.isPromoted(requestId)).toBe(true);
  });

  it('PROMOTED survives a write and a restore, so a restarted controller does not mark it again', () => {
    const { store, requestId } = storeWithApprovedRequest();
    store.markPromoted(requestId);
    const restored = new ProvisioningStore({ now: () => NOW });
    restored.restore(JSON.parse(JSON.stringify(store.snapshot())));
    expect(restored.isPromoted(requestId)).toBe(true);
    expect(restored.markPromoted(requestId)).toEqual({ kind: 'already-promoted' });
  });

  it('a state with no promoted list reads as none promoted', () => {
    const { store, requestId } = storeWithApprovedRequest();
    const state = store.snapshot();
    const restored = new ProvisioningStore({ now: () => NOW });
    restored.restore({ ...state, promoted: undefined });
    expect(restored.isPromoted(requestId)).toBe(false);
  });
});

describe('the approval document is read from the stored request', () => {
  const stored = (consent: StoredPromotionRequest['consent']): StoredPromotionRequest => ({
    request_id: 'promo-0001',
    tenant_id: 't-1',
    demo_id: 'demo-uuid-1',
    state: 'approved',
    approval: { approval_id: 'ap-1', approved_at: '2026-12-20T09:30:00Z' },
    ...(consent !== undefined && { consent }),
  });
  const input = {
    demoSlot: 'demo-3',
    attemptId: '123e4567-e89b-42d3-a456-426614174000',
    recipient: `age1${'q'.repeat(58)}`,
    now: NOW,
  };

  it('a request with consent reads into an approval document', () => {
    const doc = buildApprovalDocument(promotionRecordOf(stored(CONSENT)), input);
    expect(doc.consent_record_id).toBe(CONSENT.id);
    expect(doc.consent_recorded_at).toBe(CONSENT.recorded_at);
    expect(doc.promotion_id).toBe('promo-0001');
  });

  it('a request with no consent field is refused by name', () => {
    expect(() => promotionRecordOf(stored(undefined))).toThrow(ImportRefusal);
    expect(() => promotionRecordOf(stored(undefined))).toThrow(/consent-missing \(consent\)/);
  });

  it('a request whose consent is null is refused by name', () => {
    expect(() => promotionRecordOf(stored(null))).toThrow(/consent-missing/);
  });
});
