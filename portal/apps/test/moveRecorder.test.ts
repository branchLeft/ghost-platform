import { afterEach, describe, expect, it } from 'vitest';
import type { PromotionRequest } from 'ghost-platform-provisioning-controller/provisioning-api';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { moveOf, type ApprovedMove } from '../src/console/moveRecord.js';
import { approvalRecorder } from '../src/console/requestsScreen.js';
import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { OWNER_CREDENTIAL, requestId, startRig, TENANT_ONE, type Rig } from './ownerRequestsRig.js';

// The move an approval starts, as the console hands it to the database with the approval. That the
// two are one transaction is tested against Postgres in the portal data package.

const APPROVAL = {
  approval_id: '11111111-1111-4111-8111-111111111111',
  tenant_id: '33333333-3333-4333-8333-333333333333',
  approved_at: '2026-12-20T10:00:00.789Z',
  scopes: ['setup', 'web-address', 'first-deploy'],
} satisfies PromotionRequest['approval'];
const REQUEST: PromotionRequest = {
  request_id: '22222222-2222-4222-8222-222222222222',
  tenant_id: APPROVAL.tenant_id,
  demo_id: '44444444-4444-4444-8444-444444444444',
  tier: 'essentials',
  state: 'approved',
  requested_at: '2026-12-20T09:00:00.123Z',
  approval: APPROVAL,
  consent: {
    id: '55555555-5555-4555-8555-555555555555',
    recorded_at: '2026-12-20T09:00:00.123Z',
    wording_version: 'v1',
  },
  repeat_consents: [],
  earlier_approvals: [],
  failure: null,
  earlier_failures: [],
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

describe('the move of an approved request', () => {
  it('names the demo, the consent and the approval window, and carries no signature', () => {
    expect(moveOf(REQUEST, APPROVAL)).toEqual({
      approvalId: APPROVAL.approval_id,
      requestId: REQUEST.request_id,
      tenantId: APPROVAL.tenant_id,
      demoId: REQUEST.demo_id,
      consentId: REQUEST.consent?.id,
      consentRecordedAt: new Date('2026-12-20T09:00:00.123Z'),
      consentWordingVersion: 'v1',
      approvedAt: new Date('2026-12-20T10:00:00.789Z'),
      expiresAt: new Date('2026-12-21T10:00:00.789Z'),
      signature: null,
    });
  });

  it('is none for a request that holds no consent', () => {
    expect(moveOf({ ...REQUEST, consent: null }, APPROVAL)).toBeUndefined();
  });
});

describe('the move goes to the database with its approval', () => {
  it('from the Approve click, naming the request and its demo', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    await rig.post(await rig.ownerBrowser(), '/requests/approve', { request_id: requestId(1) });
    const [request] = rig.mock.store.listRequests('approved');
    expect(rig.recorded).toHaveLength(1);
    expect(rig.moves).toMatchObject([
      {
        requestId: requestId(1),
        demoId: request?.demo_id,
        approvalId: rig.recorded[0]?.approvalId,
      },
    ]);
  });

  it('from the reconcile, so a lost write brings the move back with the approval, and a departure has none', async () => {
    rig = await startRig({ recordFails: true });
    const asked = rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    if (asked.kind !== 'recorded') throw new Error('the mock refused the request');
    rig.mock.store.approve(asked.request.request_id, 'someone@example.test');
    rig.mock.store.approveDeparture(TENANT_ONE);
    const written: [readonly string[], ApprovedMove | undefined][] = [];
    const record = approvalRecorder(
      {
        approveAndPlace: async (approval, _estate, move) => {
          written.push([approval.scopes, move]);
          return { inserted: true };
        },
      },
      undefined
    );
    await createApprovalReconciler(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      record
    ).run();
    expect(written).toEqual([
      [
        ['setup', 'web-address', 'first-deploy'],
        expect.objectContaining({ requestId: asked.request.request_id }),
      ],
      [['departure'], undefined],
    ]);
  });
});
