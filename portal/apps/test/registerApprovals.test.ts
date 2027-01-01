import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createFixture, rejection, type Fixture, seedApproval } from '../../data/test/helpers.js';
import {
  DbApprovalLedger,
  PortalDbReader,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { parseRegisterEntry, registerEntry } from '../src/register/registerEntry.js';
import { requestId, startRig, TENANT_THREE, type Rig } from './ownerRequestsRig.js';

// Why the console shows APPROVALS_NOT_RECORDED for a tenant the register file holds and the
// portal's register does not, proven against the real owner role and the real tables. The claim:
// the approval's foreign key names the register row, so with no row the write is refused; with the
// row, the same approval is written and the notice clears. The tenant here is the fixture's own
// third id, which the provisioning mock approves for and the fixture's register does not hold.

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
});

const ENTRY = parseRegisterEntry(
  JSON.stringify({
    tenantId: TENANT_THREE,
    name: 'demo-tenant',
    kind: 'REAL',
    identityOrgId: 'none:demo-tenant',
    ring: 'slot-0',
    host: 'app-t1',
    slot: 0,
  })
);

const recorded = async () => owner.approvalsOf(TENANT_THREE);

/** The owner approves a request for the tenant; returns the console's reply status. */
async function approve(): Promise<{ status: number; open: () => Promise<string> }> {
  rig = await startRig({
    registered: [],
    recordApproval: (approval) => seedApproval(owner, approval),
  });
  rig.mock.store.createRequest(TENANT_THREE, 'essentials', ESSENTIALS_CONSENT);
  const browser = await rig.ownerBrowser();
  const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
  return { status: reply.status, open: async () => (await browser.request('/requests')).body };
}

describe('the approval of a tenant with no register row', () => {
  it('is refused by the approval table foreign key, and by nothing else', async () => {
    const refused = await rejection(
      seedApproval(owner, {
        approvalId: requestId(7),
        tenantId: TENANT_THREE,
        approvedAt: new Date('2026-12-04T10:00:00Z'),
        scopes: ['setup', 'web-address', 'first-deploy'],
      })
    );
    // The approval table's foreign key refuses it; the owner entry point names that refusal.
    // The seeding helper runs the data source directly, so its error is a copy of the owner
    // package's class and is matched by name, as main's refusal type is named.
    expect(refused).toMatchObject({ name: 'TenantNotRegisteredError' });
    expect(await recorded()).toHaveLength(0);
  });

  it('RED: the API approves it, the table does not, and the console says APPROVALS_NOT_RECORDED 1', async () => {
    const approved = await approve();
    expect(approved.status).toBe(400);
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(1);
    expect(await recorded()).toHaveLength(0);
    // Every opening of the queue tries again, and says so while the row is missing.
    expect(await approved.open()).toContain('Approvals not yet recorded, being tried again: 1');
    expect(await approved.open()).toContain('Approvals not yet recorded, being tried again: 1');
    expect(await recorded()).toHaveLength(0);
  });

  it('GREEN: once the entry has registered the tenant, the same approval is written and the notice clears', async () => {
    const approved = await approve();
    expect(await approved.open()).toContain('Approvals not yet recorded, being tried again: 1');

    expect(await registerEntry(owner, ENTRY)).toBe('created');

    const healed = await approved.open();
    expect(healed).not.toContain('Approvals not yet recorded');
    const [row] = await recorded();
    const [approval] = rig!.mock.store.listRequests('approved');
    expect(row).toMatchObject({
      approvalId: approval!.approval!.approval_id,
      tenantId: TENANT_THREE,
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
    // And the controller's own reader, as its own login, finds it.
    const ledger = new DbApprovalLedger(new PortalDbReader(fx.controller as unknown as SqlPool));
    expect(await ledger.find(row!.approvalId)).toMatchObject({ tenantId: TENANT_THREE });
  });

  it('CONTROL: a tenant registered before its approval is recorded at the first click', async () => {
    await registerEntry(owner, ENTRY);
    const approved = await approve();
    expect(approved.status).toBe(303);
    expect(await approved.open()).not.toContain('Approvals not yet recorded');
    expect(await recorded()).toHaveLength(1);
  });
});
