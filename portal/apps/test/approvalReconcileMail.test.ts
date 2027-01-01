import { afterEach, describe, expect, it } from 'vitest';
import {
  createApprovalReconciler,
  type ApprovalMailing,
} from '../src/console/approvalReconcile.js';
import type { RecordApproval } from '../src/console/requestsScreen.js';
import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import {
  OWNER_CREDENTIAL,
  requestId,
  signupAddressFor,
  startRig,
  TENANT_TWO,
  type Rig,
} from './ownerRequestsRig.js';

// The approval mail on the reconcile path. An Essentials approval the API holds, whose database
// write was lost, is written by the reconcile pass that heals it, and that pass mails the customer.
// A later pass, or a restarted process that has forgotten what it wrote, mails nothing more: the
// database reports whether a call added the row. The database is modelled here as a set of
// approval ids, with the same "inserted" answer the owner role's write gives.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

// Lets the unawaited mail send settle before the test looks at what was sent.
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('an approval the reconcile writes is mailed once', () => {
  it('mails the customer when the pass heals a lost write, and not again after a restart', async () => {
    rig = await startRig();
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const [pending] = rig.mock.store.listRequests('pending');
    const demo = pending?.demo_id ?? '';
    rig.mock.store.approve(requestId(1), signupAddressFor(demo));

    const rows = new Set<string>();
    let up = false;
    const record: RecordApproval = async (approval) => {
      if (!up) throw new Error('the connection was lost');
      const inserted = !rows.has(approval.approvalId);
      rows.add(approval.approvalId);
      return { inserted };
    };
    const sent: string[] = [];
    const mailing: ApprovalMailing = {
      send: async (to) => {
        sent.push(to);
      },
      addressOf: async (demoId) => signupAddressFor(demoId),
    };
    const provisioning = { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL };

    const lost = await createApprovalReconciler(
      provisioning,
      record,
      () => undefined,
      mailing
    ).run();
    await settle();
    expect(lost.failed).toBe(1);
    expect(sent).toEqual([]);

    up = true;
    const healed = await createApprovalReconciler(
      provisioning,
      record,
      () => undefined,
      mailing
    ).run();
    await settle();
    expect(healed.recorded).toBe(1);
    expect(sent).toEqual([signupAddressFor(demo)]);

    // A restarted process has no memory of what it wrote; the row is there, so nothing is mailed.
    const restarted = await createApprovalReconciler(
      provisioning,
      record,
      () => undefined,
      mailing
    ).run();
    await settle();
    expect(restarted.recorded).toBe(1);
    expect(sent).toHaveLength(1);
  });
});
