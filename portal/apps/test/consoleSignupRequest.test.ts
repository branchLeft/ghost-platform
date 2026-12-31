import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalReadiness } from 'ghost-platform-portal-data/owner';
import { NO_TRIAL_DEMO_ID } from '../src/console/requestsScreen.js';
import {
  READY,
  requestId,
  signupAddressFor,
  startRig,
  TENANT_ONE,
  type Rig,
} from './ownerRequestsRig.js';

// The owner's queue and one Approve for a sign-up with no trial: the request the provisioning API
// makes for it, what the database is asked about it, and what one click records.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const asked: (string | undefined)[] = [];

async function start(readiness: ApprovalReadiness): Promise<Rig> {
  asked.length = 0;
  rig = await startRig({
    estate: {
      hosts: ['app-t1'],
      perHostLimit: 1,
      mediaBucket: 'media-bucket-1',
      imageDigest: `sha256:${'f'.repeat(64)}`,
      mediaMode: 'gateway',
    },
    registered: [TENANT_ONE],
    readiness: (_tenantId, demoId) => {
      asked.push(demoId);
      return Promise.resolve(readiness);
    },
  });
  rig.mock.store.seedKnownTenant(TENANT_ONE, null, false);
  return rig;
}
const queue = async (r: Rig): Promise<string> =>
  (await (await r.ownerBrowser()).request('/requests')).body;

describe('a sign-up with no trial in the owner console', () => {
  it('is listed, is held to no trial, and one Approve records it with its own address', async () => {
    const r = await start(READY);
    expect(await queue(r)).toContain(requestId(1));
    await r.post(await r.ownerBrowser(), '/requests/approve', { request_id: requestId(1) });
    expect(r.approveAddresses).toEqual([signupAddressFor(TENANT_ONE)]);
    expect(r.recorded).toMatchObject([{ tenantId: TENANT_ONE }]);
    // No trial, so no move to export; and the database was never asked about the nil demo.
    expect(r.moves).toEqual([]);
    expect(asked).not.toContain(NO_TRIAL_DEMO_ID);
  });

  it('is listed while unpaid, with the one click that marks it paid and approves', async () => {
    const r = await start({ ...READY, payment: 'unpaid', blockers: ['not-paid'] });
    expect(await queue(r)).toContain('Mark paid and approve');
  });

  it('is not listed for a tenant the rules refuse for having no trial', async () => {
    const r = await start({ ...READY, blockers: ['no-trial'] });
    const page = await queue(r);
    expect(page).not.toContain(requestId(1));
    expect(page).toContain('Nothing is waiting.');
  });
});
